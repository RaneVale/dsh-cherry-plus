import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { CherryCloudClient } from '../src/cloud.mjs'
import { CherryPlusAdapter } from '../src/adapter.mjs'

const DEVICE_INFO = { account: { id: 'acct-1', display_name: '测试用户' }, device: { id: 'device-1' } }

function sse(chunks) {
  return chunks.join('')
}

function createMockCloud() {
  const state = {
    origin: '',
    requests: [],
    signatureErrors: [],
    access: 'access-1',
    refresh: 'refresh-1',
    sessionId: 'session-1',
    refreshCount: 0,
    chatCount: 0,
    chatBehavior: 'ok',
    messageBehavior: 'ok',
    devicePublicKey: null,
    account: {
      account: { id: 'acct-1', display_name: '测试用户' },
      session: { id: 'session-1', expires_at: new Date(Date.now() + 7 * 86400_000).toISOString() },
      device: { id: 'device-1' },
      entitlements: [
        { plan_id: 'plan-1', plan_name: 'Cherry Plus', is_free: false, status: 'active', model_ids: ['m-chat', 'm-anthropic'] },
        { plan_id: 'plan-2', plan_name: 'Free', is_free: true, status: 'expired', model_ids: ['m-expired'] },
      ],
      quota_pools: [
        { model_ids: ['m-chat', 'm-anthropic'], windows: [{ limit_units: 1000, used_units: 250 }] },
      ],
    },
    catalog: {
      data: [
        {
          id: 'm-chat', display_name: 'Chat Model', endpoint_type: 'openai-chat-completions',
          context_window: 128000, max_output_tokens: 8192, capabilities: ['function-call', 'reasoning', 'image-recognition'],
          available_features: ['chat', 'agent'], is_default: true,
        },
        {
          id: 'm-anthropic', display_name: 'Claude Style', endpoint_type: 'anthropic-messages',
          context_window: 200000, max_output_tokens: 4096, capabilities: ['function-call'],
          available_features: ['chat'],
        },
        {
          id: 'm-expired', display_name: 'Expired Model', endpoint_type: 'openai-chat-completions',
          context_window: 32000, max_output_tokens: 1024, capabilities: [], available_features: ['chat'],
        },
        {
          id: 'm-standalone', display_name: 'Standalone Model', endpoint_type: 'openai-chat-completions',
          context_window: 64000, max_output_tokens: 2048, capabilities: [], available_features: ['chat'],
          standalone: true, requires_login: true,
        },
        {
          id: 'm-translate', display_name: 'Translate Only', endpoint_type: 'openai-chat-completions',
          context_window: 32000, max_output_tokens: 1024, capabilities: [], available_features: ['translate'],
          standalone: true, requires_login: true,
        },
      ],
    },
    gateway: { data: [{ id: 'm-chat' }] },
  }

  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const bodyText = body.toString('utf8')
    let json = null
    try { json = JSON.parse(bodyText) } catch { json = null }
    state.requests.push({
      method: req.method, url: req.url, headers: req.headers, bodyText, json,
    })

    if (req.headers['cherry-signature']) {
      const canonical = [
        'cherry-device-signature-v2',
        req.method,
        req.url,
        req.headers['cherry-timestamp'],
        req.headers['cherry-request-id'],
        createHash('sha256').update(body).digest('hex'),
        req.headers['idempotency-key'] || '',
        req.headers['cherry-machine-code'],
      ].join('\n')
      const ok = state.devicePublicKey && verify(
        null,
        Buffer.from(canonical, 'utf8'),
        state.devicePublicKey,
        Buffer.from(req.headers['cherry-signature'], 'base64url'),
      )
      if (!ok) state.signatureErrors.push(`${req.method} ${req.url}`)
    } else if (!req.url.startsWith('/api/v1/public/')) {
      state.signatureErrors.push(`unsigned ${req.method} ${req.url}`)
    }

    const sendJson = (status, payload, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(payload))
    }

    if (req.method === 'POST' && req.url === '/api/v1/product-sessions/refresh') {
      state.refreshCount += 1
      if (req.headers.authorization) {
        return sendJson(400, { error: { message: 'refresh must not carry a bearer token' } })
      }
      if (json?.refresh_token !== state.refresh || json?.session_id !== state.sessionId) {
        return sendJson(401, { error: { code: 'SESSION_EXPIRED', message: 'bad refresh token' } }, { 'cherry-error-code': 'SESSION_EXPIRED' })
      }
      const nextIndex = state.refreshCount + 1
      state.access = `access-${nextIndex}`
      state.refresh = `refresh-${nextIndex}`
      return sendJson(200, {
        token_set: {
          token_type: 'Bearer',
          access_token: state.access,
          expires_in: 3600,
          refresh_token: state.refresh,
          session_id: state.sessionId,
          session_expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
        },
      })
    }

    if (req.url.startsWith('/api/v1/account') || req.url.startsWith('/v1/models') || req.url.startsWith('/v1/gateway/models')
      || req.url.startsWith('/v1/chat/completions') || req.url.startsWith('/v1/messages')) {
      if (req.headers.authorization !== `Bearer ${state.access}`) {
        return sendJson(401, { error: { code: 'AUTH_REQUIRED', message: 'Authentication is required.' } }, { 'cherry-error-code': 'AUTH_REQUIRED' })
      }
    }

    if (req.method === 'GET' && req.url === '/api/v1/account') return sendJson(200, state.account)
    if (req.method === 'GET' && req.url.startsWith('/v1/models')) return sendJson(200, state.catalog)
    if (req.method === 'GET' && req.url === '/v1/gateway/models') return sendJson(200, state.gateway)

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      state.chatCount += 1
      if (state.chatBehavior === 'auth-required-once' && state.chatCount === 1) {
        return sendJson(401, { error: { code: 'AUTH_REQUIRED', message: 'Access token expired' } }, { 'cherry-error-code': 'AUTH_REQUIRED' })
      }
      if (state.chatBehavior === 'quota') {
        return sendJson(429, { error: { code: 'QUOTA_EXHAUSTED', message: 'Quota exhausted for the current plan' } },
          { 'cherry-error-code': 'QUOTA_EXHAUSTED', 'retry-after': '30' })
      }
      if (state.chatBehavior === 'session-expired') {
        return sendJson(401, { error: { code: 'SESSION_EXPIRED', message: 'Session expired' } }, { 'cherry-error-code': 'SESSION_EXPIRED' })
      }
      if (state.chatBehavior === 'context') {
        return sendJson(400, { error: { message: 'This model\'s maximum context length is 128000 tokens. Your request exceeded it.' } })
      }
      const model = json?.model
      const includeUsage = json?.stream_options?.include_usage === true
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse([
        'data: {"id":"chatcmpl-test","choices":[{"delta":{"reasoning_content":"pondering "},"finish_reason":null}]}\n\n',
        'data: {"id":"chatcmpl-test","choices":[{"delta":{"content":"pong "},"finish_reason":null}]}\n\n',
        `data: {"id":"chatcmpl-test","choices":[{"delta":{"content":"for ${model}"},"finish_reason":null}]}\n\n`,
        'data: {"id":"chatcmpl-test","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        includeUsage ? 'data: {"id":"chatcmpl-test","choices":[],"usage":{"prompt_tokens":50,"completion_tokens":7,"total_tokens":57}}\n\n' : '',
        'data: [DONE]\n\n',
      ]))
      return undefined
    }

    if (req.method === 'POST' && req.url === '/v1/messages') {
      if (state.messageBehavior === 'error') {
        return sendJson(500, { error: { type: 'api_error', message: 'Upstream exploded' } })
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_test","usage":{"input_tokens":20,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"claude pong"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]))
      return undefined
    }

    if (req.method === 'DELETE' && req.url === '/api/v1/product-sessions/current') {
      res.writeHead(204)
      res.end()
      return undefined
    }

    sendJson(404, { error: { message: `no mock route for ${req.method} ${req.url}` } })
    return undefined
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      state.origin = `http://127.0.0.1:${server.address().port}`
      resolve({ state, server, origin: state.origin })
    })
  })
}

