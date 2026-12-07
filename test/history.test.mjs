import assert from "node:assert/strict"
import { test } from "node:test"
import { ARCHIVE_HEADER, CURRENT_REQUEST_HEADER, countModelItems, packHistory, unpackHistory } from "../history.mjs"

function turns(count) {
  return Array.from({ length: count }, (_, index) => [
    { role: "user", content: `问题 ${index + 1}: exact\nvalue` },
    { role: "assistant", content: `回答 ${index + 1}` },
  ]).flat().slice(0, -1)
}

function tools(count) {
  return [{ role: "user", content: [{ type: "input_text", text: "完成当前任务，retry_limit=7" }] },
    ...Array.from({ length: count }, (_, index) => [
      { type: "function_call", id: `f${index}`, call_id: `c${index}`, name: "read", arguments: JSON.stringify({ path: `C:\\项目\\${index}.ts` }) },
      { type: "function_call_output", call_id: `c${index}`, output: JSON.stringify({ step: index, exact: "原文\n\"" }) },
    ]).flat()]
}

test("未知上限保持原始对象；用户轮次封装可完整还原记录", () => {
  const input = turns(31)
  const before = structuredClone(input)
  assert.equal(packHistory(input), input)
  const packed = packHistory(input, { user: 20 })
  assert.ok(packed.filter(item => item.role === "user").length <= 20)
  assert.equal(packed[0].content[0].text, ARCHIVE_HEADER)
  assert.deepEqual(unpackHistory(packed), before)
  assert.deepEqual(input, before)
  assert.equal(packHistory(turns(20), { user: 20 }).length, 39)
})

test("一个用户任务内的 205 次工具历史可以降低模型条目预算并再次封装", () => {
  const input = tools(205)
  const packed = packHistory(input, { model: 45 })
  assert.equal(countModelItems(packed), 45)
  assert.equal(packed[0].content[1].text, CURRENT_REQUEST_HEADER + "完成当前任务，retry_limit=7")
  assert.deepEqual(unpackHistory(packed), input)
  const twice = packHistory(packed, { model: 12 })
  assert.equal(countModelItems(twice), 12)
  assert.deepEqual(unpackHistory(twice), input)
  assert.equal(unpackHistory(twice)[0].content[0].text, "完成当前任务，retry_limit=7")
})

test("系统通知不替代当前用户请求，最新请求仍为原生消息时不重复", () => {
  const input = tools(30)
  input.push({ role: "user", content: '<background-result id="b1">done</background-result>' })
  const packed = packHistory(input, { model: 5 })
  assert.ok(packed[0].content[1].text.startsWith(CURRENT_REQUEST_HEADER + "完成当前任务"))
  input.push({ role: "user", content: "接着修复另一处错误" })
  const recent = packHistory(input, { model: 5 })
  assert.ok(recent[0].content[1].text.startsWith("["))
  assert.deepEqual(unpackHistory(recent), input)
})

test("图片、文件、音频和电脑截图保留为原生附件，重复封装可还原", () => {
  const input = tools(30)
  input[0].content.push(
    { type: "input_image", image_url: "data:image/png;base64,abcd" },
    { type: "input_file", filename: "a.txt", file_data: "data:text/plain;base64,YQ==" },
    { type: "input_audio", input_audio: { data: "audio", format: "wav" } },
  )
  input[2].output = [{ type: "computer_screenshot", image_url: "data:image/png;base64,screenshot", extra: "exact" }]
  const packed = packHistory(input, { model: 5 })
  assert.deepEqual(packed[0].content.filter(part => ["input_image", "input_file", "input_audio"].includes(part.type)).length, 4)
  assert.ok(packed[0].content[1].text.startsWith("["))
  assert.deepEqual(unpackHistory(packHistory(packed, { model: 1 })), input)
})

test("未完成工具和跨切点引用阻止不安全封装", () => {
  const pending = tools(15)
  pending.splice(2, 1)
  assert.equal(packHistory(pending, { model: 3 }), pending)
  const reference = tools(15)
  reference.push({ type: "item_reference", id: "f0" })
  assert.equal(packHistory(reference, { model: 3 }), reference)
  const late = tools(15)
  late.push({ type: "function_call_output", call_id: "c0", output: "late exact" })
  assert.equal(packHistory(late, { model: 3 }), late)
})

test("推理密文和同一响应的并行调用不跨越归档边界", () => {
  const input = [{ role: "user", content: "继续" }]
  for (let index = 0; index < 8; index++) input.push(
    { type: "reasoning", id: `r${index}`, encrypted_content: `opaque${index}`, summary: [] },
    { type: "function_call", id: `a${index}`, call_id: `a${index}`, name: "a", arguments: "{}" },
    { type: "function_call", id: `b${index}`, call_id: `b${index}`, name: "b", arguments: "{}" },
    { type: "function_call_output", call_id: `a${index}`, output: "a" },
    { type: "function_call_output", call_id: `b${index}`, output: "b" },
  )
  const packed = packHistory(input, { model: 5 })
  const native = packed.slice(1).map(item => item.id)
  for (let index = 0; index < 8; index++) {
    assert.equal(native.includes(`r${index}`), native.includes(`a${index}`))
    assert.equal(native.includes(`a${index}`), native.includes(`b${index}`))
  }
  assert.deepEqual(unpackHistory(packed), input)
})

test("极小用户和零模型预算仍保留当前任务和已完成原文", () => {
  const input = tools(10)
  const packed = packHistory(input, { model: 0, user: 1 })
  assert.equal(countModelItems(packed), 0)
  assert.ok(packed[0].content[1].text.startsWith(CURRENT_REQUEST_HEADER))
  assert.deepEqual(unpackHistory(packed), input)
  const tail = [...input, { role: "user", content: "汇总结果" }]
  assert.deepEqual(unpackHistory(packHistory(tail, { model: 0 })), tail)
})
