import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { CACHE_FILE, CACHE_TTL, createTurnLimitStore, limitScope, modelBudget, parseTurnFeedback } from "../turn-limits.mjs"

test("只识别明确轮次错误，区分用户上限和模型拒绝计数", () => {
  const error = message => ({ error: { code: "session_turn_limit_exceeded", message } })
  assert.deepEqual(parseTurnFeedback(error("当前会话已满 20 轮对话。This conversation has reached 20 turns.")), { metric: "user", limit: 20 })
  assert.deepEqual(parseTurnFeedback(error("当前会话模型已回复 105 轮，达到上限。This conversation has reached 105 model turns.")), { metric: "model", rejectedAt: 105 })
  assert.deepEqual(parseTurnFeedback(error("模型已回复 105 轮，上限为 100 轮")), { metric: "model", limit: 100 })
  assert.deepEqual(parseTurnFeedback({ response: { error: { code: "session_turn_limit_exceeded", max_model_turns: "80" } } }), { metric: "model", limit: 80 })
  assert.equal(parseTurnFeedback({ error: { code: "rate_limit_exceeded", message: "limit 20 turns" } }), undefined)
  assert.equal(parseTurnFeedback(error("上限 20 轮，上限 30 轮")), undefined)
  assert.equal(parseTurnFeedback(error("模型已回复 105 轮，上限 80 轮，上限 100 轮")), undefined)
  assert.equal(parseTurnFeedback(error("稍后重试")), undefined)
  assert.equal(modelBudget({ rejectedAt: 105 }, 105), 52)
  assert.equal(modelBudget({ rejectedAt: 100 }, 40), 20)
  assert.equal(modelBudget({ limit: 100 }, 105), 95)
})

test("预算按网关、Key、模型和指标隔离", () => {
  const scope = limitScope("https://openminds.one/v1/", "sk-private", "gpt-6.1-sol", "model")
  assert.equal(scope, limitScope("https://openminds.one/v1", "sk-private", "gpt-6.1-sol", "model"))
  for (const params of [
    ["https://other.test/v1", "sk-private", "gpt-6.1-sol", "model"],
    ["https://openminds.one/v1", "sk-other", "gpt-6.1-sol", "model"],
    ["https://openminds.one/v1", "sk-private", "gpt-6-astra", "model"],
    ["https://openminds.one/v1", "sk-private", "gpt-6.1-sol", "user"],
  ]) assert.notEqual(scope, limitScope(...params))
})

test("持久预算一小时过期，并发反馈取较小值且成功读取不延长有效期", async () => {
  const root = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, "cache-test-"))
  let now = 10000
  const scope = limitScope("https://openminds.one/v1", "sk-secret", "m", "model")
  try {
    const first = createTurnLimitStore(directory, { now: () => now })
    const second = createTurnLimitStore(directory, { now: () => now })
    await Promise.all([first.remember(scope, 45), second.remember(scope, 70)])
    assert.equal(await second.get(scope), 45)
    now += 30000
    await first.remember(scope, 90)
    assert.equal(await first.get(scope), 45)
    const text = await readFile(join(directory, CACHE_FILE), "utf8")
    assert.ok(!text.includes("sk-secret"))
    assert.equal(JSON.parse(text).limits[scope].at, 10000)
    now = 10000 + CACHE_TTL
    assert.equal(await first.get(scope), undefined)
    await second.remember(scope, 120)
    assert.equal(await first.get(scope), 120)
    await writeFile(join(directory, CACHE_FILE), "bad json")
    assert.equal(await createTurnLimitStore(directory).get(scope), undefined)
  } finally {
    assert.equal(dirname(await realpath(directory)), await realpath(root))
    await rm(directory, { recursive: true, force: true })
  }
})
