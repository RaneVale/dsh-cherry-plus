/**
 * Cherry Cloud session client: device-signed requests, token rotation,
 * account snapshot and the entitled model catalog.
 */
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createDeviceKeyPair, createDeviceSignature, createIdempotencyKey, resolveMachineCode } from './signature.mjs'
import { CredentialStore, resolveStateDir } from './store.mjs'

export const OFFICIAL_CLOUD_ORIGINS = Object.freeze([
  'https://cloud.cherryai.com.cn',
  'https://cloud.cherryai.com',
])

export const ACCESS_REFRESH_SKEW_MS = 60_000
export const CATALOG_TTL_MS = 60_000
const CONTROL_TIMEOUT_MS = 30_000
const REFRESH_ATTEMPT_TIMEOUT_MS = 10_000
const REFRESH_RETRY_WINDOW_MS = 45_000

export class CherryCloudError extends Error {
  constructor(message, code, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined)
    this.name = 'CherryCloudError'
    this.code = code
    if (options.status !== undefined) this.status = options.status
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs
  }
}

function signInRequired(message = '尚未登录 Cherry Plus，请在「设置 → Cherry Plus」中登录') {
  return new CherryCloudError(message, 'ACCOUNT_SIGN_IN_REQUIRED', { status: 401 })
}

async function discard(response) {
  try { await response.body?.cancel() } catch { /* body already consumed or locked */ }
}

async function readText(response, limit = 64 * 1024) {
  try {
    const text = await response.text()
    return text.length > limit ? `${text.slice(0, limit)}…` : text
  } catch {
    return ''
  }
}

function parseRetryAfter(response) {
  const value = response.headers.get('retry-after')
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000)
  const date = Date.parse(value)
  if (Number.isFinite(date) && date > Date.now()) return date - Date.now()
  return undefined
}

function sanitizeModel(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id === '') return null
  const features = Array.isArray(raw.available_features) ? raw.available_features.filter((item) => typeof item === 'string') : []
  const capabilities = Array.isArray(raw.capabilities) ? raw.capabilities.filter((item) => typeof item === 'string') : []
  const endpoint = typeof raw.endpoint_type === 'string' && raw.endpoint_type ? raw.endpoint_type : 'openai-chat-completions'
  return {
    id: raw.id,
    display_name: typeof raw.display_name === 'string' && raw.display_name ? raw.display_name : raw.id,
    endpoint_type: endpoint,
    context_window: Number.isFinite(raw.context_window) && raw.context_window > 0 ? raw.context_window : 0,
    max_output_tokens: Number.isFinite(raw.max_output_tokens) && raw.max_output_tokens > 0 ? raw.max_output_tokens : 0,
    capabilities,
    available_features: features,
    provider: typeof raw.provider === 'string' ? raw.provider : null,
    standalone: raw.standalone === true,
    requires_login: raw.requires_login,
    activation_required: raw.activation_required,
    is_default: raw.is_default === true,
  }
}

function projectUsableModels(account, catalogData) {
  const entitlements = Array.isArray(account?.entitlements) ? account.entitlements : []
  const active = entitlements.filter((item) => item && item.status === 'active')
  const entitledIds = new Set(active.flatMap((item) => (Array.isArray(item.model_ids) ? item.model_ids : [])))
  const isAmd = (model) => model.provider === 'amd'
  const isStandalone = (model) => model.standalone === true && !isAmd(model)
  const usable = (model) => {
    if (isAmd(model)) return model.activation_required !== true
    if (isStandalone(model)) return true
    return entitledIds.has(model.id)
  }
  const chatModel = (model) => {
    if (model.available_features.length === 0) return true
    return model.available_features.includes('chat') || model.available_features.includes('agent')
  }
  return catalogData.filter((model) => model && usable(model) && chatModel(model))
}

