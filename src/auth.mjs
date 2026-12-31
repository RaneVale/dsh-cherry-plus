/**
 * Cherry Plus sign-in: OIDC through the official accounts-portal client with
 * a local loopback callback, exchanged for a Cherry Cloud device session.
 */
import http from 'node:http'
import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto'
import { createCherryAccount } from '@cherryinternal/accounts-portal/client'

const CALLBACK_PATH = '/cloud-auth/callback'
const LOOPBACK_HOST = '127.0.0.1'
const LOGIN_TTL_MS = 10 * 60_000
const REQUEST_TIMEOUT_MS = 30_000

/** Cherry Studio desktop version announced to Cherry Cloud when entering the product. */
export const DEFAULT_CLIENT_VERSION = '2.2.12'

function desktopPlatform(platform) {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'macos'
  if (platform === 'linux') return 'linux'
  throw new Error(`当前系统（${platform}）不支持 Cherry Plus 登录`)
}

function cloudPlatform(platform) {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'darwin'
  if (platform === 'linux') return 'linux'
  throw new Error(`当前系统（${platform}）不支持 Cherry Plus 登录`)
}

export function loopbackRedirect(registration, port) {
  const url = new URL(registration.redirectUri)
  if (url.protocol !== 'http:' || url.hostname !== LOOPBACK_HOST || url.pathname !== CALLBACK_PATH) {
    throw new Error('Cherry Plus 登录回调地址不受支持')
  }
  url.port = String(port)
  return url.toString()
}

function memoryStorage() {
  const values = new Map()
  return {
    get: async (key) => values.get(key) ?? null,
    set: async (key, value) => { values.set(key, value) },
    delete: async (key) => { values.delete(key) },
  }
}

function nodeCrypto() {
  return {
    randomBytes: (length) => new Uint8Array(nodeRandomBytes(length)),
    sha256: async (data) => new Uint8Array(createHash('sha256').update(data).digest()),
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]))
}

