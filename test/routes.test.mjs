import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { registerRoutes } from '../src/routes.mjs'

function startServer(t, { login }) {
  const handlers = new Map()
  const webServer = {
    register({ path, handler }) {
      handlers.set(path, handler)
      return () => handlers.delete(path)
    },
  }
  const cloud = {
    getStatusLocal() {
      return { signedIn: false, accountId: null, displayName: null, apiOrigin: null, sessionExpiresAt: null }
    },
    getCachedCatalog() { return null },
    isSignedIn() { return false },
  }
  const disposers = registerRoutes({
    webServer,
    cloud,
    login,
    onCatalogChanged: () => {},
    version: 'test',
  })
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const handler = handlers.get(pathname)
    if (!handler) { res.writeHead(404); res.end(); return }
    handler(req, res)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(async () => {
        for (const dispose of disposers) dispose?.()
        await new Promise((done) => server.close(done))
      })
      resolve(`http://127.0.0.1:${server.address().port}`)
    })
  })
}

function fakeLogin() {
  const calls = []
  return {
    calls,
    getState: () => ({ phase: 'pending', url: 'https://auth.example/authorize', error: null }),
    async start() { return { url: 'https://auth.example/authorize' } },
    async cancel() {},
    async completeFromUrl(raw) {
      calls.push(raw)
      if (raw === 'ok') return { ok: true, status: 200 }
      return { ok: false, status: 400, message: '这不是本次登录的回调链接' }
    },
  }
}

test('POST /dsh-cherry-plus/api/login/complete validates headers, parses JSON and reports outcome', async (t) => {
  const login = fakeLogin()
  const origin = await startServer(t, { login })
  const url = `${origin}/dsh-cherry-plus/api/login/complete`

  const noHeader = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callbackUrl: 'ok' }),
  })
  assert.equal(noHeader.status, 403)
  assert.equal(login.calls.length, 0)

  const crossSite = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-cherry-plus': '1', origin: 'http://evil.example' },
    body: JSON.stringify({ callbackUrl: 'ok' }),
  })
  assert.equal(crossSite.status, 403)
  assert.equal(login.calls.length, 0)

  const ok = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-cherry-plus': '1' },
    body: JSON.stringify({ callbackUrl: 'ok' }),
  })
  assert.equal(ok.status, 200)
  const snapshot = await ok.json()
  assert.equal(snapshot.providerId, 'cherry-plus')
  assert.equal(snapshot.login.phase, 'pending')
  assert.deepEqual(login.calls, ['ok'])

  const bad = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-cherry-plus': '1' },
    body: JSON.stringify({ callbackUrl: 'https://example.test/nope' }),
  })
  assert.equal(bad.status, 400)
  const badBody = await bad.json()
  assert.match(badBody.error, /不是本次登录的回调链接/)
  assert.equal(badBody.status.providerId, 'cherry-plus')

  const malformed = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-cherry-plus': '1' },
    body: '{oops',
  })
  assert.equal(malformed.status, 400)
  assert.match((await malformed.json()).error, /JSON/)

  const wrongMethod = await fetch(url, { headers: { 'x-dsh-cherry-plus': '1' } })
  assert.equal(wrongMethod.status, 405)
})
