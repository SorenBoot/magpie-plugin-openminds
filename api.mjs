export const SITE = "https://openminds.one"

export class SiteError extends Error {
  constructor(message, status, code) {
    super(message)
    this.name = "SiteError"
    this.status = status
    this.code = code
  }
}

function number(value, field, { integer = false, signed = false } = {}) {
  const parsed = typeof value === "number" || typeof value === "string" && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(parsed) || !signed && parsed < 0 || integer && !Number.isSafeInteger(parsed)) {
    throw new Error(`OpenMinds 返回的 ${field} 无效`)
  }
  return parsed
}

export function nextBeijingDay(now = Date.now()) {
  return new Date((Math.floor((now + 28800000) / 86400000) + 1) * 86400000 - 28800000).toISOString()
}

export function parseSession(raw, refresh = "") {
  const text = String(raw ?? "").trim()
  const session = text.startsWith("{") ? JSON.parse(text) : { access_token: text }
  if (typeof session.access_token !== "string" || !session.access_token.trim()) {
    throw new Error("请填写网页 access_token，或包含 access_token 的 JSON")
  }
  const accessToken = session.access_token.trim()
  const expiry = session.expires_at
  if (expiry !== undefined) {
    return { accessToken, refreshToken: String(session.refresh_token ?? refresh).trim(), expiresAt: number(expiry, "expires_at") }
  }
  let expiresAt = 0
  try {
    const jwt = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString())
    if (Number.isFinite(jwt.exp) && jwt.exp > 0) expiresAt = jwt.exp * 1000
  } catch {
    // A raw session token need not be a JWT; its first 401 can still trigger renewal.
  }
  return { accessToken, refreshToken: String(session.refresh_token ?? refresh).trim(), expiresAt }
}

