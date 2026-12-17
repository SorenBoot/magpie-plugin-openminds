import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

test("真实 Magpie 宿主加载、多账号保存、重启恢复与续期写回", { skip: !process.env.MAGPIE_HOST || !process.env.MAGPIE_BUN }, async t => {
  const root = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, "host-test-"))
  const authPath = join(directory, "accounts.json")
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    const path = new URL(request.url, "http://localhost").pathname
    const token = request.headers.authorization?.slice(7)
    const slot = token === "web-two" || token === "sk-two" ? 2 : 1
    const json = value => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify(value)) }
    const panel = data => json({ code: 0, data })
    if (path === "/") return response.end('<script type="module" src="/assets/index-fixture.js"></script>')
    if (path === "/assets/index-fixture.js") return response.end('import("./KeysView-fixture.js")')
    if (path === "/assets/KeysView-fixture.js") {
      return response.end('function config(platform){const models={"gpt-6.1-sol":{name:"Configured Sol",limit:{context:950000,output:64000},variants:{low:{},high:{}}}};return platform==="openai"?provider.models=models:provider}')
    }
    if (path === "/api/v1/auth/me") return panel({ id: slot, email: `account${slot}@openminds.test`, balance: 20 })
    if (path === "/api/v1/groups/available") return panel([{ id: 1, name: "公益", platform: "openai", rate_multiplier: 1, status: "active" }])
    if (path === "/api/v1/keys") return panel({ page: 1, page_size: 100, total: 1, pages: 1,
      items: [{ id: 1, group_id: 1, key: slot === 2 ? "sk-two" : "sk-one", status: "active" }] })
    if (path === "/api/v1/auth/refresh") {
      assert.equal(body.refresh_token, "refresh-one")
      return panel({ access_token: "web-renewed", refresh_token: "refresh-renewed", expires_in: 3600 })
    }
    if (path === "/v1/models") return json({ data: [{ id: "gpt-6.1-sol" }] })
    if (path === "/api/v1/usage/dashboard/stats") return panel({ today_actual_cost: 1, today_requests: 2, today_tokens: 300 })
    if (path === "/claim/api/status") return json({ enabled: true, claimed_today: true, claimed_amount: 20, target_usd: 20, available: 0, balance: 20 })
    assert.fail(`Unexpected host request ${path}`)
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const origin = `http://127.0.0.1:${server.address().port}`
  let host
  let nextId = 0
  const waiting = new Map()
  const logs = []
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`Magpie ${method} timed out`)) }, 20000)
    waiting.set(id, { resolve, reject, timer })
    host.stdin.write(JSON.stringify({ id, method, params }) + "\n")
  })
  const stop = async () => {
    if (!host || host.exitCode !== null) return
    host.stdin.end()
    await new Promise(done => host.once("exit", done))
  }
  const start = async () => {
    host = spawn(process.env.MAGPIE_BUN, ["run", process.env.MAGPIE_HOST], { cwd: directory, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    createInterface({ input: host.stdout }).on("line", line => {
      const message = JSON.parse(line)
      const pending = waiting.get(message.id)
      if (!pending) { if (message.event === "log") logs.push(message.message); return }
      clearTimeout(pending.timer)
      waiting.delete(message.id)
      if (message.error) { pending.reject(new Error(message.error.message)); return }
      pending.resolve(message.result)
    })
    host.stderr.on("data", chunk => logs.push(chunk.toString()))
    const plugin = fileURLToPath(new URL("../", import.meta.url))
    const loaded = await rpc("init", { directory, authPath, plugins: [{ spec: plugin, target: plugin,
      options: { baseUrl: origin + "/v1", panelBaseUrl: origin, createKeysOnLogin: false } }] })
    assert.equal(loaded.plugins.length, 1)
    assert.equal(loaded.plugins[0].error, undefined, loaded.plugins[0].error)
  }
  t.after(async () => {
    await stop()
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    assert.equal(dirname(await realpath(directory)), await realpath(root))
    await rm(directory, { recursive: true, force: true })
  })
  await start()
  const providers = await rpc("providers")
  const provider = providers.find(item => item.id === "openminds")
  assert.ok(provider)
  assert.equal(provider.methods.length, 3)
  const one = await rpc("apiKey", { provider: "openminds", method: 2,
    inputs: { accessToken: JSON.stringify({ access_token: "web-one", refresh_token: "refresh-one", expires_at: Date.now() + 3600000 }) } })
  assert.equal(one.ok, true, one.error)
  const two = await rpc("apiKey", { provider: "openminds", method: 2,
    inputs: { accessToken: "web-two" } })
  assert.equal(two.ok, true, two.error)
  assert.notEqual(one.account, two.account)
  const quota = await rpc("usage", { provider: "openminds", account: one.account })
  assert.equal(quota.error, "")
  assert.equal(quota.balance, "20.00 USD")
  assert.equal((await rpc("checkin", { provider: "openminds", account: one.account })).outcome, "done")
  await stop()
  const saved = JSON.parse(await readFile(authPath, "utf8"))
  assert.equal(saved[one.account].accountId, "account1@openminds.test")
  assert.equal(saved[two.account].accountId, "account2@openminds.test")
  assert.equal(saved[one.account].type, "oauth")
  saved[one.account].expires = Date.now() - 1
  await writeFile(authPath, JSON.stringify(saved))
  await start()
  const restored = await rpc("providers")
  const restoredProvider = restored.find(item => item.id === "openminds")
  assert.ok(restoredProvider.signedIn)
  assert.equal(restoredProvider.models.find(model => model.id === "gpt-6.1-sol").context, 950000)
  await rpc("usage", { provider: "openminds", account: one.account })
  const renewed = JSON.parse(await readFile(authPath, "utf8"))
  assert.equal(renewed[one.account].panelToken, "web-renewed")
  assert.equal(renewed[one.account].refresh, "refresh-renewed")
  assert.equal(renewed[two.account].panelToken, "web-two")
  assert.ok(renewed[one.account].expires > Date.now())
})
