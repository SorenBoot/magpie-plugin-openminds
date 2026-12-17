import { parse } from "acorn"
import { ancestor } from "acorn-walk"

const MAX_BYTES = 2 * 1024 * 1024
const CACHE_MS = 15 * 60 * 1000

function literal(node, constants, depth = 0) {
  if (!node || depth > 16) return
  if (node.type === "Literal" && ["number", "string", "boolean"].includes(typeof node.value)) return node.value
  if (node.type === "Identifier") return constants.get(node.name)
  if (node.type !== "ObjectExpression") return
  const object = Object.create(null)
  for (const prop of node.properties) {
    if (prop.type === "SpreadElement") {
      const shared = literal(prop.argument, constants, depth + 1)
      if (shared && typeof shared === "object") Object.assign(object, shared)
    } else if (!prop.computed && prop.kind === "init" && !prop.method) {
      const key = prop.key.name ?? prop.key.value
      if (typeof key === "string") object[key] = literal(prop.value, constants, depth + 1)
    }
  }
  return object
}

function openAiCondition(node) {
  return node?.type === "BinaryExpression" && ["===", "=="].includes(node.operator) &&
    (node.left?.value === "openai" || node.right?.value === "openai")
}

function modelAssignment(node) {
  if (!node) return
  if (node.type === "AssignmentExpression" && node.operator === "=" && node.left.type === "MemberExpression") {
    const property = node.left.computed ? node.left.property.value : node.left.property.name
    if (property === "models") return node
  }
  if (node.type === "SequenceExpression") {
    for (const expression of node.expressions) {
      const found = modelAssignment(expression)
      if (found) return found
    }
  }
  if (node.type === "LogicalExpression" && node.operator === "&&") return modelAssignment(node.right)
}

function constantsBefore(scope, target) {
  const constants = new Map()
  for (const statement of scope.body) {
    if (statement.start >= target.start) break
    if (statement.type !== "VariableDeclaration" || statement.kind !== "const") continue
    for (const { id, init } of statement.declarations) {
      if (id.type === "Identifier") constants.set(id.name, literal(init, constants))
    }
  }
  return constants
}

export function parseOpenCodeModels(source) {
  const tree = parse(source, { sourceType: "module", ecmaVersion: "latest" })
  let selected

  function visit(node, parents, branch) {
    if (selected) return
    const assignment = modelAssignment(branch)
    if (!assignment) return
    const scope = [...parents].reverse().find(parent => parent.type === "BlockStatement" || parent.type === "Program")
    if (!scope) return
    const table = literal(assignment.right, constantsBefore(scope, assignment))
    if (!table || typeof table !== "object") return

    const models = Object.create(null)
    for (const [id, entry] of Object.entries(table)) {
      const context = entry?.limit?.context
      const output = entry?.limit?.output
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(id) ||
          !Number.isSafeInteger(context) || !Number.isSafeInteger(output) || output <= 0 || output >= context) continue
      const variants = entry.variants && typeof entry.variants === "object" && !Array.isArray(entry.variants)
        ? Object.fromEntries(Object.keys(entry.variants).filter(level => /^[A-Za-z][A-Za-z0-9_-]*$/.test(level)).map(level => [level, {}]))
        : {}
      models[id] = {
        name: typeof entry.name === "string" && !entry.name.includes("{") ? entry.name : id,
        limit: { context, output },
        variants,
      }
    }
    if (Object.keys(models).length) selected = models
  }

  ancestor(tree, {
    ConditionalExpression(node, parents) {
      if (openAiCondition(node.test)) visit(node, parents, node.consequent)
    },
    LogicalExpression(node, parents) {
      if (node.operator === "&&" && openAiCondition(node.left)) visit(node, parents, node.right)
    },
  })
  if (!selected) throw new Error("Could not find the OpenAI models table in OpenMinds' OpenCode configuration")
  return selected
}

async function readAsset(fetchImpl, url, signal) {
  const response = await fetchImpl(url, {
    credentials: "omit",
    redirect: "error",
    headers: { accept: "text/html,application/javascript" },
    signal,
  })
  if (!response.ok || !response.body) throw new Error(`OpenMinds OpenCode configuration: HTTP ${response.status}`)
  const decoder = new TextDecoder()
  let text = ""
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > MAX_BYTES) throw new Error("OpenMinds OpenCode configuration asset is too large")
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}

export async function fetchOpenCodeModels({ fetchImpl = fetch, siteUrl, signal: callerSignal } = {}) {
  const origin = new URL(siteUrl ?? "https://openminds.one").origin
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, AbortSignal.timeout(8000)])
    : AbortSignal.timeout(8000)
  const html = await readAsset(fetchImpl, `${origin}/`, signal)
  const entryPath = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)]
    .map(match => match[1]).find(path => /\/assets\/index-[\w-]+\.js$/.test(path))
  if (!entryPath) throw new Error("Could not find OpenMinds' public page entry script")
  const entryUrl = new URL(entryPath, origin)
  if (entryUrl.origin !== origin) throw new Error("Invalid OpenMinds page script origin")
  const entry = await readAsset(fetchImpl, entryUrl.href, signal)
  const pageFile = entry.match(/["'](?:\.\/)?(?:assets\/)?(KeysView-[\w-]+\.js)["']/)?.[1]
  if (!pageFile) throw new Error("Could not find OpenMinds' API key page script")
  return parseOpenCodeModels(await readAsset(fetchImpl, new URL(`/assets/${pageFile}`, origin).href, signal))
}

export function createOpenCodeModelLoader({ fetchImpl = fetch, siteUrl, now = Date.now } = {}) {
  let lastGood
  let expires = 0
  let pending
  return async function load(signal) {
    if (lastGood && now() < expires) return lastGood
    pending ??= fetchOpenCodeModels({ fetchImpl, siteUrl, signal }).then(models => {
      lastGood = models
      expires = now() + CACHE_MS
      return models
    }).catch(error => {
      if (!lastGood || signal?.aborted) throw error
      expires = now() + 60000
      return lastGood
    }).finally(() => { pending = undefined })
    return pending
  }
}