async function setup(t, { now } = {}) {
  const mock = await createMockCloud()
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cherry-plus-test-'))
  const cloud = new CherryCloudClient({
    stateDir,
    trustedOrigins: [mock.origin],
    fetchImpl: (input, init) => fetch(input, init),
    getMachineCode: async () => 'test-machine-code',
    ...(now ? { now } : {}),
  })
  t.after(async () => {
    await new Promise((resolve) => mock.server.close(resolve))
    await fs.rm(stateDir, { recursive: true, force: true })
  })
  await cloud.init()
  const device = await cloud.ensureDevice()
  const raw = Buffer.from(device.publicKey, 'base64url')
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw])
  mock.state.devicePublicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' })
  await cloud.completeLogin({
    apiOrigin: mock.origin,
    tokenSet: {
      access_token: mock.state.access,
      refresh_token: mock.state.refresh,
      expires_in: 3600,
      session_id: mock.state.sessionId,
      session_expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
    },
    account: DEVICE_INFO,
  })
  return { mock, cloud, stateDir }
}

async function collect(iterator) {
  const out = []
  for await (const chunk of iterator) out.push(chunk)
  return out
}

test('syncCatalog signs requests, filters usable models and summarizes the account', async (t) => {
  const { mock, cloud } = await setup(t)
  assert.equal(cloud.isSignedIn(), true)
  assert.equal(cloud.getStatusLocal().displayName, '测试用户')

  const catalog = await cloud.syncCatalog({ force: true })
  assert.deepEqual(catalog.models.map((model) => model.id), ['m-chat', 'm-anthropic', 'm-standalone'])
  assert.deepEqual(catalog.gatewayModelIds ? [...catalog.gatewayModelIds] : [], ['m-chat'])
  assert.equal(catalog.summary.plans.length, 1)
  assert.equal(catalog.summary.plans[0].name, 'Cherry Plus')
  assert.equal(catalog.summary.quota.length, 1)
  assert.deepEqual(catalog.summary.quota[0].windows, [{ limitUnits: 1000, usedUnits: 250 }])

  assert.deepEqual(mock.state.signatureErrors, [])
  const paths = mock.state.requests.map((request) => `${request.method} ${request.url}`)
  assert.ok(paths.includes('GET /api/v1/account'))
  assert.ok(paths.includes('GET /v1/models?limit=1000&catalog=full'))
  assert.ok(paths.includes('GET /v1/gateway/models'))
  const catalogRequest = mock.state.requests.find((request) => request.url.startsWith('/v1/models'))
  assert.equal(catalogRequest.headers.authorization, 'Bearer access-1')
  assert.equal(catalogRequest.headers['cherry-device-id'], 'device-1')
  assert.equal(catalogRequest.headers['anthropic-version'], '2023-06-01')
  assert.equal(catalogRequest.headers['user-agent'] !== undefined, true)
})

