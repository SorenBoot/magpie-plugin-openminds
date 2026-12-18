import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { SITE, createSiteClient, parseSession } from "./api.mjs"
import { openBrowserSession } from "./browser.mjs"
import { countModelItems, packHistory } from "./history.mjs"
import { createTurnLimitStore, limitScope, modelBudget, parseTurnFeedback } from "./turn-limits.mjs"
import { inspectStream } from "./stream-limits.mjs"
import { createOpenCodeModelLoader } from "./openminds-template.mjs"

const PROVIDER = "openminds"
const specs = {
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", context: 1050000, output: 128000 },
  "gpt-6-astra": { name: "GPT-6 Astra", context: 1050000, output: 128000 },
}
const keyOf = auth => auth?.key ?? auth?.access
const efforts = ["low", "medium", "high", "xhigh", "max"]

function modelEntry(id, name, baseUrl, group, funded = true, configuredSpec) {
  const spec = configuredSpec ?? specs[id]
  const configuredLevels = spec?.variants && typeof spec.variants === "object" ? Object.keys(spec.variants) : efforts
  const levels = group?.maxEffort && efforts.includes(group.maxEffort)
    ? configuredLevels.filter(level => level === "none" || efforts.includes(level) && efforts.indexOf(level) <= efforts.indexOf(group.maxEffort))
    : configuredLevels
  const reasoning = Boolean(spec && configuredLevels.length)
  const title = name ?? spec?.name ?? id
  return {
    id,
    name: group ? `${title} · ${group.rate}×（${group.name}）${funded ? "" : "（余额不足）"}` : title,
    api: { id, url: baseUrl, npm: "@ai-sdk/openai" },
    limit: { context: spec?.limit?.context ?? spec?.context ?? 128000, output: spec?.limit?.output ?? spec?.output ?? 32768 },
    reasoning, tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: { temperature: !reasoning, reasoning, toolcall: true, attachment: false, input: { text: true }, output: { text: true } },
    variants: spec ? Object.fromEntries(levels.map(level => [level, { reasoningEffort: level }])) : {},
    ...(group ? { rate: group.rate } : {}),
  }
}