function summarizeAccount(account, fetchedAt) {
  const entitlements = Array.isArray(account?.entitlements) ? account.entitlements : []
  const active = entitlements.filter((item) => item && item.status === 'active')
  const pools = Array.isArray(account?.quota_pools) ? account.quota_pools : []
  const quota = pools.map((pool) => ({
    models: Array.isArray(pool?.model_ids) ? pool.model_ids.filter((id) => typeof id === 'string') : [],
    windows: (Array.isArray(pool?.windows) ? pool.windows : []).map((window) => ({
      limitUnits: Number.isFinite(window?.limit_units) ? window.limit_units : 0,
      usedUnits: Number.isFinite(window?.used_units) ? window.used_units : 0,
    })),
  }))
  const expiresAt = account?.session?.expires_at ? Date.parse(account.session.expires_at) : NaN
  return {
    plans: active.map((item) => ({
      id: typeof item.plan_id === 'string' ? item.plan_id : '',
      name: typeof item.plan_name === 'string' && item.plan_name ? item.plan_name : 'Cherry Plus',
      isFree: item.is_free === true,
      status: item.status,
      modelCount: Array.isArray(item.model_ids) ? item.model_ids.length : 0,
    })),
    quota,
    accountExpiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
    fetchedAt,
  }
}

export class CherryCloudClient extends EventEmitter {
  constructor(options = {}) {
    super()
    this.stateDir = resolveStateDir(options)
    this.store = new CredentialStore(this.stateDir)
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    this.trustedOrigins = new Set((options.trustedOrigins ?? OFFICIAL_CLOUD_ORIGINS).map((origin) => new URL(origin).origin))
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger ?? null
    this.machineCodeProvider = options.getMachineCode ?? ((providerOptions) => resolveMachineCode(providerOptions))
    this.device = null
    this.session = null
    this.loaded = false
    this.refreshPromise = null
    this.catalogInflight = null
    this.catalogCache = null
  }

  async init() {
    if (this.loaded) return
    const stored = await this.store.load()
    this.device = stored.device
    this.session = stored.session
    if (this.session) {
      if (!this.isTrustedOrigin(this.session.apiOrigin) || this.session.sessionExpiresAt <= this.now()) {
        this.session = null
      }
    }
    this.loaded = true
  }

  async persist() {
    await this.store.save({ version: 1, device: this.device, session: this.session })
  }

  isTrustedOrigin(origin) {
    try { return this.trustedOrigins.has(new URL(origin).origin) } catch { return false }
  }

  isSignedIn() {
    return this.session !== null && this.session.sessionExpiresAt > this.now()
  }

  getStatusLocal() {
    const session = this.isSignedIn() ? this.session : null
    return {
      signedIn: session !== null,
      accountId: session?.accountId ?? null,
      displayName: session?.displayName ?? null,
      apiOrigin: session?.apiOrigin ?? null,
      sessionExpiresAt: session?.sessionExpiresAt ?? null,
    }
  }

  /** Load the stored device or create one; the machine code is derived once and kept with the key. */
  async ensureDevice() {
    if (this.device) return this.device
    const stored = await this.store.load()
    if (stored.device) {
      this.device = stored.device
      return this.device
    }
    const keys = stored.device ?? createDeviceKeyPair()
    const machineCode = await this.machineCodeProvider({
      stateDir: this.stateDir,
      logger: this.logger,
    })
    this.device = { publicKey: keys.publicKey, privateKey: keys.privateKey, machineCode }
    await this.persist()
    return this.device
  }

  /** Store a freshly exchanged Cherry Cloud session. */
  async completeLogin({ apiOrigin, tokenSet, account }) {
    const origin = new URL(apiOrigin).origin
    if (!this.isTrustedOrigin(origin)) throw new CherryCloudError('Cherry Plus 返回了不受信任的区域地址，已拒绝登录', 'INVALID_RESPONSE')
    if (!tokenSet || typeof tokenSet.access_token !== 'string' || typeof tokenSet.refresh_token !== 'string'
      || !Number.isFinite(tokenSet.expires_in) || typeof tokenSet.session_id !== 'string') {
      throw new CherryCloudError('Cherry Plus 登录响应缺少会话令牌', 'INVALID_RESPONSE')
    }
    const sessionExpiresAt = Date.parse(tokenSet.session_expires_at)
    if (!Number.isFinite(sessionExpiresAt)) throw new CherryCloudError('Cherry Plus 登录响应缺少会话有效期', 'INVALID_RESPONSE')
    const accountId = account?.account?.id
    const deviceId = account?.device?.id
    if (typeof accountId !== 'string' || typeof deviceId !== 'string') {
      throw new CherryCloudError('Cherry Plus 登录响应缺少账号信息', 'INVALID_RESPONSE')
    }
    this.session = {
      apiOrigin: origin,
      accessToken: tokenSet.access_token,
      accessExpiresAt: this.now() + Math.floor(tokenSet.expires_in * 1000),
      refreshToken: tokenSet.refresh_token,
      sessionId: tokenSet.session_id,
      sessionExpiresAt,
      deviceId,
      accountId,
      displayName: typeof account?.account?.display_name === 'string' && account.account.display_name
        ? account.account.display_name : null,
    }
    this.catalogCache = null
    await this.persist()
    this.emit('changed', 'sign-in')
    return this.session
  }