test('adapter streams OpenAI chat completions with translated body and idempotency key', async (t) => {
  const { mock, cloud } = await setup(t)
  await cloud.syncCatalog({ force: true })
  const adapter = new CherryPlusAdapter({ cloud })
  assert.equal(adapter.providerInfo('cherry-plus').name, 'Cherry Plus')

  const infos = await adapter.listModels('cherry-plus')
  assert.deepEqual(infos.map((info) => info.id), ['m-chat', 'm-anthropic', 'm-standalone'])
  assert.deepEqual(infos[0].inputModalities, ['text', 'image'])
  assert.deepEqual(infos[1].inputModalities, ['text'])

  const resolved = await adapter.resolveModel('cherry-plus', 'm-chat')
  assert.deepEqual(resolved.context, { contextWindow: 128000 })
  assert.equal(resolved.defaultMaxTokens, 8192)

  const out = await collect(adapter.stream({
    provider: 'cherry-plus',
    model: 'm-chat',
    messages: [
      { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'be brief' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ping' }] },
    ],
    tools: [{ name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } }],
    maxTokens: 128,
    temperature: 0.5,
  }))

  assert.equal(out.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''), 'pong for m-chat')
  assert.equal(out.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join(''), 'pondering ')
  const usage = out.find((chunk) => chunk.type === 'usage')
  assert.deepEqual(usage.usage, { inputTokens: 50, outputTokens: 7, totalTokens: 57 })
  assert.deepEqual(out[out.length - 1].reason, { kind: 'stop' })

  const chatRequest = mock.state.requests.find((request) => request.url === '/v1/chat/completions')
  assert.match(chatRequest.headers['idempotency-key'], /^[A-Za-z0-9_-]{43}$/)
  assert.equal(chatRequest.headers.authorization, 'Bearer access-1')
  assert.equal(chatRequest.json.model, 'm-chat')
  assert.equal(chatRequest.json.max_tokens, 128)
  assert.equal(chatRequest.json.temperature, 0.5)
  assert.equal(chatRequest.json.messages[0].role, 'system')
  assert.equal(chatRequest.json.messages[0].content, 'be brief')
  assert.equal(chatRequest.json.messages[1].content, 'ping')
  assert.equal(chatRequest.json.tools[0].function.name, 'bash')
  assert.deepEqual(mock.state.signatureErrors, [])
})

