import { parseTurnFeedback } from "./turn-limits.mjs"

const PREFIX_BYTES = 65536
const preludeEvents = new Set(["response.created", "response.queued", "response.in_progress", "ping"])
const terminalEvents = new Set(["response.completed", "response.incomplete", "response.failed", "error"])

class EventScanner {
  decoder = new TextDecoder()
  buffer = ""
  dropping = false
  visible = false
  ended = false
  feedback

  push(bytes, final = false) {
    this.buffer += this.decoder.decode(bytes, { stream: !final })
    if (final) this.buffer += "\n\n"
    let boundary
    while ((boundary = /\r?\n\r?\n/.exec(this.buffer))) {
      const frame = this.buffer.slice(0, boundary.index)
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length)
      if (this.dropping || frame.length > PREFIX_BYTES) {
        this.dropping = false
        this.visible = true
        continue
      }
      const lines = frame.split(/\r?\n/)
      const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
      if (!data) continue
      if (data === "[DONE]") { this.ended = true; continue }
      let payload
      try { payload = JSON.parse(data) } catch { this.visible = true; continue }
      const type = payload.type ?? lines.find(line => line.startsWith("event:"))?.slice(6).trim()
      if (payload.response?.output?.length) this.visible = true
      if (terminalEvents.has(type)) this.ended = true
      if (type === "response.failed" || type === "error") this.feedback = parseTurnFeedback(payload)
      if (!terminalEvents.has(type) && !preludeEvents.has(type)) this.visible = true
    }
    if (this.buffer.length > PREFIX_BYTES) {
      this.buffer = this.buffer.slice(-3)
      this.dropping = true
      this.visible = true
    }
  }
}

export async function inspectStream(response, onFeedback, { peek = true, timeoutMs = 1000 } = {}) {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return { response }
  const reader = response.body.getReader()
  const scanner = new EventScanner()
  const prefix = []
  let waiting
  let done = false
  let size = 0
  let learned
  const remember = async () => {
    if (!scanner.feedback || scanner.feedback === learned) return
    learned = scanner.feedback
    await onFeedback(scanner.feedback)
  }
  try {
    const deadline = Date.now() + timeoutMs
    while (peek && !done && !scanner.visible && !scanner.ended && size < PREFIX_BYTES && Date.now() < deadline) {
      waiting = reader.read()
      let timer
      const expired = new Promise(resolve => { timer = setTimeout(() => resolve(null), deadline - Date.now()) })
      const chunk = await Promise.race([waiting, expired]).finally(() => clearTimeout(timer))
      if (chunk === null) break
      waiting = undefined
      if (chunk.done) {
        done = true
        scanner.push(undefined, true)
        break
      }
      const inspected = chunk.value.subarray(0, PREFIX_BYTES - size)
      prefix.push(inspected)
      size += inspected.byteLength
      scanner.push(inspected)
      if (inspected.byteLength < chunk.value.byteLength) {
        waiting = Promise.resolve({ done: false, value: chunk.value.subarray(inspected.byteLength) })
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    reader.releaseLock()
    throw error
  }
  const feedback = peek && !scanner.visible ? scanner.feedback : undefined
  if (feedback) learned = feedback
  if (!feedback) await remember()
  let index = 0
  const stream = new ReadableStream({
    async pull(controller) {
      if (index < prefix.length) {
        controller.enqueue(prefix[index++])
        return
      }
      if (done) {
        reader.releaseLock()
        controller.close()
        return
      }
      try {
        const chunk = await (waiting ?? reader.read())
        waiting = undefined
        if (chunk.done) {
          done = true
          scanner.push(undefined, true)
          await remember()
          reader.releaseLock()
          controller.close()
          return
        }
        scanner.push(chunk.value)
        await remember()
        controller.enqueue(chunk.value)
      } catch (error) {
        controller.error(error)
        await reader.cancel(error).catch(() => {})
        reader.releaseLock()
      }
    },
    async cancel(reason) {
      await reader.cancel(reason)
      reader.releaseLock()
    },
  })
  const wrapped = new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
  for (const property of ["url", "redirected", "type"]) {
    Object.defineProperty(wrapped, property, { value: response[property] })
  }
  return { response: wrapped, feedback }
}