  async clearSession(reason = 'signed-out') {
    if (!this.session) return
    this.session = null
    this.catalogCache = null
    await this.persist()
    this.emit('changed', reason)
  }

  /** Revoke the current product session remotely (best effort) and forget it locally. */
  async logout() {
    const session = this.session
    if (!session) return
    this.session = null
    this.catalogCache = null
    try {
      const active = await this.activateSession(session, false).catch(() => session)
      const url = this.resolveUrl('/api/v1/product-sessions/current', active)
      const response = await this.signedFetchOnce(url, { method: 'DELETE' }, active, { bearer: true, timeoutMs: 8000 })
      await discard(response)
    } catch (error) {
      this.logger?.warn?.('Cherry Plus 会话注销请求失败，已仅清理本地登录状态', error)
    }
    await this.persist()
    this.emit('changed', 'signed-out')
  }

  resolveUrl(path, session = this.session) {
    if (!session) throw signInRequired()
    const origin = new URL(session.apiOrigin).origin
    if (!this.isTrustedOrigin(origin)) throw signInRequired('Cherry Plus 区域地址不受信任，请重新登录')
    const url = new URL(path, `${origin}/`)
    if (url.origin !== origin) throw new CherryCloudError('Cherry Plus 请求必须停留在配置的 API 源上', 'INVALID_REQUEST')
    return url
  }

  /** Return a session with a valid access token, refreshing (single-flight) when it is about to expire. */
  async activateSession(session, forceRefresh) {
    if (!session || this.session !== session) throw signInRequired()
    if (!forceRefresh && session.accessExpiresAt - ACCESS_REFRESH_SKEW_MS > this.now()) return session
    if (this.refreshPromise) return this.refreshPromise
    const run = this.refreshSession(session)
    this.refreshPromise = run
    try {
      return await run
    } finally {
      if (this.refreshPromise === run) this.refreshPromise = null
    }
  }

