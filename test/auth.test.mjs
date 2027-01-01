import test from 'node:test'
import assert from 'node:assert/strict'
import { LoginController } from '../src/auth.mjs'

const TRUSTED = 'https://cloud.cherryai.com.cn'

function makeCloud({ trusted = true } = {}) {
  const calls = []
  return {
    calls,
    async ensureDevice() { return { publicKey: 'pub', privateKey: 'priv', machineCode: 'mc' } },
    isTrustedOrigin(origin) { return trusted && origin === TRUSTED },
    async completeLogin(payload) { calls.push(payload) },
    getStatusLocal() { return { signedIn: true, displayName: 'Tester' } },
  }
}

function makeAccountFactory(overrides = {}) {
  const shared = {}
  const factory = (options) => {
    const registration = { redirectUri: 'http://127.0.0.1/cloud-auth/callback' }
    const redirectUri = typeof options.redirectUri === 'function' ? options.redirectUri(registration) : options.redirectUri
    shared.redirectUri = redirectUri
    shared.options = options
    return {
      async beginSignIn() {
        return { url: `https://auth.cherryai.com.cn/oauth/v2/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=state-ok` }
      },
      async completeSignIn(callbackUrl) {
        shared.callbackUrl = callbackUrl
        if (overrides.completeSignIn) return overrides.completeSignIn(callbackUrl, redirectUri)
        const parsed = new URL(callbackUrl)
        const expected = new URL(redirectUri)
        if (parsed.protocol !== expected.protocol || parsed.host !== expected.host || parsed.pathname !== expected.pathname) {
          const error = new Error('unexpected callback address')
          error.code = 'invalid_response'
          throw error
        }
        if (parsed.searchParams.get('state') !== 'state-ok') {
          const error = new Error('the result belongs to another sign-in')
          error.code = 'state_mismatch'
          throw error
        }
        return {}
      },
      getRegion() {
        return { endpoints: { cloudApiOrigin: overrides.cloudOrigin ?? TRUSTED } }
      },
      async enterCloud() {
        return {
          apiOrigin: overrides.cloudOrigin ?? TRUSTED,
          tokenSet: {
            access_token: 'access', refresh_token: 'refresh', expires_in: 3600,
            session_id: 'session', session_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
          account: { account: { id: 'acc-1', display_name: 'Tester' }, device: { id: 'dev-1' } },
        }
      },
    }
  }
  return { factory, shared }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 25))

