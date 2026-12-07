import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises"
import { join } from "node:path"

export const CACHE_FILE = "openminds-turn-limits.json"
export const CACHE_TTL = 3600000
const queues = new Map()

function positive(value) {
  const parsed = typeof value === "number" || typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function uniqueNumber(text, patterns) {
  const numbers = patterns.flatMap(pattern => [...text.matchAll(pattern)].map(match => positive(match[1])))
  if (!numbers.length) return undefined
  return numbers.every(value => value !== undefined && value === numbers[0]) ? numbers[0] : null
}

export function parseTurnFeedback(payload) {
  const error = payload?.response?.error ?? payload?.error ?? payload
  if (error?.code !== "session_turn_limit_exceeded") return undefined
  const message = typeof error.message === "string" ? error.message : ""
  const metric = /模型|\bmodel\s+(?:turns?|rounds?|replies|responses?)\b/i.test(message) ? "model" : "user"
  for (const field of ["max_model_turns", "model_turn_limit", "max_user_turns", "user_turn_limit", "max_turns", "turn_limit", "limit"]) {
    const limit = positive(error[field])
    if (limit) return { metric: field.includes("model") ? "model" : field.includes("user") ? "user" : metric, limit }
  }
  const limit = uniqueNumber(message, [
    /(?:上限|限制)\s*(?:为|是|[:：])?\s*(\d+)\s*轮/gi,
    /\b(?:maximum|max|limit)\s*(?:of|is|:|=)?\s*(\d+)\s*(?:model\s+|user\s+)?(?:turns?|rounds?)\b/gi,
  ])
  if (limit === null) return undefined
  if (limit) return { metric, limit }
  if (metric === "model") {
    const rejectedAt = uniqueNumber(message, [
      /模型\s*(?:已\s*)?回复\s*(\d+)\s*轮/gi,
      /\b(?:has\s+)?reached\s+(\d+)\s+model\s+(?:turns?|rounds?)\b/gi,
    ])
    return rejectedAt ? { metric, rejectedAt } : undefined
  }
  const reached = uniqueNumber(message, [
    /(?:已满|满)\s*(\d+)\s*轮/gi,
    /\b(?:has\s+)?reached\s+(\d+)\s+(?:turns?|rounds?)\b/gi,
  ])
  return reached ? { metric, limit: reached } : undefined
}

export function limitScope(baseUrl, key, model, metric) {
  const url = new URL(baseUrl)
  return createHash("sha256").update(JSON.stringify([
    url.origin + url.pathname.replace(/\/+$/, ""), key, model, metric,
  ])).digest("hex")
}

export function modelBudget(feedback, sent) {
  return feedback.limit === undefined
    ? Math.floor(Math.min(feedback.rejectedAt, sent) / 2)
    : Math.max(0, feedback.limit - 5)
}

export function createTurnLimitStore(directory, { now = Date.now } = {}) {
  const file = directory ? join(directory, CACHE_FILE) : undefined
  const memory = new Map()
  const current = entry => entry && Number.isSafeInteger(entry.budget) && entry.budget >= 0 &&
    Number.isSafeInteger(entry.at) && entry.at <= now() && now() - entry.at < CACHE_TTL
  const stricter = (a, b) => !current(a) ? b : !current(b) ? a : a.budget <= b.budget ? a : b

  async function read() {
    if (!file) return {}
    try {
      const text = await readFile(file, "utf8")
      if (text.length > 1048576) return {}
      const data = JSON.parse(text)
      if (data.version !== 1 || !data.limits || typeof data.limits !== "object") return {}
      return Object.fromEntries(Object.entries(data.limits).filter(([scope, entry]) => /^[a-f0-9]{64}$/.test(scope) && current(entry)))
    } catch {
      return {}
    }
  }

  return {
    async get(scope) {
      const entry = stricter(memory.get(scope), (await read())[scope])
      if (!current(entry)) {
        memory.delete(scope)
        return undefined
      }
      memory.set(scope, entry)
      return entry.budget
    },
    async remember(scope, budget) {
      const proposed = { budget, at: now() }
      memory.set(scope, stricter(memory.get(scope), proposed))
      if (!file) return
      const pending = (queues.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
        const limits = await read()
        limits[scope] = stricter(limits[scope], memory.get(scope))
        if (!current(limits[scope])) return
        memory.set(scope, limits[scope])
        await mkdir(directory, { recursive: true })
        const temporary = `${file}.${randomUUID()}.tmp`
        try {
          await writeFile(temporary, JSON.stringify({ version: 1, limits }) + "\n", { flag: "wx", mode: 0o600 })
          await rename(temporary, file)
        } finally {
          await rm(temporary, { force: true })
        }
      })
      queues.set(file, pending)
      try {
        await pending
      } catch {
        // Cache persistence is optional; the in-memory budget still serves this request.
      } finally {
        if (queues.get(file) === pending) queues.delete(file)
      }
    },
  }
}