  async refreshSession(session) {
    const body = JSON.stringify({ session_id: session.sessionId, refresh_token: session.refreshToken })
    const url = this.resolveUrl('/api/v1/product-sessions/refresh', session)
    const startedAt = this.now()
    let attempt = 0
    let lastError
    while (this.now() - startedAt < REFRESH_RETRY_WINDOW_MS) {
      attempt += 1
      try {
        const response = await this.signedFetchOnce(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }, session, { bearer: false, timeoutMs: REFRESH_ATTEMPT_TIMEOUT_MS })
        const code = response.headers.get('cherry-error-code')
        if (response.status === 409 && code === 'REQUEST_REPLAYED') {
          await discard(response)
          lastError = new CherryCloudError('Cherry Plus 会话刷新被判定为重放，正在重试', 'TRANSPORT')
          await delay(Math.min(400 * attempt, 1500))
          continue
        }
        if (!response.ok) {
          const text = await readText(response)
          if (response.status === 401 || response.status === 403 || code === 'ACCOUNT_DISABLED'
            || code === 'SESSION_EXPIRED' || code === 'REAUTH_REQUIRED' || code === 'AUTH_REQUIRED') {
            if (this.session === session) await this.clearSession('expired')
            throw signInRequired('Cherry Plus 登录已失效，请重新登录')
          }
          throw new CherryCloudError(
            `刷新 Cherry Plus 会话失败（HTTP ${response.status}${code ? ` ${code}` : ''}）：${text.slice(0, 200)}`,
            'HTTP',
            { status: response.status, retryAfterMs: parseRetryAfter(response) },
          )
        }
        let payload
        try { payload = await response.json() } catch {
          throw new CherryCloudError('Cherry Plus 会话刷新返回了无效的 JSON', 'INVALID_RESPONSE')
        }
        const tokenSet = payload?.token_set
        if (!tokenSet || typeof tokenSet.access_token !== 'string' || typeof tokenSet.refresh_token !== 'string'
          || !Number.isFinite(tokenSet.expires_in)) {
          throw new CherryCloudError('Cherry Plus 会话刷新响应缺少令牌', 'INVALID_RESPONSE')
        }
        if (this.session !== session) return this.session
        const sessionExpiresAt = Date.parse(tokenSet.session_expires_at)
        const next = {
          ...session,
          accessToken: tokenSet.access_token,
          accessExpiresAt: this.now() + Math.floor(tokenSet.expires_in * 1000),
          refreshToken: tokenSet.refresh_token,
          sessionId: typeof tokenSet.session_id === 'string' && tokenSet.session_id ? tokenSet.session_id : session.sessionId,
          sessionExpiresAt: Number.isFinite(sessionExpiresAt) ? sessionExpiresAt : session.sessionExpiresAt,
        }
        this.session = next
        await this.persist()
        return next
      } catch (error) {
        if (error instanceof CherryCloudError) throw error
        lastError = error
        await delay(Math.min(400 * attempt, 2000))
      }
    }
    throw new CherryCloudError(
      `无法刷新 Cherry Plus 会话：${lastError instanceof Error ? lastError.message : '网络错误'}`,
      'TRANSPORT',
      { cause: lastError },
    )
  }

  async signedFetchOnce(url, init, session, options) {
    const device = await this.ensureDevice()
    const method = String(init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    for (const name of [
      'cherry-device-id', 'cherry-machine-code', 'cherry-request-id', 'cherry-timestamp',
      'cherry-body-sha256', 'cherry-signature-version', 'cherry-signature',
      'authorization', 'idempotency-key', 'content-encoding', 'content-length',
    ]) headers.delete(name)
    const rawBody = typeof init?.body === 'string' || init?.body instanceof Uint8Array
      ? Buffer.from(init.body) : Buffer.alloc(0)
    headers.set('Cherry-Device-ID', session.deviceId)
    if (options.bearer) headers.set('Authorization', `Bearer ${session.accessToken}`)
    if (options.idempotencyKey) headers.set('Idempotency-Key', options.idempotencyKey)
    const signature = createDeviceSignature({
      privateKey: device.privateKey,
      machineCode: device.machineCode,
      method,
      requestTarget: `${url.pathname}${url.search}`,
      body: rawBody,
      idempotencyKey: options.idempotencyKey,
      now: new Date(this.now()),
    })
    for (const [name, value] of Object.entries(signature)) headers.set(name, value)

    const timeoutMs = options.timeoutMs ?? CONTROL_TIMEOUT_MS
    const signals = [AbortSignal.timeout(timeoutMs)]
    if (init?.signal) signals.push(init.signal)
    return this.fetchImpl(url.toString(), {
      method,
      headers,
      body: rawBody.byteLength > 0 ? rawBody : undefined,
      redirect: 'error',
      signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    })
  }

  /**
   * Send an authenticated, device-signed request. Handles token refresh on
   * AUTH_REQUIRED once and clears the session when the server ends it.
   */
  async authenticatedFetch(path, init = {}, options = {}) {
    const { idempotencyKey, timeoutMs = CONTROL_TIMEOUT_MS } = options
    let session = await this.activateSession(this.session, false)
    const url = this.resolveUrl(path, session)
    let response = await this.signedFetchOnce(url, init, session, { bearer: true, idempotencyKey, timeoutMs })
    let code = response.headers.get('cherry-error-code')

    if (response.status === 401 && code === 'AUTH_REQUIRED' && !options._retried) {
      await discard(response)
      session = await this.activateSession(this.session, true)
      response = await this.signedFetchOnce(url, init, session, { bearer: true, idempotencyKey, timeoutMs })
      code = response.headers.get('cherry-error-code')
    }
    if (code === 'ACCOUNT_DISABLED') {
      await discard(response)
      if (this.session === session) await this.clearSession('disabled')
      throw signInRequired('Cherry Plus 账号已被停用')
    }
    if (response.status === 401 && (code === 'SESSION_EXPIRED' || code === 'REAUTH_REQUIRED')) {
      await discard(response)
      if (this.session === session) await this.clearSession('expired')
      throw signInRequired('Cherry Plus 登录已失效，请重新登录')
    }
    return response
  }

  /** Model inference request: adds an Idempotency-Key as Cherry Cloud expects for inference paths. */
  async chatFetch(path, init = {}) {
    const idempotencyKey = init.idempotencyKey ?? createIdempotencyKey()
    const { idempotencyKey: _ignored, ...rest } = init
    return this.authenticatedFetch(path, rest, { idempotencyKey })
  }

  async getJson(path, init = {}, options = {}) {
    const response = await this.authenticatedFetch(path, { method: 'GET', ...init }, options)
    if (!response.ok) {
      const text = await readText(response)
      const code = response.headers.get('cherry-error-code')
      throw new CherryCloudError(
        `Cherry Plus 请求失败（HTTP ${response.status}${code ? ` ${code}` : ''}）${text ? `：${text.slice(0, 200)}` : ''}`,
        'HTTP',
        { status: response.status, retryAfterMs: parseRetryAfter(response) },
      )
    }
    try {
      return await response.json()
    } catch (error) {
      throw new CherryCloudError('Cherry Plus 返回了无效的 JSON', 'INVALID_RESPONSE', { cause: error })
    }
  }

  getCachedCatalog() {
    return this.catalogCache
  }

  getModel(modelId) {
    return this.catalogCache?.byId.get(modelId) ?? null
  }

  getModels() {
    return this.catalogCache?.models ?? []
  }

  async syncCatalog({ force = false, signal } = {}) {
    if (!this.isSignedIn()) {
      if (force) throw signInRequired()
      return null
    }
    const session = this.session
    const cached = this.catalogCache
    if (!force && cached && cached.sessionId === session.sessionId && this.now() - cached.fetchedAt < CATALOG_TTL_MS) {
      return cached
    }
    if (this.catalogInflight) return this.catalogInflight
    const run = this.fetchCatalog(session, signal).finally(() => {
      if (this.catalogInflight === run) this.catalogInflight = null
    })
    this.catalogInflight = run
    return run
  }

  async fetchCatalog(session, signal) {
    const requestOptions = { timeoutMs: CONTROL_TIMEOUT_MS }
    const [accountResult, catalogResult, gatewayResult] = await Promise.allSettled([
      this.getJson('/api/v1/account', { signal }, requestOptions),
      this.getJson('/v1/models?limit=1000&catalog=full', { headers: { 'anthropic-version': '2023-06-01' }, signal }, requestOptions),
      this.getJson('/v1/gateway/models', { signal }, requestOptions),
    ])
    // The access token may have been refreshed (rotating `this.session`) while the
    // requests were in flight; only treat a sign-out or account switch as a change.
    const current = this.session
    if (!current || !this.isSignedIn() || current.accountId !== session.accountId) {
      throw signInRequired('Cherry Plus 会话已变更，请重试')
    }
    if (catalogResult.status === 'rejected') throw catalogResult.reason
    if (accountResult.status === 'rejected') throw accountResult.reason

    const account = accountResult.value
    const catalog = catalogResult.value
    if (!catalog || !Array.isArray(catalog.data)) {
      throw new CherryCloudError('Cherry Plus 模型目录格式无效', 'INVALID_RESPONSE')
    }
    if (!account || !Array.isArray(account.entitlements)) {
      throw new CherryCloudError('Cherry Plus 账号信息格式无效', 'INVALID_RESPONSE')
    }
    const parsed = catalog.data.map(sanitizeModel).filter(Boolean)
    const models = projectUsableModels(account, parsed)
    const fetchedAt = this.now()
    const cache = {
      sessionId: current.sessionId,
      fetchedAt,
      models,
      byId: new Map(models.map((model) => [model.id, model])),
      gatewayModelIds: gatewayResult.status === 'fulfilled' && Array.isArray(gatewayResult.value?.data)
        ? new Set(gatewayResult.value.data.map((item) => item?.id).filter((id) => typeof id === 'string'))
        : null,
      summary: summarizeAccount(account, fetchedAt),
    }
    this.catalogCache = cache
    this.emit('changed', 'catalog')
    return cache
  }
}