test('adapter streams Anthropic messages models through /v1/messages', async (t) => {
  const { mock, cloud } = await setup(t)
  await cloud.syncCatalog({ force: true })
  const adapter = new CherryPlusAdapter({ cloud })
  const out = await collect(adapter.stream({
    provider: 'cherry-plus',
    model: 'm-anthropic',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi claude' }] }],
  }))
  assert.equal(out.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''), 'claude pong')
  const usage = out.find((chunk) => chunk.type === 'usage')
  assert.deepEqual(usage.usage, { inputTokens: 20, outputTokens: 4, totalTokens: 24 })
  assert.deepEqual(out[out.length - 1].reason, { kind: 'stop' })

  const request = mock.state.requests.find((entry) => entry.url === '/v1/messages')
  assert.equal(request.headers['anthropic-version'], '2023-06-01')
  assert.equal(request.json.model, 'm-anthropic')
  assert.equal(request.json.max_tokens, 4096)
  assert.equal(request.json.messages[0].content[0].text, 'hi claude')
  assert.deepEqual(mock.state.signatureErrors, [])
})

test('AUTH_REQUIRED triggers a token refresh and a signed replay with the same idempotency key', async (t) => {
  const { mock, cloud, stateDir } = await setup(t)
  await cloud.syncCatalog({ force: true })
  mock.state.chatBehavior = 'auth-required-once'
  const adapter = new CherryPlusAdapter({ cloud })
  const out = await collect(adapter.stream({
    provider: 'cherry-plus', model: 'm-chat',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ping' }] }],
  }))
  assert.equal(out.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''), 'pong for m-chat')
  assert.equal(mock.state.refreshCount, 1)
  const chatRequests = mock.state.requests.filter((request) => request.url === '/v1/chat/completions')
  assert.equal(chatRequests.length, 2)
  assert.equal(chatRequests[0].headers['idempotency-key'], chatRequests[1].headers['idempotency-key'])
  assert.equal(chatRequests[1].headers.authorization, 'Bearer access-2')
  const refreshRequest = mock.state.requests.find((request) => request.url === '/api/v1/product-sessions/refresh')
  assert.equal(refreshRequest.headers.authorization, undefined)
  assert.deepEqual(refreshRequest.json, { session_id: 'session-1', refresh_token: 'refresh-1' })

  const stored = JSON.parse(await fs.readFile(path.join(stateDir, 'credentials.json'), 'utf8'))
  assert.equal(stored.session.refreshToken, 'refresh-2')
  assert.equal(stored.session.accessToken, 'access-2')
  assert.deepEqual(mock.state.signatureErrors, [])
})

