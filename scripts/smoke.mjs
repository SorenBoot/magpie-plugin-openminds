import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, rename, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { OpenmindsPlugin } from "../index.mjs"
import { SITE, createSiteClient } from "../api.mjs"
import { countModelItems } from "../history.mjs"

export async function runSmoke({ session, apiKey, browser = false, checkin = false, readOnly = false, refresh = false, sessionFile, model } = {}) {
  assert.ok(!readOnly || !checkin && !browser && !refresh, "--read-only 不能与 --browser、--refresh、--checkin 同时使用")
  const root = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, "smoke-"))
  const report = { at: new Date().toISOString(), checks: [] }
  const account = { value: undefined }
  const plugin = await OpenmindsPlugin({ directory, client: { auth: { async set({ body }) { account.value = body } } } }, { createKeysOnLogin: false })
  const keep = result => {
    assert.equal(result.type, "success", result.error)
    const { type, ...auth } = result
    account.value = { ...auth, type: "refresh" in auth ? "oauth" : "api" }
  }
  const getAuth = async () => account.value
  const sent = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (target, init) => {
    const url = target instanceof Request ? target.url : String(target)
    if (url === `${SITE}/v1/responses` && typeof init?.body === "string") {
      const body = JSON.parse(init.body)
      sent.push({ model: body.model, stream: body.stream, modelItems: countModelItems(body.input), users: body.input.filter(item => item.role === "user").length })
    }
    return originalFetch(target, init)
  }
  try {
    if (session) {
      keep(await plugin.auth.methods[2].authorize({ accessToken: JSON.stringify(session), apiKey }))
      report.checks.push({ name: "web-session", passed: true, accountIdentified: Boolean(account.value.accountId) })
    }
    if (browser) {
      const authorization = await plugin.auth.methods[0].authorize()
      console.error(authorization.instructions)
      keep(await authorization.callback())
      report.checks.push({ name: "browser-login", passed: true })
    }
    if (!account.value) {
      assert.ok(apiKey, "请提供 OPENMINDS_API_KEY、OPENMINDS_SESSION_FILE 或 --browser")
      keep(await plugin.auth.methods[1].authorize({ apiKey }))
    }
    const keyLogin = await plugin.auth.methods[1].authorize({ apiKey: account.value.access ?? account.value.key })
    assert.equal(keyLogin.type, "success", keyLogin.error)
    report.checks.push({ name: "api-key-login", passed: true })
    if (refresh) {
      assert.ok(account.value.refresh, "--refresh 需要 refresh_token")
      account.value = await plugin.auth.refresh(account.value)
      if (sessionFile) {
        const temporary = `${resolve(sessionFile)}.${randomUUID()}.tmp`
        await writeFile(temporary, JSON.stringify({ access_token: account.value.panelToken, refresh_token: account.value.refresh, expires_at: account.value.expires }) + "\n", { flag: "wx", mode: 0o600 })
        await rename(temporary, resolve(sessionFile))
      }
      report.checks.push({ name: "session-refresh", passed: true })
    }
    const models = await plugin.provider.models({ models: {} }, { auth: account.value })
    assert.ok(Object.keys(models).length)
    report.checks.push({ name: "models", passed: true, models: Object.keys(models) })
    const usage = await plugin.auth.usage(getAuth)
    assert.equal(usage.error, undefined, usage.error)
    report.checks.push({ name: "usage", passed: true, windows: usage.windows.map(window => window.name) })
    if (account.value.panelToken) {
      const panel = createSiteClient(SITE, `${SITE}/v1`)
      const [today, status] = await Promise.all([
        panel.dashboard(account.value.panelToken),
        panel.claimStatus(account.value.panelToken),
      ])
      report.checks.push(
        { name: "panel-usage", passed: true, todayRequests: today.todayRequests, todayTokens: today.todayTokens },
        { name: "claim-status", passed: true, enabled: status.enabled, claimed: status.claimed, astraEnabled: Boolean(status.astra) },
      )
    }
    if (!readOnly) {
      const selected = model ?? Object.keys(models).find(id => id === "gpt-6.1-sol") ?? Object.keys(models)[0]
      assert.ok(models[selected], `账号没有模型 ${selected}`)
      const loader = await plugin.auth.loader(getAuth)
      const request = async (input, stream = false, extra = {}) => {
        const response = await loader.fetch(`${SITE}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: selected, input, stream, store: false, reasoning: { effort: "low" }, max_output_tokens: 512, ...extra }), signal: AbortSignal.timeout(120000) })
        const text = await response.text()
        assert.equal(response.status, 200, text.slice(0, 1200))
        if (!stream) {
          const payload = JSON.parse(text)
          assert.equal(payload.status, "completed")
          return payload
        }
        const events = text.split(/\r?\n\r?\n/).flatMap(block => block.split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trim()).filter(line => line && line !== "[DONE]").map(line => JSON.parse(line)))
        assert.ok(!events.some(event => event.type === "response.failed" || event.type === "error"), text.slice(-1200))
        const completed = events.find(event => event.type === "response.completed")
        assert.ok(completed, "流缺少 response.completed")
        return completed.response
      }
      const textOf = response => response.output.flatMap(item => item.content ?? []).filter(part => part.type === "output_text").map(part => part.text).join("")
      for (const stream of [false, true]) {
        assert.match(textOf(await request([{ role: "user", content: "Reply OK only." }], stream)), /OK/)
        report.checks.push({ name: stream ? "stream" : "response", passed: true, model: selected })
      }
      const tool = { type: "function", name: "noop", description: "Return no external effects.", parameters: { type: "object", properties: {}, additionalProperties: false }, strict: true }
      const output = await request([{ role: "user", content: "Call noop once." }], false, { tools: [tool], tool_choice: { type: "function", name: "noop" } })
      assert.ok(output.output.some(item => item.type === "function_call" && item.name === "noop"))
      report.checks.push({ name: "tool-call", passed: true })
      const marker = `openminds-${randomUUID()}`
      for (const [count, stream] of [[105, false], [205, false], [105, true]]) {
        const input = [{ role: "user", content: `Remember project=${marker}; retry_limit=3. All following noop calls already finished; do not repeat them.` },
          { role: "user", content: "Correction: retry_limit=7. Preserve the latest correction." },
          ...Array.from({ length: count }, (_, step) => [
            { type: "function_call", call_id: `smoke${step}`, name: "noop", arguments: "{}" },
            { type: "function_call_output", call_id: `smoke${step}`, output: JSON.stringify({ step: step + 1 }) },
          ]).flat(), { role: "user", content: "Return only JSON with project, retry_limit and step (last completed tool step). Do not call tools." }]
        const before = sent.length
        const result = await request(input, stream, { tools: [tool], tool_choice: "none" })
        assert.ok(!result.output.some(item => item.type === "function_call"))
        assert.deepEqual(JSON.parse(textOf(result).replace(/^```(?:json)?\s*|\s*```$/g, "")), { project: marker, retry_limit: 7, step: count })
        report.checks.push({ name: "long-history", passed: true, count, stream, attempts: sent.slice(before) })
      }
    }
    if (checkin) {
      const result = await plugin.auth.checkin(getAuth)
      assert.ok(["claimed", "done", "ineligible"].includes(result.outcome), result.message)
      const after = await createSiteClient(SITE, `${SITE}/v1`).claimStatus(account.value.panelToken)
      assert.ok(after.claimed || after.available < 0.01)
      report.checks.push({ name: "daily-claim", passed: true, outcome: result.outcome, credit: result.credit })
    }
    return report
  } finally {
    globalThis.fetch = originalFetch
    assert.equal(dirname(await realpath(directory)), await realpath(root))
    await rm(directory, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const sessionFile = process.env.OPENMINDS_SESSION_FILE
  const session = sessionFile ? JSON.parse(await readFile(sessionFile, "utf8")) :
    process.env.OPENMINDS_ACCESS_TOKEN ? { access_token: process.env.OPENMINDS_ACCESS_TOKEN, refresh_token: process.env.OPENMINDS_REFRESH_TOKEN ?? "" } : undefined
  console.log(JSON.stringify(await runSmoke({ session, sessionFile, apiKey: process.env.OPENMINDS_API_KEY,
    model: process.env.OPENMINDS_MODEL, browser: process.argv.includes("--browser"),
    checkin: process.argv.includes("--checkin"), readOnly: process.argv.includes("--read-only"), refresh: process.argv.includes("--refresh"),
  }), null, 2))
}