test('start() exposes a loopback redirect on the actual server port and cancel() cleans up', async (t) => {
  const cloud = makeCloud()
  const account = makeAccountFactory()
  const login = new LoginController(cloud, { createAccount: account.factory })
  t.after(() => login.dispose())

  const { url } = await login.start()
  assert.match(url, /^https:\/\/auth\.cherryai\.com\.cn\//)
  assert.equal(login.getState().phase, 'pending')
  const redirect = new URL(account.shared.redirectUri)
  assert.equal(redirect.hostname, '127.0.0.1')
  assert.equal(redirect.pathname, '/cloud-auth/callback')
  assert.ok(Number(redirect.port) > 0, 'redirect must carry the ephemeral loopback port')
  assert.ok(url.includes(encodeURIComponent(account.shared.redirectUri)))

  // A second start() while pending returns the same URL without restarting.
  const again = await login.start()
  assert.equal(again.url, url)

  await login.cancel()
  assert.equal(login.getState().phase, 'idle')
  assert.equal(login.server, null)
})

test('callback completes sign-in and reports the exact callback URL to the SDK', async (t) => {
  const cloud = makeCloud()
  const account = makeAccountFactory()
  const login = new LoginController(cloud, { createAccount: account.factory })
  t.after(() => login.dispose())

  const { url } = await login.start()
  const redirect = new URL(account.shared.redirectUri)
  const callback = `http://${redirect.host}/cloud-auth/callback?code=abc&state=state-ok`
  assert.ok(new URL(url).searchParams.get('redirect_uri') === account.shared.redirectUri)

  const response = await fetch(callback)
  const html = await response.text()
  assert.equal(response.status, 200)
  assert.match(html, /Cherry Plus 登录成功/)
  assert.match(html, /Tester/)
  assert.equal(account.shared.callbackUrl, callback)
  assert.equal(cloud.calls.length, 1)
  assert.equal(cloud.calls[0].apiOrigin, TRUSTED)
  assert.equal(cloud.calls[0].tokenSet.access_token, 'access')
  assert.equal(login.getState().phase, 'signed-in')
  await tick()
  assert.equal(login.server, null, 'loopback server must close after success')
  assert.equal(login.cleaned, true)
})

test('a callback with the wrong state is rejected without ending the pending sign-in', async (t) => {
  const cloud = makeCloud()
  const account = makeAccountFactory()
  const login = new LoginController(cloud, { createAccount: account.factory })
  t.after(() => login.dispose())

  await login.start()
  const redirect = new URL(account.shared.redirectUri)

  const bad = await fetch(`http://${redirect.host}/cloud-auth/callback?code=abc&state=wrong`)
  const badHtml = await bad.text()
  assert.equal(bad.status, 400)
  assert.match(badHtml, /不属于当前登录请求/)
  assert.equal(login.getState().phase, 'pending')
  assert.equal(cloud.calls.length, 0)

  const good = await fetch(`http://${redirect.host}/cloud-auth/callback?code=abc&state=state-ok`)
  assert.equal(good.status, 200)
  assert.equal(cloud.calls.length, 1)
  await tick()
  assert.equal(login.server, null)
})

test('completeFromUrl finishes a remote sign-in from the pasted callback link', async (t) => {
  const cloud = makeCloud()
  const account = makeAccountFactory()
  const login = new LoginController(cloud, { createAccount: account.factory })
  t.after(() => login.dispose())
  await login.start()
  const redirect = new URL(account.shared.redirectUri)
  const callback = `http://${redirect.host}/cloud-auth/callback?code=abc&state=state-ok`

  const wrongLink = await login.completeFromUrl('https://auth.cherryai.com.cn/oauth/v2/authorize?x=1')
  assert.equal(wrongLink.ok, false)
  assert.equal(wrongLink.status, 400)
  assert.match(wrongLink.message, /不是本次登录的回调链接/)
  assert.equal(login.getState().phase, 'pending')

  const incomplete = await login.completeFromUrl(`http://${redirect.host}/cloud-auth/callback?state=state-ok`)
  assert.equal(incomplete.ok, false)
  assert.match(incomplete.message, /缺少/)
  assert.equal(login.getState().phase, 'pending')

  const badState = await login.completeFromUrl(`http://${redirect.host}/cloud-auth/callback?code=abc&state=wrong`)
  assert.equal(badState.ok, false)
  assert.equal(login.getState().phase, 'pending')
  assert.equal(cloud.calls.length, 0)

  const ok = await login.completeFromUrl(`  ${callback}  `)
  assert.equal(ok.ok, true)
  assert.equal(ok.status, 200)
  assert.equal(login.getState().phase, 'signed-in')
  assert.equal(account.shared.callbackUrl, callback)
  assert.equal(cloud.calls.length, 1)
  assert.equal(login.server, null, 'loopback server must close after manual completion')

  const again = await login.completeFromUrl(callback)
  assert.equal(again.ok, false)
  assert.equal(again.status, 409)
})

test('provider error redirects and untrusted regions fail the sign-in', async (t) => {
  const cloud = makeCloud()
  const account = makeAccountFactory()
  const login = new LoginController(cloud, { createAccount: account.factory })
  t.after(() => login.dispose())

  await login.start()
  const redirect = new URL(account.shared.redirectUri)
  const denied = await fetch(`http://${redirect.host}/cloud-auth/callback?error=access_denied&error_description=user%20cancelled`)
  const deniedHtml = await denied.text()
  assert.equal(denied.status, 400)
  assert.match(deniedHtml, /user cancelled/)
  assert.equal(login.getState().phase, 'error')
  await tick()
  assert.equal(login.server, null)

  const untrustedCloud = makeCloud({ trusted: false })
  const untrustedAccount = makeAccountFactory({ cloudOrigin: 'https://evil.example' })
  const login2 = new LoginController(untrustedCloud, { createAccount: untrustedAccount.factory })
  t.after(() => login2.dispose())
  await login2.start()
  const redirect2 = new URL(untrustedAccount.shared.redirectUri)
  const rejected = await fetch(`http://${redirect2.host}/cloud-auth/callback?code=abc&state=state-ok`)
  const rejectedHtml = await rejected.text()
  assert.equal(rejected.status, 400)
  assert.match(rejectedHtml, /不受信任的区域地址/)
  assert.equal(untrustedCloud.calls.length, 0)
})