test('expired access tokens are refreshed before the request', async (t) => {
  let now = Date.now()
  const { mock, cloud } = await setup(t, { now: () => now })
  cloud.session.accessExpiresAt = now + 1000
  await cloud.syncCatalog({ force: true })
  assert.equal(mock.state.refreshCount, 1)
  assert.equal(cloud.session.accessToken, 'access-2')
  const accountRequest = mock.state.requests.find((request) => request.url === '/api/v1/account')
  assert.equal(accountRequest.headers.authorization, 'Bearer access-2')
})

test('quota refusal maps to QUOTA with retry-after and context overflow to CONTEXT_WINDOW_EXCEEDED', async (t) => {
  const { mock, cloud } = await setup(t)
  await cloud.syncCatalog({ force: true })
  const adapter = new CherryPlusAdapter({ cloud })
  const options = {
    provider: 'cherry-plus', model: 'm-chat',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ping' }] }],
  }
  mock.state.chatBehavior = 'quota'
  await assert.rejects(async () => collect(adapter.stream(options)), (error) => {
    assert.equal(error.code, 'QUOTA')
    assert.equal(error.failure.status, 429)
    assert.equal(error.failure.providerRetryAfterMs, 30000)
    return true
  })
  mock.state.chatBehavior = 'context'
  await assert.rejects(async () => collect(adapter.stream(options)), (error) => {
    assert.equal(error.code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(error.failure.status, 400)
    return true
  })
  mock.state.chatBehavior = 'ok'
})

test('SESSION_EXPIRED clears the session and rejects with ACCOUNT_SIGN_IN_REQUIRED', async (t) => {
  const { mock, cloud, stateDir } = await setup(t)
  await cloud.syncCatalog({ force: true })
  mock.state.chatBehavior = 'session-expired'
  const adapter = new CherryPlusAdapter({ cloud })
  await assert.rejects(async () => collect(adapter.stream({
    provider: 'cherry-plus', model: 'm-chat',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ping' }] }],
  })), (error) => error.code === 'ACCOUNT_SIGN_IN_REQUIRED')
  assert.equal(cloud.isSignedIn(), false)
  const stored = JSON.parse(await fs.readFile(path.join(stateDir, 'credentials.json'), 'utf8'))
  assert.equal(stored.session, null)
  assert.ok(stored.device?.privateKey)
})

test('streaming requests fail cleanly when signed out', async (t) => {
  const { cloud } = await setup(t)
  await cloud.logout()
  assert.equal(cloud.isSignedIn(), false)
  const adapter = new CherryPlusAdapter({ cloud })
  await assert.rejects(async () => collect(adapter.stream({
    provider: 'cherry-plus', model: 'm-chat',
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ping' }] }],
  })), (error) => error.code === 'ACCOUNT_SIGN_IN_REQUIRED')
  assert.deepEqual(await adapter.listModels('cherry-plus'), [])
})

test('logout revokes the product session remotely and clears local state', async (t) => {
  const { mock, cloud } = await setup(t)
  await cloud.logout()
  assert.equal(cloud.isSignedIn(), false)
  const deleteRequest = mock.state.requests.find((request) => request.method === 'DELETE')
  assert.equal(deleteRequest.url, '/api/v1/product-sessions/current')
  assert.equal(deleteRequest.headers.authorization, 'Bearer access-1')
  assert.deepEqual(mock.state.signatureErrors, [])
})