export const OpenmindsPlugin = async (input = {}, options = {}) => {
  const baseUrl = new URL(options.baseUrl ?? `${SITE}/v1`).href.replace(/\/+$/, "")
  const panelBase = new URL(options.panelBaseUrl ?? new URL(baseUrl).origin).href.replace(/\/+$/, "")
  const api = createSiteClient(panelBase, baseUrl, options.userAgent)
  const loadOpenCodeModels = createOpenCodeModelLoader({ fetchImpl: options.openCodeConfigFetch, siteUrl: panelBase })
  const limits = createTurnLimitStore(input.directory ?? input.worktree)
  const renewals = new Map()
  const latestSessions = new Map()
  const signIns = new Map()
  const claims = new Map()
  const packing = options.historyPacking !== false
  const save = body => input.client?.auth?.set({ path: { id: PROVIDER }, body })

  async function renew(auth, signal) {
    if (!auth.refresh) throw new Error("网页会话已过期，请重新登录 OpenMinds")
    const cached = latestSessions.get(keyOf(auth))
    if (cached?.previous === auth.refresh && cached.session.expires > Date.now()) return { ...auth, ...cached.session }
    const pending = renewals.get(auth.refresh) ?? api.refresh(auth.refresh, signal)
    renewals.set(auth.refresh, pending)
    try {
      const session = await pending
      latestSessions.set(keyOf(auth), { previous: auth.refresh, session })
      return { ...auth, ...session }
    } finally {
      if (renewals.get(auth.refresh) === pending) renewals.delete(auth.refresh)
    }
  }

  async function withSession(auth, run, signal) {
    const known = latestSessions.get(keyOf(auth))
    const token = known?.previous === auth.refresh ? known.session.panelToken : auth.panelToken
    try {
      return await run(token)
    } catch (error) {
      if (error.status !== 401) throw error
      const updated = await renew(auth, signal)
      await save(updated)
      return run(updated.panelToken)
    }
  }

  async function routes(token, explicit, create, signal) {
    const [groups, keys] = await Promise.all([api.groups(token, signal), api.keys(token, signal)])
    const groupKeys = {}
    for (const group of groups) {
      const chosen = keys.find(key => key.groupId === group.id && key.active && key.key === explicit) ??
        keys.find(key => key.groupId === group.id && key.active && key.key)
      if (chosen) { groupKeys[group.id] = chosen.key; continue }
      if (create && !keys.some(key => key.groupId === group.id)) groupKeys[group.id] = await api.createKey(token, group.id, signal)
    }
    return { groups, groupKeys }
  }

  async function signIn(session, explicit, signal) {
    const profile = await api.profile(session.accessToken, signal)
    const previous = signIns.get(profile.id) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(async () => {
      const available = await routes(session.accessToken, explicit, !explicit && options.createKeysOnLogin !== false, signal)
      if (explicit && !Object.values(available.groupKeys).includes(explicit)) {
        throw new Error("填写的 API Key 不属于当前 OpenMinds 账号的可用分组")
      }
      const primary = available.groups.find(group => explicit && available.groupKeys[group.id] === explicit) ??
        available.groups.find(group => available.groupKeys[group.id])
      if (!primary) throw new Error("账号没有可用的 OpenAI 分组密钥，请在面板创建 API Key")
      const access = available.groupKeys[primary.id]
      await api.models(access, signal)
      return {
        type: "success", access, panelToken: session.accessToken,
        refresh: session.refreshToken, expires: session.expiresAt, accountId: profile.email,
        metadata: { userId: profile.id, email: profile.email, ...available, primaryGroup: primary.id },
      }
    })
    signIns.set(profile.id, pending)
    try { return await pending } finally { if (signIns.get(profile.id) === pending) signIns.delete(profile.id) }
  }

  async function loader(getAuth) {
    const initial = await getAuth()
    if (!keyOf(initial)) return {}
    return {
      baseURL: baseUrl, apiKey: keyOf(initial),
      async fetch(target, init = {}) {
        const url = new URL(target instanceof Request ? target.url : target, baseUrl + "/")
        const request = target instanceof Request
          ? new Request(target, init) : new Request(url, init)
        const headers = new Headers(request.headers)
        headers.delete("authorization")
        headers.delete("x-api-key")
        headers.delete("x-goog-api-key")
        if (url.origin !== new URL(baseUrl).origin) return fetch(request, { headers, redirect: "manual" })
        const auth = await getAuth()
        const jsonRequest = request.method !== "GET" && request.method !== "HEAD" &&
          !headers.get("content-type")?.includes("multipart") && /\/(?:responses|chat\/completions)\/?$/.test(url.pathname)
        const body = jsonRequest ? await request.clone().json() : undefined
        const groupId = body && auth.metadata?.modelGroups?.[body.model]
        const key = groupId ? auth.metadata.groupKeys[groupId] : keyOf(auth)
        if (!key) throw new Error("模型所属分组缺少 API Key，请重新登录 OpenMinds")
        headers.set("authorization", `Bearer ${key}`)
        if (options.userAgent) headers.set("user-agent", options.userAgent)
        const responses = /\/responses\/?$/.test(url.pathname) && Array.isArray(body?.input)
        if (!responses) return fetch(request, { headers, redirect: "manual" })
        const userScope = limitScope(baseUrl, key, body.model, "user")
        const modelScope = limitScope(baseUrl, key, body.model, "model")
        const pack = async () => packing ? { ...body, input: packHistory(body.input, {
          user: await limits.get(userScope), model: await limits.get(modelScope),
        }) } : body
        const send = async (payload, retry) => {
          const sentModels = countModelItems(payload.input)
          const remember = feedback => feedback.metric === "user"
            ? limits.remember(userScope, feedback.limit)
            : sentModels > 0 || feedback.limit !== undefined
              ? limits.remember(modelScope, modelBudget(feedback, sentModels)) : Promise.resolve()
          headers.delete("content-length")
          const response = await fetch(request.url, {
            method: request.method, headers, body: JSON.stringify(payload), signal: request.signal, redirect: "manual",
          })
          const inspected = await inspectStream(response, remember, { peek: packing && retry })
          const eventStream = response.headers.get("content-type")?.includes("text/event-stream")
          const result = !eventStream ? await response.clone().json().catch(() => undefined) : undefined
          const feedback = inspected.feedback ?? (result?.status !== "completed" ? parseTurnFeedback(result) : undefined)
          if (!feedback) return inspected.response
          await remember(feedback)
          if (!packing || !retry || result?.output?.length || result?.response?.output?.length) return inspected.response
          const next = await pack()
          const reduced = feedback.metric === "model" ? countModelItems(next.input) < sentModels :
            next.input.filter(item => item.role === "user").length < payload.input.filter(item => item.role === "user").length
          if (!reduced) return inspected.response
          await inspected.response.body.cancel()
          return send(next, false)
        }
        return send(await pack(), true)
      },
    }
  }

  async function usage(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth()
    if (!keyOf(auth)) return { error: "账号未登录", windows: [] }
    try {
      if (!auth.panelToken) {
        const data = await api.keyUsage(keyOf(auth), signal)
        return {
          plan: "API Key", balance: `${data.balance.toFixed(2)} USD`,
          windows: [
            data.quota?.limit > 0 ? { name: "密钥额度", amount: data.quota.used, limit: data.quota.limit, used: data.quota.used / data.quota.limit * 100, unit: "USD" } :
              { name: "账户余额", balance: data.balance, unit: "USD" },
            { name: "今日消费", display: `${data.todayCost.toFixed(4)} USD · ${data.todayRequests} 次请求 · ${data.todayTokens} tokens`, aside: true },
            { name: "每日领取", display: "需浏览器或网页令牌登录", aside: true },
          ],
        }
      }
      const [profile, dashboard, claim] = await Promise.allSettled([
        withSession(auth, token => api.profile(token, signal), signal),
        withSession(auth, token => api.dashboard(token, signal), signal),
        withSession(auth, token => api.claimStatus(token, signal), signal),
      ])
      if (profile.status === "rejected") throw profile.reason
      const state = claim.status === "fulfilled" ? claim.value : undefined
      const astraModels = Object.entries(auth.metadata?.modelGroups ?? {}).filter(([, group]) =>
        auth.metadata.groups.some(item => item.id === group && item.source === "dedicated"),
      ).map(([model]) => model)
      if (!astraModels.length && state?.astra) astraModels.push("gpt-6-astra")
      const windows = [{ name: "账户余额", balance: profile.value.balance, unit: "USD", ...(astraModels.length ? { notModels: astraModels } : {}) }]
      if (state?.astra) windows.push({
        name: "Astra 专属额度", balance: state.astra.left, unit: "USD", models: astraModels,
        display: `可用 ${state.astra.left.toFixed(2)} USD · 今日已用 ${state.astra.usedToday.toFixed(4)} USD`,
      })
      if (dashboard.status === "fulfilled") windows.push({
        name: "今日消费", aside: true,
        display: `${dashboard.value.todayCost.toFixed(4)} USD · ${dashboard.value.todayRequests} 次请求 · ${dashboard.value.todayTokens} tokens`,
      })
      if (dashboard.status === "rejected") windows.push({ name: "今日消费", display: dashboard.reason.message, aside: true })
      windows.push({
        name: "每日领取", aside: true, ...(state ? { resetsAt: state.until } : {}),
        display: state ? !state.enabled ? "领取已暂停" : state.claimed ? `今日已领 ${state.claimedAmount.toFixed(2)} USD` :
          state.available < 0.01 ? `余额已达到今日目标 ${state.target.toFixed(2)} USD` : `今日可领 ${state.available.toFixed(2)} USD · 目标 ${state.target.toFixed(2)} USD` : claim.reason.message,
      })
      return { user: profile.value.email, plan: "每日公益额度", balance: `${profile.value.balance.toFixed(2)} USD`, windows }
    } catch (error) {
      return { error: error.status === 404 && !auth.panelToken ? "OpenMinds 未开放 API Key 用量查询，请使用浏览器或网页令牌登录" : error.message, windows: [] }
    }
  }

  async function checkin(getAuth) {
    const auth = await getAuth()
    if (!auth.panelToken) return { outcome: "ineligible", message: "请使用浏览器或网页令牌登录后领取" }
    if (claims.has(keyOf(auth))) return claims.get(keyOf(auth))
    const pending = (async () => {
      try {
        const state = await withSession(auth, token => api.claimStatus(token))
        if (!state.enabled) return { outcome: "inactive", until: state.until, message: "每日领取已暂停" }
        if (state.claimed) return { outcome: "done", until: state.until, message: `今日已领 ${state.claimedAmount.toFixed(2)} USD` }
        if (state.available < 0.01) return { outcome: "ineligible", until: state.until, message: `余额已达到今日目标 ${state.target.toFixed(2)} USD` }
        const amount = await withSession(await getAuth(), token => api.claimDaily(token))
        const verified = await withSession(await getAuth(), token => api.claimStatus(token)).catch(() => undefined)
        return {
          outcome: "claimed", credit: amount, until: verified?.until ?? state.until,
          message: verified?.claimed ? `领取成功，获得 ${amount.toFixed(2)} USD` : `已到账 ${amount.toFixed(2)} USD，领取状态待刷新`,
        }
      } catch (error) {
        if (error.status === 409) {
          const state = await withSession(await getAuth(), token => api.claimStatus(token)).catch(() => undefined)
          if (state?.claimed) return { outcome: "done", until: state.until, message: "今日已经领取" }
        }
        return { outcome: "failed", message: error.status === 401 ? "网页会话已过期，请重新登录 OpenMinds" : error.message }
      }
    })()
    claims.set(keyOf(auth), pending)
    try { return await pending } finally { if (claims.get(keyOf(auth)) === pending) claims.delete(keyOf(auth)) }
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER], name: "OpenMinds", npm: "@ai-sdk/openai", api: baseUrl,
        models: Object.fromEntries(Object.entries(specs).map(([id, spec]) => [id, modelEntry(id, spec.name, baseUrl)])),
      }
    },
    auth: {
      provider: PROVIDER,
      icon: `data:image/png;base64,${readFileSync(new URL("./icon.png", import.meta.url)).toString("base64")}`,
      methods: [
        {
          type: "oauth", label: "OpenMinds 浏览器登录（可自动领取）",
          async authorize(_values, { signal } = {}) {
            const browser = await openBrowserSession(`${panelBase}/login`, { signal })
            return {
              url: "", method: "auto", opened: true,
              instructions: "请在独立的 Chrome / Edge 窗口登录 OpenMinds，登录后会自动完成。",
              async callback(_code, { signal: callbackSignal } = {}) {
                try {
                  const session = await browser.session(300000, callbackSignal ?? signal)
                  return await signIn(parseSession(JSON.stringify(session)), "", callbackSignal ?? signal)
                } catch (error) { return { type: "failed", error: error.message } }
                finally { await browser.close().catch(() => {}) }
              },
            }
          },
        },
        {
          type: "api", label: "OpenMinds API Key",
          prompts: [{ type: "password", key: "apiKey", message: "API Key", placeholder: "sk-…" }],
          async authorize(values, { signal } = {}) {
            try {
              const key = String(values.apiKey ?? "").trim()
              if (!key) throw new Error("请填写 API Key")
              await api.models(key, signal)
              return { type: "success", key, metadata: { keyId: createHash("sha256").update(key).digest("hex") } }
            } catch (error) { return { type: "failed", error: error.message } }
          },
        },
        {
          type: "api", label: "OpenMinds 网页令牌（可自动领取）",
          prompts: [
            { type: "password", key: "accessToken", message: "网页 access_token 或 JSON", placeholder: "localStorage.auth_token" },
            { type: "password", key: "refreshToken", message: "refresh_token（可选，用于续期）" },
            { type: "password", key: "apiKey", message: "API Key（留空则复用或创建分组密钥）" },
          ],
          async authorize(values, { signal } = {}) {
            try {
              return await signIn(parseSession(values.accessToken, values.refreshToken), String(values.apiKey ?? "").trim(), signal)
            } catch (error) { return { type: "failed", error: error.message } }
          },
        },
      ],
      refreshLead: 300000,
      async refresh(auth) { return auth.refresh ? renew(auth) : {} },
      loader, usage, checkin,
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        if (!keyOf(auth)) return provider.models
        if (!auth.panelToken) {
          return Object.fromEntries((await api.models(keyOf(auth), signal)).map(model => [model.id, modelEntry(model.id, model.display_name, baseUrl)]))
        }
        const [available, profile, configuredModels] = await Promise.all([
          withSession(auth, token => routes(token, keyOf(auth), false, signal), signal),
          withSession(auth, token => api.profile(token, signal), signal),
          loadOpenCodeModels(signal).catch(error => {
            console.warn(`[openminds] Could not load the OpenCode model configuration; using /v1/models: ${error.message}`)
            return undefined
          }),
        ])
        const funded = group => (group.source === "dedicated" ? profile.dedicatedBalance : profile.balance) !== undefined &&
          (group.source === "dedicated" ? profile.dedicatedBalance : profile.balance) > 0
        const groups = [...available.groups].sort((a, b) => Number(funded(b)) - Number(funded(a)) ||
          Number(b.id === auth.metadata.primaryGroup) - Number(a.id === auth.metadata.primaryGroup) || a.rate - b.rate)
        const catalog = {}
        const modelGroups = {}
        for (const group of groups) {
          const key = available.groupKeys[group.id]
          if (!key) continue
          for (const model of await api.models(key, signal)) {
            if (catalog[model.id]) continue
            const balance = group.source === "dedicated" ? profile.dedicatedBalance : profile.balance
            catalog[model.id] = modelEntry(model.id, model.display_name, baseUrl, group, balance === undefined || balance > 0)
            modelGroups[model.id] = group.id
          }
        }
        if (configuredModels) {
          const currentGroup = groups.find(group => available.groupKeys[group.id] === keyOf(auth))
          for (const [id, spec] of Object.entries(configuredModels)) {
            const group = groups.find(item => item.id === modelGroups[id]) ?? currentGroup
            if (!group || !available.groupKeys[group.id]) continue
            const balance = group.source === "dedicated" ? profile.dedicatedBalance : profile.balance
            catalog[id] = modelEntry(id, spec.name, baseUrl, group, balance === undefined || balance > 0, spec)
            modelGroups[id] = group.id
          }
        }
        const metadata = { ...auth.metadata, ...available, modelGroups }
        if (JSON.stringify(metadata) !== JSON.stringify(auth.metadata)) {
          const known = latestSessions.get(keyOf(auth))
          await save({ ...auth, ...(known?.previous === auth.refresh ? known.session : {}), metadata })
        }
        return catalog
      },
    },
  }
}