function page(title, heading, body, tone) {
  const accent = tone === 'error' ? '#c0392b' : '#e2554f'
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    background: #f6f6f7; color: #1f2328; }
  @media (prefers-color-scheme: dark) { body { background: #17181a; color: #eceef1; } .card { background: #222428 !important; border-color: #35383d !important; } .hint { color: #a1a7b0 !important; } }
  .card { width: min(420px, calc(100vw - 48px)); box-sizing: border-box; padding: 32px 28px; border-radius: 16px;
    background: #ffffff; border: 1px solid #e4e6ea; box-shadow: 0 12px 32px rgba(0, 0, 0, .08); text-align: center; }
  .dot { width: 44px; height: 44px; margin: 0 auto 16px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
    background: ${accent}; color: #fff; font-size: 22px; font-weight: 600; }
  h1 { margin: 0 0 10px; font-size: 20px; font-weight: 600; }
  p { margin: 0; font-size: 14px; line-height: 1.65; color: #4a5058; word-break: break-word; }
  .hint { margin-top: 14px; font-size: 12px; color: #7c838c; }
</style>
</head>
<body>
  <main class="card">
    <div class="dot">${tone === 'error' ? '!' : '✓'}</div>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(body)}</p>
    <p class="hint">${tone === 'error' ? '请关闭此页并回到 DeepSeek Harness 重试。' : '现在可以关闭此页，回到 DeepSeek Harness 继续。'}</p>
  </main>
</body>
</html>`
}

function respondHtml(res, status, html, done) {
  if (res.writableEnded) { done?.(); return }
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
  })
  res.end(html, () => { if (done) setImmediate(done) })
}

function respondText(res, status, text) {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

function describeError(error) {
  const code = error && typeof error === 'object' ? error.code : undefined
  const message = error instanceof Error ? error.message : String(error)
  if (code === 'network_error') return '无法连接 Cherry Plus 登录服务，请检查网络后重试'
  if (code === 'state_mismatch' || code === 'no_pending_sign_in') return '登录回调与当前登录请求不匹配'
  if (code === 'config_unavailable' || code === 'region_unavailable') return 'Cherry Plus 登录区域服务暂不可用，请稍后重试'
  return message || 'Cherry Plus 登录失败'
}

class LoginRejectedError extends Error {}

export class LoginController {
  constructor(cloud, options = {}) {
    this.cloud = cloud
    this.createAccountImpl = options.createAccount ?? createCherryAccount
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    this.clientVersion = options.clientVersion || DEFAULT_CLIENT_VERSION
    this.appVersion = options.appVersion || this.clientVersion
    this.platform = options.platform ?? process.platform
    this.logger = options.logger ?? null
    this.state = { phase: 'idle', url: null, error: null }
    this.server = null
    this.abortController = null
    this.timer = null
    this.account = null
    this.device = null
    this.settling = false
    this.cleaned = true
  }

  getState() {
    return { ...this.state }
  }

  async start() {
    if (this.state.phase === 'pending' && this.state.url) return { url: this.state.url }
    this.cleanup()
    this.state = { phase: 'idle', url: null, error: null }

    let device
    try {
      device = await this.cloud.ensureDevice()
    } catch (error) {
      const message = describeError(error)
      this.state = { phase: 'error', url: null, error: message }
      throw new Error(message, { cause: error })
    }

    const server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((error) => {
        respondText(res, 500, `internal error: ${error instanceof Error ? error.message : String(error)}`)
      })
    })
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, LOOPBACK_HOST, () => resolve())
      })
    } catch (error) {
      const message = `无法启动本地登录回调服务：${error instanceof Error ? error.message : String(error)}`
      this.state = { phase: 'error', url: null, error: message }
      throw new Error(message, { cause: error })
    }
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const abortController = new AbortController()
    this.server = server
    this.abortController = abortController
    this.device = device
    this.cleaned = false
    this.settling = false

    try {
      this.account = this.createAccountImpl({
        client: 'community_desktop',
        platform: desktopPlatform(this.platform),
        appVersion: this.appVersion,
        redirectUri: (registration) => loopbackRedirect(registration, port),
        storage: memoryStorage(),
        crypto: nodeCrypto(),
        now: () => Date.now(),
        fetch: (input, init) => {
          const signals = [abortController.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]
          if (init?.signal) signals.push(init.signal)
          return this.fetchImpl(input instanceof Request ? input : String(input), {
            ...init,
            signal: AbortSignal.any(signals),
          })
        },
      })
      const started = await this.account.beginSignIn()
      if (!started || typeof started.url !== 'string' || !/^https:\/\//.test(started.url)) {
        throw new Error('Cherry Plus 登录服务返回了无效的登录地址')
      }
      this.state = { phase: 'pending', url: started.url, error: null }
      this.timer = setTimeout(() => {
        this.fail('登录超时（10 分钟），请重新发起登录')
      }, LOGIN_TTL_MS)
      this.timer.unref?.()
      return { url: started.url }
    } catch (error) {
      this.logger?.warn?.('Cherry Plus：发起登录失败', error)
      const message = describeError(error)
      this.cleanup()
      this.state = { phase: 'error', url: null, error: message }
      throw new Error(message, { cause: error })
    }
  }

  async handleRequest(req, res) {
    let url
    try {
      // Keep the loopback port: the callback URL must match the exact
      // redirect_uri registered for this sign-in attempt.
      const address = this.server?.address()
      const port = typeof address === 'object' && address ? `:${address.port}` : ''
      url = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}${port}`)
    } catch {
      respondText(res, 400, 'bad request')
      return
    }
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH) {
      respondText(res, 404, 'not found')
      return
    }
    if (this.state.phase !== 'pending' || this.cleaned) {
      respondHtml(res, 400, page('登录已失效', '登录请求已失效', '本次登录已结束或已超时，请回到 DeepSeek Harness 重新发起登录。', 'error'))
      return
    }
    if (this.settling) {
      respondHtml(res, 400, page('正在处理', '登录请求正在处理中', '请稍候片刻，不要重复刷新该页面。', 'error'))
      return
    }
    this.settling = true
    try {
      const errorCode = url.searchParams.get('error')
      if (errorCode) {
        const description = url.searchParams.get('error_description') || errorCode
        throw new LoginRejectedError(`登录未完成：${description}`)
      }
      await this.account.completeSignIn(url.toString())
      const registration = typeof this.account.getRegion === 'function' ? this.account.getRegion() : undefined
      const regionOrigin = registration?.endpoints?.cloudApiOrigin
      if (!regionOrigin || !this.cloud.isTrustedOrigin(regionOrigin)) {
        throw new Error('Cherry Plus 返回了不受信任的区域地址，已拒绝登录')
      }
      const entry = await this.account.enterCloud({
        publicKey: this.device.publicKey,
        machineCode: this.device.machineCode,
        platform: cloudPlatform(this.platform),
        clientVersion: this.clientVersion,
      })
      const entryOrigin = entry?.apiOrigin ?? regionOrigin
      if (!this.cloud.isTrustedOrigin(entryOrigin)) {
        throw new Error('Cherry Plus 返回了不受信任的区域地址，已拒绝登录')
      }
      await this.cloud.completeLogin({ apiOrigin: new URL(entryOrigin).origin, tokenSet: entry?.tokenSet, account: entry?.account })
      this.state = { phase: 'signed-in', url: null, error: null }
      const name = this.cloud.getStatusLocal().displayName
      respondHtml(res, 200, page(
        'Cherry Plus 登录成功',
        `欢迎${name ? `，${name}` : ''}`,
        '已完成 Cherry Plus 登录，DeepSeek Harness 现在可以使用 Cherry Cloud 的模型了。',
        'success',
      ), () => this.cleanup())
    } catch (error) {
      if (error && typeof error === 'object' && (error.code === 'state_mismatch' || error.code === 'no_pending_sign_in')) {
        respondHtml(res, 400, page('回调无效', '该回调不属于当前登录请求', '请回到 DeepSeek Harness 重新发起登录，或重新打开登录页面。', 'error'))
        return
      }
      const message = describeError(error)
      this.logger?.warn?.('Cherry Plus：登录回调处理失败', error)
      this.state = { phase: 'error', url: null, error: message }
      respondHtml(res, 400, page('Cherry Plus 登录失败', '登录失败', message, 'error'), () => this.cleanup())
    } finally {
      this.settling = false
    }
  }

  fail(message) {
    this.state = { phase: 'error', url: null, error: message }
    this.cleanup()
  }

  async cancel() {
    if (this.state.phase === 'pending') this.state = { phase: 'idle', url: null, error: null }
    this.cleanup()
  }

  dispose() {
    this.cleanup()
  }

  cleanup() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    if (this.abortController) { try { this.abortController.abort() } catch { /* ignore */ } this.abortController = null }
    if (this.server) {
      const server = this.server
      this.server = null
      try { server.closeAllConnections?.() } catch { /* ignore */ }
      try { server.close() } catch { /* ignore */ }
    }
    this.account = null
    this.device = null
    this.cleaned = true
  }
}
