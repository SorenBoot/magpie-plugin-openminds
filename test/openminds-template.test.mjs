import assert from "node:assert/strict"
import { test } from "node:test"
import { createOpenCodeModelLoader, fetchOpenCodeModels, parseOpenCodeModels } from "../openminds-template.mjs"

const modelTable = { "fixture-model": { name: "Fixture model", limit: { context: 800000, output: 96000 }, variants: { low: {}, high: {} } } }
const pageSource = `function config(platform) { const models = ${JSON.stringify(modelTable)}; const p = {}; return platform === "openai" ? p.models = models : p }`

function assets() {
  const calls = []
  const bodies = new Map([
    ["/", '<script type="module" src="/assets/index-test.js"></script>'],
    ["/assets/index-test.js", 'import("./KeysView-test.js")'],
    ["/assets/KeysView-test.js", pageSource],
  ])
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    const body = bodies.get(new URL(url).pathname)
    return new Response(body ?? "Not found", { status: body === undefined ? 404 : 200 })
  }
  return { calls, bodies, fetchImpl }
}

test("从 OpenMinds OpenCode 生成器中解析 OpenAI 模型表、别名规格与推理档位", () => {
  const source = `function generate(platform) {
    const common = { limit: { context: 1050000, output: 128000 }, variants: { low: {}, high: {}, max: {} } };
    const models = {
      "gpt-6.3-astra": { name: "GPT-6.3 Astra", ...common },
      "codex-mini-latest": { name: "Codex Mini", limit: { context: 200000, output: 100000 }, variants: { low: {}, high: {} } },
      "template-model": { name: "{key}-model", limit: { context: 1000, output: 100 }, variants: { "not valid": {}, low: {} } },
      "too-large-output": { name: "Bad", limit: { context: 1000, output: 1000 } },
      "bad id!": { name: "Bad", limit: { context: 1000, output: 100 } },
    };
    const provider = {};
    return platform === "openai" ? (provider[platform].models = models, provider) : provider;
  }`

  assert.deepEqual({ ...parseOpenCodeModels(source) }, {
    "gpt-6.3-astra": { name: "GPT-6.3 Astra", limit: { context: 1050000, output: 128000 }, variants: { low: {}, high: {}, max: {} } },
    "codex-mini-latest": { name: "Codex Mini", limit: { context: 200000, output: 100000 }, variants: { low: {}, high: {} } },
    "template-model": { name: "template-model", limit: { context: 1000, output: 100 }, variants: { low: {} } },
  })
})

test("不执行或猜测未识别的 OpenMinds 页面脚本", () => {
  assert.throws(() => parseOpenCodeModels('platform === "anthropic" ? (provider.models = {}) : null'), /Could not find the OpenAI models table/)
  assert.throws(() => parseOpenCodeModels('platform === "openai" ? (provider.models = {'), SyntaxError)
})

test("只解析静态对象，不执行网页中的函数、getter 或其他代码", () => {
  const source = `function config(platform) {
    const models = {
      "safe-model": { limit: { context: 1000, output: 100 } },
      "dynamic-model": { limit: computeLimits() },
      get "getter-model"() { throw new Error("must not execute") },
    };
    return platform === "openai" ? provider.models = models : provider;
  }
  throw new Error("must not execute")`
  assert.deepEqual(Object.keys(parseOpenCodeModels(source)), ["safe-model"])
})

test("支持反向 OpenAI 比较和短路赋值，不混入其他平台模型", () => {
  const source = `function config(platform) {
    const google = { "other-model": { limit: { context: 2000, output: 100 } } };
    const openai = ${JSON.stringify(modelTable)};
    platform === "gemini" && (provider.models = google);
    "openai" === platform && (provider["models"] = openai);
  }`
  assert.deepEqual({ ...parseOpenCodeModels(source) }, modelTable)
})

test("读取公开网页资源时不携带凭据且不自动跟随重定向", async () => {
  const f = assets()
  const models = await fetchOpenCodeModels({ siteUrl: "https://openminds.test/keys", fetchImpl: f.fetchImpl })
  assert.deepEqual({ ...models }, modelTable)
  assert.deepEqual(f.calls.map(call => call.url), [
    "https://openminds.test/", "https://openminds.test/assets/index-test.js", "https://openminds.test/assets/KeysView-test.js",
  ])
  for (const { options } of f.calls) {
    assert.equal(options.credentials, "omit")
    assert.equal(options.redirect, "error")
    assert.deepEqual(Object.keys(options.headers), ["accept"])
    assert.ok(options.signal instanceof AbortSignal)
  }
})

test("拒绝跨域脚本、缺失脚本、HTTP 错误和过大的网页资源", async t => {
  for (const [name, update, pattern] of [
    ["foreign", f => f.bodies.set("/", '<script src="https://other.test/assets/index-test.js"></script>'), /Invalid OpenMinds page script origin/],
    ["missing", f => f.bodies.set("/", "<html></html>"), /Could not find.*entry script/],
    ["missing chunk", f => f.bodies.set("/assets/index-test.js", "const x = 1"), /Could not find.*API key page script/],
    ["HTTP error", f => f.bodies.delete("/assets/KeysView-test.js"), /HTTP 404/],
    ["oversized", f => f.bodies.set("/", "x".repeat(2 * 1024 * 1024 + 1)), /asset is too large/],
  ]) {
    await t.test(name, async () => {
      const f = assets()
      update(f)
      await assert.rejects(fetchOpenCodeModels({ siteUrl: "https://openminds.test", fetchImpl: f.fetchImpl }), pattern)
      assert.ok(f.calls.every(call => new URL(call.url).origin === "https://openminds.test"))
    })
  }
})

test("并发与后续读取复用缓存，过期失败保留上次配置，之后可恢复", async () => {
  const f = assets()
  let clock = 0
  const load = createOpenCodeModelLoader({ siteUrl: "https://openminds.test", fetchImpl: f.fetchImpl, now: () => clock })
  const [first, concurrent] = await Promise.all([load(), load()])
  assert.equal(first, concurrent)
  assert.equal(await load(), first)
  assert.equal(f.calls.length, 3)
  clock = 15 * 60 * 1000
  f.bodies.delete("/assets/KeysView-test.js")
  assert.equal(await load(), first)
  assert.equal(f.calls.length, 6)
  assert.equal(await load(), first)
  assert.equal(f.calls.length, 6)
  clock += 60000
  f.bodies.set("/assets/KeysView-test.js", pageSource)
  assert.deepEqual({ ...await load() }, modelTable)
  assert.equal(f.calls.length, 9)
})

test("首次读取失败不会污染缓存，下次可重试", async () => {
  const f = assets()
  f.bodies.delete("/assets/KeysView-test.js")
  const load = createOpenCodeModelLoader({ siteUrl: "https://openminds.test", fetchImpl: f.fetchImpl })
  await assert.rejects(load(), /HTTP 404/)
  f.bodies.set("/assets/KeysView-test.js", pageSource)
  assert.deepEqual({ ...await load() }, modelTable)
  assert.equal(f.calls.length, 6)
})
