/**
 * Local HTTP endpoints behind the Cherry Plus settings panel.
 * Routes are exact, anonymous at the web-server layer, and guarded by a
 * same-origin + custom-header check that cross-site pages cannot satisfy.
 */
import { PROVIDER_ID } from './adapter.mjs'

export const API_PREFIX = '/dsh-cherry-plus/api'

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  res.end(body)
}

function allowed(req, res) {
  if (req.headers['x-dsh-cherry-plus'] !== '1') {
    sendJson(res, 403, { error: '缺少插件请求头' })
    return false
  }
  const origin = req.headers.origin
  if (origin) {
    let originHost = ''
    try { originHost = new URL(origin).host } catch { originHost = '' }
    if (!originHost || originHost !== req.headers.host) {
      sendJson(res, 403, { error: '已拒绝跨站请求' })
      return false
    }
  }
  const site = req.headers['sec-fetch-site']
  if (site && site !== 'same-origin' && site !== 'none') {
    sendJson(res, 403, { error: '已拒绝跨站请求' })
    return false
  }
  return true
}

function methodNotAllowed(res, allow) {
  sendJson(res, 405, { error: `仅支持 ${allow} 请求` }, { allow })
}

function readJsonBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (status, message) => {
      if (done) return
      done = true
      const error = new Error(message)
      error.status = status
      reject(error)
    }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        fail(413, '请求内容过大')
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) { resolve({}); return }
      try {
        resolve(JSON.parse(text))
      } catch {
        const error = new Error('请求内容不是有效的 JSON')
        error.status = 400
        reject(error)
      }
    })
    req.on('error', () => fail(400, '读取请求内容失败'))
  })
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export function registerRoutes({ webServer, cloud, login, onCatalogChanged, version = '0.0.0' }) {
  const snapshot = () => {
    const local = cloud.getStatusLocal()
    const loginState = login.getState()
    const cached = cloud.getCachedCatalog()
    return {
      providerId: PROVIDER_ID,
      version,
      signedIn: local.signedIn,
      account: local.signedIn
        ? {
            id: local.accountId,
            displayName: local.displayName,
            apiOrigin: local.apiOrigin,
            sessionExpiresAt: local.sessionExpiresAt,
          }
        : null,
      login: {
        phase: loginState.phase,
        url: loginState.url ?? null,
        error: loginState.error ?? null,
      },
      catalog: cached
        ? {
            fetchedAt: cached.fetchedAt,
            plans: cached.summary.plans,
            quota: cached.summary.quota,
            accountExpiresAt: cached.summary.accountExpiresAt,
            models: cached.models.map((model) => ({
              id: model.id,
              name: model.display_name,
              capabilities: model.capabilities,
              contextWindow: model.context_window,
              maxOutputTokens: model.max_output_tokens,
              endpointType: model.endpoint_type,
            })),
          }
        : null,
    }
  }

  const routes = [
    {
      path: `${API_PREFIX}/status`,
      method: 'GET',
      handle: async () => ({ status: 200, body: snapshot() }),
    },
    {
      path: `${API_PREFIX}/login`,
      method: 'POST',
      handle: async () => {
        try {
          const { url } = await login.start()
          return { status: 200, body: { url } }
        } catch (error) {
          return { status: 400, body: { error: errorMessage(error) } }
        }
      },
    },
    {
      path: `${API_PREFIX}/login/complete`,
      method: 'POST',
      handle: async (req) => {
        let body
        try {
          body = await readJsonBody(req)
        } catch (error) {
          return { status: error.status || 400, body: { error: errorMessage(error) } }
        }
        const raw = typeof body === 'string' ? body : (body?.callbackUrl ?? body?.url ?? '')
        const result = await login.completeFromUrl(typeof raw === 'string' ? raw : '')
        if (result.ok) {
          onCatalogChanged?.()
          return { status: 200, body: snapshot() }
        }
        return { status: result.status || 400, body: { error: result.message || '登录失败', status: snapshot() } }
      },
    },
    {
      path: `${API_PREFIX}/login/cancel`,
      method: 'POST',
      handle: async () => {
        await login.cancel()
        return { status: 200, body: snapshot() }
      },
    },
    {
      path: `${API_PREFIX}/logout`,
      method: 'POST',
      handle: async () => {
        await login.cancel()
        await cloud.logout()
        onCatalogChanged?.()
        return { status: 200, body: snapshot() }
      },
    },
    {
      path: `${API_PREFIX}/refresh`,
      method: 'POST',
      handle: async () => {
        if (!cloud.isSignedIn()) {
          return { status: 401, body: { error: '尚未登录 Cherry Plus' } }
        }
        try {
          await cloud.syncCatalog({ force: true })
          onCatalogChanged?.()
          return { status: 200, body: snapshot() }
        } catch (error) {
          return { status: 502, body: { error: errorMessage(error), status: snapshot() } }
        }
      },
    },
    {
      path: `${API_PREFIX}/models`,
      method: 'GET',
      handle: async () => {
        const cached = cloud.getCachedCatalog()
        if (!cached && cloud.isSignedIn()) {
          try { await cloud.syncCatalog() } catch (error) { return { status: 502, body: { error: errorMessage(error) } } }
        }
        const current = cloud.getCachedCatalog()
        return {
          status: 200,
          body: {
            models: (current?.models ?? []).map((model) => ({
              id: model.id,
              name: model.display_name,
              capabilities: model.capabilities,
              contextWindow: model.context_window,
              maxOutputTokens: model.max_output_tokens,
              endpointType: model.endpoint_type,
            })),
          },
        }
      },
    },
  ]

  const disposers = []
  for (const route of routes) {
    const dispose = webServer.register({
      kind: 'exact',
      path: route.path,
      auth: 'anonymous',
      handler: async (req, res) => {
        try {
          if (!allowed(req, res)) return
          if (String(req.method).toUpperCase() !== route.method) {
            methodNotAllowed(res, route.method)
            return
          }
          const result = await route.handle(req)
          sendJson(res, result.status, result.body)
        } catch (error) {
          sendJson(res, 500, { error: errorMessage(error) })
        }
      },
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return disposers
}