export function createSiteClient(panelBase, baseUrl, userAgent) {
  async function request(url, { token, method = "GET", body, signal, panel = false } = {}) {
    const response = await fetch(url, {
      method,
      headers: {
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(panel ? { "X-User-UI-Request": "1" } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(userAgent ? { "user-agent": userAgent } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      redirect: "error",
    })
    const payload = await response.json().catch(() => {
      throw new SiteError(`OpenMinds 返回了非 JSON 响应（HTTP ${response.status}）`, response.status)
    })
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new SiteError("OpenMinds 返回的数据格式异常", response.status)
    }
    if (!response.ok || typeof payload.code === "number" && payload.code !== 0) {
      throw new SiteError(
        typeof payload.error === "string" ? payload.error : payload.error?.message ?? payload.message ?? `OpenMinds HTTP ${response.status}`,
        response.status,
        payload.error?.code ?? payload.code,
      )
    }
    return {
      data: payload.code === 0 ? payload.data : payload,
      now: Date.parse(response.headers.get("date")) || Date.now(),
    }
  }
  const panel = (path, token, signal) => request(`${panelBase}/api/v1${path}`, { token, signal, panel: true })

  return {
    async profile(token, signal) {
      const { data } = await panel("/auth/me", token, signal)
      if (!Number.isSafeInteger(data.id) || data.id < 1 || typeof data.email !== "string" || !data.email) {
        throw new Error("OpenMinds 未返回有效的账号标识")
      }
      return {
        id: data.id, email: data.email,
        balance: number(data.balance, "balance", { signed: true }),
        dedicatedBalance: data.dedicated_balance == null ? undefined : number(data.dedicated_balance, "dedicated_balance", { signed: true }),
      }
    },
    async groups(token, signal) {
      const { data } = await panel("/groups/available", token, signal)
      if (!Array.isArray(data)) throw new Error("OpenMinds 分组列表格式异常")
      return data.map(group => {
        if (!Number.isSafeInteger(group.id) || group.id < 1 || typeof group.name !== "string" || typeof group.platform !== "string") {
          throw new Error("OpenMinds 分组信息格式异常")
        }
        return {
          id: group.id, name: group.name, platform: group.platform,
          active: group.status === undefined || group.status === "active",
          rate: number(group.rate_multiplier, "rate_multiplier"),
          source: group.balance_source ?? "normal", maxEffort: group.max_reasoning_effort,
        }
      }).filter(group => group.active && group.platform === "openai")
    },
    async keys(token, signal) {
      const keys = []
      const seen = new Set()
      let snapshot
      for (let page = 1; ; page++) {
        const { data } = await panel(`/keys?page=${page}&page_size=${snapshot?.size ?? 100}`, token, signal)
        const total = number(data.total, "keys.total", { integer: true })
        const size = number(data.page_size, "keys.page_size", { integer: true })
        if (!size || data.page !== page || data.pages !== Math.max(1, Math.ceil(total / size)) || !Array.isArray(data.items) ||
            data.items.length !== Math.min(size, total - keys.length) ||
            snapshot && (snapshot.total !== total || snapshot.size !== size)) {
          throw new Error("OpenMinds 密钥分页未完整读取，未创建密钥")
        }
        snapshot ??= { total, size }
        for (const key of data.items) {
          if (!Number.isSafeInteger(key.id) || key.id < 1 || seen.has(key.id) || typeof key.key !== "string" ||
              key.group_id !== null && !Number.isSafeInteger(key.group_id)) {
            throw new Error("OpenMinds 密钥列表格式异常，未创建密钥")
          }
          seen.add(key.id)
          keys.push({ id: key.id, key: key.key, groupId: key.group_id, active: key.status === "active" })
        }
        if (keys.length === total) return keys
      }
    },
    async createKey(token, groupId, signal) {
      const { data } = await request(`${panelBase}/api/v1/keys`, {
        token, method: "POST", body: { name: `magpie-openminds-g${groupId}`, group_id: groupId }, signal, panel: true,
      })
      if (typeof data.key !== "string" || !data.key || data.group_id !== groupId) {
        throw new Error("OpenMinds 新建密钥未返回对应分组的 API Key，请在面板核对")
      }
      return data.key
    },
    async models(token, signal) {
      const { data } = await request(`${baseUrl}/models`, { token, signal })
      if (!Array.isArray(data.data) || data.data.some(model => typeof model.id !== "string" || !model.id)) {
        throw new Error("OpenMinds 模型目录格式异常")
      }
      return data.data.filter(model => !model.id.startsWith("gpt-image"))
    },
    async refresh(token, signal) {
      const { data } = await request(`${panelBase}/api/v1/auth/refresh`, {
        token: "", method: "POST", body: { refresh_token: token }, signal,
      })
      if (typeof data.access_token !== "string" || !data.access_token || typeof data.refresh_token !== "string" || !data.refresh_token) {
        throw new Error("OpenMinds 未返回有效的续期令牌")
      }
      const seconds = number(data.expires_in, "expires_in")
      if (!seconds) throw new Error("OpenMinds 续期有效期为零")
      return { panelToken: data.access_token, refresh: data.refresh_token, expires: Date.now() + seconds * 1000 }
    },
    async dashboard(token, signal) {
      const { data } = await panel("/usage/dashboard/stats?timezone=Asia%2FShanghai", token, signal)
      return {
        todayCost: number(data.today_actual_cost, "today_actual_cost"),
        todayRequests: number(data.today_requests, "today_requests", { integer: true }),
        todayTokens: number(data.today_tokens, "today_tokens", { integer: true }),
      }
    },
    async keyUsage(token, signal) {
      const { data } = await request(`${baseUrl}/usage?timezone=Asia%2FShanghai`, { token, signal })
      return {
        balance: number(data.balance, "balance", { signed: true }),
        todayCost: number(data.usage.today.actual_cost, "usage.today.actual_cost"),
        todayRequests: number(data.usage.today.requests, "usage.today.requests", { integer: true }),
        todayTokens: number(data.usage.today.total_tokens, "usage.today.total_tokens", { integer: true }),
        quota: data.quota ? {
          limit: number(data.quota.limit, "quota.limit"), used: number(data.quota.used, "quota.used"),
        } : undefined,
      }
    },
    async claimStatus(token, signal) {
      const { data, now } = await request(`${panelBase}/claim/api/status`, { token, signal })
      if (typeof data.enabled !== "boolean" || typeof data.claimed_today !== "boolean") {
        throw new Error("OpenMinds 每日领取状态格式异常")
      }
      return {
        enabled: data.enabled, claimed: data.claimed_today,
        available: number(data.available, "available"), target: number(data.target_usd, "target_usd"),
        balance: number(data.balance, "claim.balance", { signed: true }),
        claimedAmount: data.claimed_today ? number(data.claimed_amount, "claimed_amount") : 0,
        until: nextBeijingDay(now),
        astra: data.astra?.enabled ? {
          left: number(data.astra.left, "astra.left", { signed: true }),
          usedToday: number(data.astra.today_used, "astra.today_used"),
          earned: number(data.astra.earned, "astra.earned"), used: number(data.astra.used, "astra.used"),
        } : undefined,
      }
    },
    async claimDaily(token, signal) {
      const { data } = await request(`${panelBase}/claim/api/daily`, { token, method: "POST", signal })
      return number(data.amount, "领取金额（请求已提交，请刷新领取状态）")
    },
  }
}
