import assert from "node:assert/strict"
import { test } from "node:test"
import { inspectStream } from "../stream-limits.mjs"

const encoder = new TextEncoder()
const event = payload => `event: ${payload.type}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`
const created = event({ type: "response.created", response: { output: [] } })
const failure = event({ type: "response.failed", response: { error: { code: "session_turn_limit_exceeded", max_model_turns: 100 } } })
const visible = event({ type: "response.output_text.delta", delta: "中文 text" })
const completed = event({ type: "response.completed", response: { status: "completed" } })

test("分片、CRLF、跨字节 UTF-8 的流保持原文与响应属性", async () => {
  const wire = encoder.encode(created + visible + completed)
  const source = new Response(new ReadableStream({ start(controller) {
    for (let index = 0; index < wire.length; index += 7) controller.enqueue(wire.slice(index, index + 7))
    controller.close()
  } }), { headers: { "content-type": "text/event-stream", "x-request-id": "kept" } })
  const wrapped = await inspectStream(source, () => {})
  assert.equal(wrapped.feedback, undefined)
  assert.equal(wrapped.response.headers.get("x-request-id"), "kept")
  assert.equal(await wrapped.response.text(), created + visible + completed)
})

test("流开头明确超限可交由调用者重试，取消会传给源流", async () => {
  let cancelled = false
  const source = new Response(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(created + failure)) }, cancel() { cancelled = true } }),
    { status: 400, headers: { "content-type": "text/event-stream" } })
  const wrapped = await inspectStream(source, () => assert.fail("开头反馈由调用者持久化"))
  assert.deepEqual(wrapped.feedback, { metric: "model", limit: 100 })
  await wrapped.response.body.cancel()
  assert.equal(cancelled, true)
})

test("空白开头只等待指定时限，后续失败转发并学习而不重试", async () => {
  const learned = []
  let controller
  const source = new Response(new ReadableStream({ start(value) { controller = value } }), { headers: { "content-type": "text/event-stream" } })
  const before = Date.now()
  const wrapped = await inspectStream(source, feedback => learned.push(feedback), { timeoutMs: 20 })
  assert.ok(Date.now() - before < 500)
  assert.equal(wrapped.feedback, undefined)
  controller.enqueue(encoder.encode(failure)); controller.close()
  assert.equal(await wrapped.response.text(), failure)
  assert.deepEqual(learned, [{ metric: "model", limit: 100 }])
})

test("超过 64 KiB 的事件不缓存重试，完整字节继续转发", async () => {
  const wire = created + event({ type: "response.output_text.delta", delta: "x".repeat(70000) }) + failure
  const learned = []
  const wrapped = await inspectStream(new Response(wire, { headers: { "content-type": "text/event-stream" } }), feedback => learned.push(feedback))
  assert.equal(wrapped.feedback, undefined)
  assert.equal(await wrapped.response.text(), wire)
  assert.deepEqual(learned, [{ metric: "model", limit: 100 }])
})

test("已经输出的调用与文本均阻止重放，响应失败仍按原顺序返回", async () => {
  for (const output of [visible, event({ type: "response.output_item.added", item: { type: "function_call", name: "read" } })]) {
    const learned = []
    const wire = created + output + failure
    const wrapped = await inspectStream(new Response(wire, { headers: { "content-type": "text/event-stream" } }), feedback => learned.push(feedback))
    assert.equal(wrapped.feedback, undefined)
    assert.equal(await wrapped.response.text(), wire)
    assert.equal(learned.length, 1)
  }
})
