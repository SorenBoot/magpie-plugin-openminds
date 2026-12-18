import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { OpenmindsPlugin } from "../index.mjs"
import { nextBeijingDay, parseSession } from "../api.mjs"
import { countModelItems, unpackHistory } from "../history.mjs"

async function fixture(t, options = {}) {
  const root = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, "plugin-test-"))
  const calls = []
  const state = {
    token: "web-valid", refreshCalls: 0, claimCalls: 0, createCalls: 0, claimed: false, enabled: true,
    available: "12.5", claimAmount: "12.50", failedClaim: false, brokenPages: false, changedPages: false,
    invalidExplicit: false, keyUsage: true, invalidClaim: false, responseCeiling: 100, responseMode: "normal",
    openCodeFailure: false,
    openCodeModels: options.openCodeModels ?? {
      "gpt-6.1-sol": { name: "GPT-6.1 Sol config", limit: { context: 1050000, output: 128000 }, variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: {} } },
      "gpt-6-astra": { name: "GPT-6 Astra config", limit: { context: 1050000, output: 128000 }, variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: {} } },
    },
    keys: [{ id: 1, key: "sk-sol", group_id: 1, status: "active" }, { id: 2, key: "sk-astra", group_id: 2, status: "active" }],
  }
  const server = createServer(async (request, response) => {
    const raw = []
    for await (const chunk of request) raw.push(chunk)
    const body = raw.length ? JSON.parse(Buffer.concat(raw).toString()) : undefined
    const url = new URL(request.url, "http://localhost")
    calls.push({ path: url.pathname, query: url.searchParams, method: request.method, headers: request.headers, body })
    const json = (value, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)) }
    const panel = data => json({ code: 0, message: "success", data })
    if (url.pathname === "/" && request.method === "GET") {
      response.writeHead(200, { "content-type": "text/html" })
      response.end('<script type="module" src="/assets/index-fixture.js"></script>')
      return
    }
    if (url.pathname === "/assets/index-fixture.js" && request.method === "GET") {
      response.writeHead(200, { "content-type": "application/javascript" })
      response.end('const keysView = "KeysView-fixture.js";')
      return
    }
    if (url.pathname === "/assets/KeysView-fixture.js" && request.method === "GET") {
      if (state.openCodeFailure) return json({ error: "temporarily unavailable" }, 503)
      response.writeHead(200, { "content-type": "application/javascript" })
      response.end(`function buildConfig(platform){const models=${JSON.stringify(state.openCodeModels)};const provider={};return platform==="openai"?(provider.models=models,provider):provider}`)
      return
    }
    if (url.pathname === "/api/v1/auth/refresh") {
      state.refreshCalls++
      if (body.refresh_token !== "refresh-valid") return json({ code: "EXPIRED", message: "expired refresh" }, 401)
      await new Promise(done => setTimeout(done, 10))
      state.token = "web-new"
      return panel({ access_token: "web-new", refresh_token: "refresh-new", expires_in: 3600 })
    }
    if ((url.pathname.startsWith("/api/") || url.pathname.startsWith("/claim/")) && request.headers.authorization !== `Bearer ${state.token}`) {
      return json({ code: "UNAUTHORIZED", message: "expired" }, 401)
    }
    if (url.pathname === "/api/v1/auth/me") return panel({ id: 7, email: "openminds@example.test", balance: "37.5", dedicated_balance: "4" })
    if (url.pathname === "/api/v1/groups/available") return panel([
      { id: 1, name: "Sol 公益", platform: "openai", rate_multiplier: "1", balance_source: "normal", status: "active", max_reasoning_effort: "high" },
      { id: 2, name: "Astra 专属", platform: "openai", rate_multiplier: 0.5, balance_source: "dedicated", status: "active" },
      { id: 3, name: "Other", platform: "anthropic", rate_multiplier: 1, status: "active" },
    ])
    if (url.pathname === "/api/v1/keys" && request.method === "POST") {
      state.createCalls++
      const key = { id: body.group_id, key: body.group_id === 1 ? "sk-sol" : "sk-astra", group_id: body.group_id, status: "active" }
      state.keys.push(key)
      return panel(key)
    }
    if (url.pathname === "/api/v1/keys") {
      const page = Number(url.searchParams.get("page"))
      return panel({ page, page_size: 1, total: state.changedPages && page > 1 ? state.keys.length + 1 : state.keys.length,
        pages: Math.max(1, state.keys.length), items: state.brokenPages ? [] : state.keys.slice(page - 1, page) })
    }
    if (url.pathname === "/api/v1/usage/dashboard/stats") return panel({ today_requests: 6, today_tokens: 700, today_actual_cost: "2.5" })
    if (url.pathname === "/claim/api/status") return json({
      enabled: state.enabled, claimed_today: state.claimed, available: state.available,
      target_usd: "50", balance: "37.5", claimed_amount: state.claimed ? "12.5" : null,
      astra: { enabled: true, left: "4", today_used: "1.25", earned: "10", used: "6" },
    })
    if (url.pathname === "/claim/api/daily") {
      state.claimCalls++
      if (state.failedClaim) return json({ error: "upstream unavailable" }, 503)
      if (state.claimed) return json({ error: "already claimed" }, 409)
      state.claimed = true
      return json({ amount: state.claimAmount })
    }
    const key = request.headers.authorization?.slice(7)
    const groupId = state.keys.find(item => item.key === key && item.status === "active")?.group_id
    if (!groupId) return json({ error: { code: "INVALID_KEY", message: "invalid key" } }, 401)
    if (url.pathname === "/v1/models") return json({ data: [
      { id: groupId === 2 ? "gpt-6-astra" : "gpt-6.1-sol" }, { id: "gpt-image-1" },
    ] })
    if (url.pathname === "/v1/usage") {
      if (!state.keyUsage) return json({ error: { code: "unsupported_endpoint", message: "only supports coding clients" } }, 404)
      return json({ balance: "37.5", usage: { today: { actual_cost: "2.5", requests: 6, total_tokens: 700 } } })
    }
    if (url.pathname === "/v1/responses") {
      const userMetric = state.responseMode === "user"
      const count = userMetric ? body.input.filter(item => item.role === "user").length : countModelItems(body.input)
      const error = { code: state.responseMode === "rate" ? "rate_limit_exceeded" : "session_turn_limit_exceeded",
        message: userMetric ? `当前会话已满 ${state.responseCeiling} 轮对话` : `当前会话模型已回复 ${state.responseCeiling} 轮，达到上限。` }
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream", "x-preserved": "yes" })
        const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`)
        event({ type: "response.created", response: { output: [] } })
        if (state.responseMode === "visible") event({ type: "response.output_text.delta", delta: "visible" })
        if (count >= state.responseCeiling || ["visible", "rate", "always"].includes(state.responseMode)) {
          event({ type: "response.failed", response: { error } }); response.end(); return
        }
        event({ type: "response.output_text.delta", delta: "OK" })
        event({ type: "response.completed", response: { status: "completed", output: [] } })
        response.end(); return
      }
      if (count >= state.responseCeiling || ["rate", "always"].includes(state.responseMode)) return json({ error }, 400)
      return json({ status: "completed", output: [{ role: "assistant", content: [{ type: "output_text", text: "OK" }] }] })
    }
    return json({ receivedModel: body?.model }, 200)
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const auth = { type: "oauth", access: "sk-sol", panelToken: "web-valid", refresh: "refresh-valid", expires: 0,
    metadata: { primaryGroup: 1, groups: [], groupKeys: {}, modelGroups: {} } }
  const saved = []
  const plugin = await OpenmindsPlugin({ directory, client: { auth: { async set({ body }) { Object.assign(auth, body); saved.push(body) } } } },
    { baseUrl: origin + "/v1", panelBaseUrl: origin, ...options })
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    assert.equal(dirname(await realpath(directory)), await realpath(root))
    await rm(directory, { recursive: true, force: true })
  })
  return { origin, auth, saved, plugin, calls, state }
}

function tools(count) {
  return [{ role: "user", content: "project=openminds; retry_limit=3" },
    { role: "user", content: "纠正：retry_limit=7，不重复已完成工具。" },
    ...Array.from({ length: count }, (_, step) => [
      { type: "function_call", call_id: `c${step}`, name: "noop", arguments: "{}" },
      { type: "function_call_output", call_id: `c${step}`, output: JSON.stringify({ step }) },
    ]).flat(), { role: "user", content: "继续" }]
}

async function send(f, input = tools(105), stream = false) {
  const loader = await f.plugin.auth.loader(async () => f.auth)
  return loader.fetch(f.origin + "/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", input, stream }) })
}

test("网页登录复用分页 Key，保存独立账号与 OAuth 会话", async t => {
  const f = await fixture(t)
  const result = await f.plugin.auth.methods[2].authorize({ accessToken: JSON.stringify({ access_token: "web-valid", refresh_token: "refresh-valid" }) })
  assert.equal(result.type, "success")
  assert.equal(result.accountId, "openminds@example.test")
  assert.equal(result.access, "sk-sol")
  assert.equal(result.refresh, "refresh-valid")
  assert.equal(result.metadata.groupKeys[2], "sk-astra")
  assert.equal(f.state.createCalls, 0)
  assert.equal(f.calls.filter(call => call.path === "/api/v1/keys").length, 2)
  assert.ok(f.calls.filter(call => call.path.startsWith("/api/v1/")).every(call => call.headers["x-user-ui-request"] === "1"))
})

test("错误会话与显式错误 Key 都不创建密钥", async t => {
  const f = await fixture(t)
  assert.equal((await f.plugin.auth.methods[2].authorize({ accessToken: "invalid" })).type, "failed")
  assert.equal((await f.plugin.auth.methods[2].authorize({ accessToken: "web-valid", apiKey: "sk-invalid" })).type, "failed")
  assert.equal(f.state.createCalls, 0)
})

for (const broken of ["brokenPages", "changedPages"]) test(`${broken} 阻止补建 Key`, async t => {
  const f = await fixture(t)
  f.state[broken] = true
  assert.equal((await f.plugin.auth.methods[2].authorize({ accessToken: "web-valid" })).type, "failed")
  assert.equal(f.state.createCalls, 0)
})

test("只在登录时为缺失分组建 Key；刷新目录只读且分组路由有效", async t => {
  const f = await fixture(t)
  f.state.keys = []
  const signed = await f.plugin.auth.methods[2].authorize({ accessToken: "web-valid" })
  assert.equal(signed.type, "success")
  Object.assign(f.auth, signed)
  assert.equal(f.state.createCalls, 2)
  const models = await f.plugin.provider.models({ models: {} }, { auth: f.auth })
  assert.deepEqual(Object.keys(models).sort(), ["gpt-6-astra", "gpt-6.1-sol"])
  assert.equal(models["gpt-6-astra"].rate, 0.5)
  assert.deepEqual(Object.keys(models["gpt-6.1-sol"].variants), ["low", "medium", "high"])
  assert.equal(f.state.createCalls, 2)
  const loader = await f.plugin.auth.loader(async () => f.auth)
  await loader.fetch(f.origin + "/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6-astra", input: [{ role: "user", content: "OK" }] }) })
  assert.equal(f.calls.at(-1).headers.authorization, "Bearer sk-astra")
  await loader.fetch(new Request(f.origin + "/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6-astra", messages: [{ role: "user", content: "OK" }] }) }))
  assert.equal(f.calls.at(-1).headers.authorization, "Bearer sk-astra")
})

test("网页 OpenCode 配置补全模型限额，目录外模型路由到输入 Key 所属分组", async t => {
  const f = await fixture(t, { openCodeModels: {
    "gpt-6.1-sol": { name: "Configured Sol", limit: { context: 950000, output: 64000 }, variants: { low: {}, high: {}, max: {} } },
    "gpt-6-astra": { name: "Configured Astra", limit: { context: 1050000, output: 128000 }, variants: { low: {}, high: {} } },
    "gpt-5.5": { name: "Configured but not in /models", limit: { context: 800000, output: 96000 }, variants: { none: {}, low: {}, high: {}, xhigh: {} } },
  } })
  f.auth.metadata.primaryGroup = 2
  const models = await f.plugin.provider.models({ models: {} }, { auth: f.auth })
  assert.deepEqual(Object.keys(models).sort(), ["gpt-5.5", "gpt-6-astra", "gpt-6.1-sol"])
  assert.equal(models["gpt-6.1-sol"].name, "Configured Sol · 1×（Sol 公益）")
  assert.deepEqual(models["gpt-6.1-sol"].limit, { context: 950000, output: 64000 })
  assert.deepEqual(Object.keys(models["gpt-6.1-sol"].variants), ["low", "high"])
  assert.equal(models["gpt-5.5"].name, "Configured but not in /models · 1×（Sol 公益）")
  assert.deepEqual(models["gpt-5.5"].limit, { context: 800000, output: 96000 })
  assert.deepEqual(Object.keys(models["gpt-5.5"].variants), ["none", "low", "high"])
  assert.equal(f.auth.metadata.modelGroups["gpt-5.5"], 1)
  assert.equal(models["gpt-5.5"].rate, 1)
  const loader = await f.plugin.auth.loader(async () => f.auth)
  await loader.fetch(f.origin + "/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.5", input: [{ role: "user", content: "OK" }] }) })
  assert.equal(f.calls.at(-1).headers.authorization, "Bearer sk-sol")
  const assets = f.calls.filter(call => call.path === "/" || call.path.startsWith("/assets/"))
  assert.equal(assets.length, 3)
  assert.ok(assets.every(call => call.headers.authorization === undefined && call.headers.cookie === undefined))
})

test("读取 OpenCode 配置失败时沿用实时 /v1/models 目录", async t => {
  const f = await fixture(t)
  f.state.openCodeFailure = true
  const models = await f.plugin.provider.models({ models: {} }, { auth: f.auth })
  assert.deepEqual(Object.keys(models).sort(), ["gpt-6-astra", "gpt-6.1-sol"])
  assert.equal(models["gpt-6.1-sol"].limit.context, 1050000)
})

test("当前 API Key 无法匹配活动分组时，不将仅在 OpenCode 配置中的模型路由给其他 Key", async t => {
  const f = await fixture(t, { openCodeModels: {
    "gpt-6.1-sol": { name: "Configured Sol", limit: { context: 950000, output: 64000 }, variants: { low: {}, high: {} } },
    "gpt-5.5": { name: "Configured but not in /models", limit: { context: 800000, output: 96000 }, variants: { low: {}, high: {} } },
  } })
  f.auth.access = "sk-no-longer-active"
  const models = await f.plugin.provider.models({ models: {} }, { auth: f.auth })
  assert.deepEqual(Object.keys(models).sort(), ["gpt-6-astra", "gpt-6.1-sol"])
  assert.equal(models["gpt-6.1-sol"].limit.context, 950000)
  assert.equal(f.auth.metadata.modelGroups["gpt-5.5"], undefined)
})

test("同组有多个 API Key 时使用当前输入的 Key，且刷新目录不创建密钥", async t => {
  const f = await fixture(t, { openCodeModels: {
    "configured-model": { name: "Configured", limit: { context: 800000, output: 96000 }, variants: { low: {}, high: {} } },
  } })
  f.state.keys.push({ id: 3, key: "sk-selected", group_id: 1, status: "active" })
  f.auth.access = "sk-selected"
  await f.plugin.provider.models({ models: {} }, { auth: f.auth })
  assert.equal(f.auth.metadata.groupKeys[1], "sk-selected")
  assert.equal(f.auth.metadata.modelGroups["configured-model"], 1)
  const loader = await f.plugin.auth.loader(async () => f.auth)
  await loader.fetch(f.origin + "/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "configured-model", input: [{ role: "user", content: "OK" }] }) })
  assert.equal(f.calls.at(-1).headers.authorization, "Bearer sk-selected")
  assert.equal(f.state.createCalls, 0)
})

test("可禁止登录创建 Key，不把空目录当作登录成功", async t => {
  const f = await fixture(t, { createKeysOnLogin: false })
  f.state.keys = []
  assert.equal((await f.plugin.auth.methods[2].authorize({ accessToken: "web-valid" })).type, "failed")
  assert.equal(f.state.createCalls, 0)
})

test("API Key 验证模型；API Key 无法领取，用量端点不可用时给出可操作错误", async t => {
  const f = await fixture(t)
  assert.equal((await f.plugin.auth.methods[1].authorize({ apiKey: "sk-sol" })).type, "success")
  assert.equal((await f.plugin.auth.methods[1].authorize({ apiKey: "bad" })).type, "failed")
  const getAuth = async () => ({ type: "api", key: "sk-sol" })
  assert.equal((await f.plugin.auth.checkin(getAuth)).outcome, "ineligible")
  assert.equal((await f.plugin.auth.usage(getAuth)).balance, "37.50 USD")
  f.state.keyUsage = false
  assert.match((await f.plugin.auth.usage(getAuth)).error, /浏览器或网页令牌/)
})

test("账号卡片读取钱包、Astra、今日用量和每日目标，不把目标当余额", async t => {
  const f = await fixture(t)
  const result = await f.plugin.auth.usage(async () => f.auth)
  assert.equal(result.balance, "37.50 USD")
  assert.equal(result.windows[0].balance, 37.5)
  assert.equal(result.windows[1].balance, 4)
  assert.deepEqual(result.windows[0].notModels, ["gpt-6-astra"])
  assert.deepEqual(result.windows[1].models, ["gpt-6-astra"])
  assert.match(result.windows[2].display, /2.5000 USD · 6 次请求 · 700 tokens/)
  assert.match(result.windows[3].display, /12.50 USD · 目标 50.00/)
  assert.equal(f.calls.some(call => call.path === "/v1/usage"), false)
})

test("多个并发查询共用一次会话续期并写回账号", async t => {
  const f = await fixture(t)
  f.state.token = "needs-renewal"
  const result = await f.plugin.auth.usage(async () => f.auth)
  assert.equal(result.error, undefined)
  assert.equal(f.state.refreshCalls, 1)
  assert.equal(f.auth.panelToken, "web-new")
  assert.equal(f.auth.refresh, "refresh-new")
  assert.ok(f.auth.expires > Date.now())
  assert.equal((await f.plugin.auth.refresh({ ...f.auth, refresh: "refresh-valid" })).panelToken, "web-new")
  assert.equal(f.state.refreshCalls, 1)
})

test("并发领取只提交一次，再次执行只读；无连续天数则不编造 streak", async t => {
  const f = await fixture(t)
  const getAuth = async () => f.auth
  const results = await Promise.all([f.plugin.auth.checkin(getAuth), f.plugin.auth.checkin(getAuth)])
  assert.equal(results[0].outcome, "claimed")
  assert.equal(results[0].credit, 12.5)
  assert.equal(results[0].streak, undefined)
  assert.equal(f.state.claimCalls, 1)
  assert.equal((await f.plugin.auth.checkin(getAuth)).outcome, "done")
  assert.equal(f.state.claimCalls, 1)
})

test("领取暂停、余额已满和上游失败分别处理；失败不重发 POST", async t => {
  const f = await fixture(t)
  const getAuth = async () => f.auth
  f.state.enabled = false
  assert.equal((await f.plugin.auth.checkin(getAuth)).outcome, "inactive")
  f.state.enabled = true
  f.state.available = "0"
  assert.equal((await f.plugin.auth.checkin(getAuth)).outcome, "ineligible")
  assert.equal(f.state.claimCalls, 0)
  f.state.available = "10"
  f.state.failedClaim = true
  assert.equal((await f.plugin.auth.checkin(getAuth)).outcome, "failed")
  assert.equal(f.state.claimCalls, 1)
})

test("领取已提交但金额格式异常时不重发，下一次读状态确认", async t => {
  const f = await fixture(t)
  f.state.claimAmount = null
  const result = await f.plugin.auth.checkin(async () => f.auth)
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /请求已提交/)
  assert.equal(f.state.claimCalls, 1)
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, "done")
})

for (const stream of [false, true]) test(`${stream ? "流式" : "普通"}模型轮次超限重试一次，205 次历史复用预算且记录完整`, async t => {
  const f = await fixture(t)
  const first = tools(105)
  assert.equal((await send(f, first, stream)).status, 200)
  const sent = f.calls.filter(call => call.path === "/v1/responses")
  assert.equal(sent.length, 2)
  assert.equal(countModelItems(sent[0].body.input), 105)
  assert.equal(countModelItems(sent[1].body.input), 50)
  assert.deepEqual(unpackHistory(sent[1].body.input), first)
  const second = tools(205)
  const response = await send(f, second, stream)
  assert.match(await response.text(), /completed/)
  const retried = f.calls.filter(call => call.path === "/v1/responses")
  assert.equal(retried.length, 3)
  assert.equal(countModelItems(retried[2].body.input), 50)
  assert.deepEqual(unpackHistory(retried[2].body.input), second)
})

test("用户轮次与模型预算分开学习", async t => {
  const f = await fixture(t)
  f.state.responseMode = "user"
  f.state.responseCeiling = 20
  const input = Array.from({ length: 21 }, (_, index) => ({ role: "user", content: `问题${index}` }))
  assert.equal((await send(f, input)).status, 200)
  const sent = f.calls.filter(call => call.path === "/v1/responses")
  assert.equal(sent.length, 2)
  assert.ok(sent[1].body.input.length < 20)
  assert.deepEqual(unpackHistory(sent[1].body.input), input)
})

test("流已输出时不重放，下一次请求应用新预算", async t => {
  const f = await fixture(t)
  f.state.responseMode = "visible"
  const response = await send(f, tools(105), true)
  assert.match(await response.text(), /visible/)
  assert.equal(f.calls.filter(call => call.path === "/v1/responses").length, 1)
  f.state.responseMode = "normal"
  assert.match(await (await send(f, tools(105), true)).text(), /completed/)
  assert.equal(countModelItems(f.calls.at(-1).body.input), 50)
})

for (const mode of ["rate", "always", "disabled"]) test(`${mode} 不产生无限重试`, async t => {
  const f = await fixture(t, { historyPacking: mode !== "disabled" })
  f.state.responseMode = mode === "disabled" ? "normal" : mode
  const response = await send(f)
  assert.equal(response.status, 400)
  assert.equal(f.calls.filter(call => call.path === "/v1/responses").length, mode === "always" ? 2 : 1)
})

test("跨域请求移除所有 API 凭据，重定向不自动跟随，Request 和二进制请求可发送", async t => {
  const f = await fixture(t)
  const loader = await f.plugin.auth.loader(async () => f.auth)
  const foreign = f.origin.replace("127.0.0.1", "localhost") + "/v1/responses"
  const response = await loader.fetch(foreign, { method: "POST", headers: {
    authorization: "Bearer secret", "x-api-key": "other", "x-goog-api-key": "third", "content-type": "application/json",
  }, body: JSON.stringify({ input: [], model: "m" }) })
  assert.equal(response.status, 401)
  assert.equal(f.calls.at(-1).headers.authorization, undefined)
  assert.equal(f.calls.at(-1).headers["x-api-key"], undefined)
  assert.equal(f.calls.at(-1).headers["x-goog-api-key"], undefined)
  await loader.fetch(new Request(f.origin + "/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: new TextEncoder().encode(JSON.stringify({ model: "m", input: [{ role: "user", content: "OK" }] })) }))
  assert.equal(f.calls.at(-1).headers.authorization, "Bearer sk-sol")
})

test("北京时间午夜重置和令牌有效期解析保持准确", () => {
  assert.equal(nextBeijingDay(Date.parse("2026-12-07T15:59:59Z")), "2026-12-07T16:00:00.000Z")
  assert.equal(nextBeijingDay(Date.parse("2026-12-07T16:00:00Z")), "2026-12-08T16:00:00.000Z")
  assert.equal(parseSession("raw-token").expiresAt, 0)
  const jwt = `header.${Buffer.from(JSON.stringify({ exp: 1800000000 })).toString("base64url")}.sig`
  assert.equal(parseSession(jwt).expiresAt, 1800000000000)
  assert.throws(() => parseSession('{"access_token":"t","expires_at":null}'), /expires_at/)
})
