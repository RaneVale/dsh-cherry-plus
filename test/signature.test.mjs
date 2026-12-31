import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { createDeviceKeyPair, createDeviceSignature, deriveMachineCode } from '../src/signature.mjs'

test('deriveMachineCode is stable, platform-scoped and normalized', () => {
  const a = deriveMachineCode('win32', '12345678-1234-1234-1234-123456789ABC')
  const b = deriveMachineCode('win32', '12345678123412341234123456789abc')
  assert.equal(a, b)
  assert.match(a, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(a, deriveMachineCode('linux', '12345678123412341234123456789abc'))
  assert.throws(() => deriveMachineCode('win32', '00000000-0000-0000-0000-000000000000'))
  assert.throws(() => deriveMachineCode('win32', 'not-a-uuid'))
})

test('createDeviceSignature signs the documented canonical string', () => {
  const { publicKey, privateKey } = createDeviceKeyPair()
  assert.match(publicKey, /^[A-Za-z0-9_-]{43}$/)
  const body = Buffer.from('{"a":1}')
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const headers = createDeviceSignature({
    privateKey,
    machineCode: 'machine-code',
    method: 'post',
    requestTarget: '/v1/chat/completions?x=1',
    body,
    idempotencyKey: 'idem-1',
    now: new Date(1700000000000),
    requestId: 'req-1',
  })
  assert.equal(headers['Cherry-Request-ID'], 'req-1')
  assert.equal(headers['Cherry-Timestamp'], '1700000000')
  assert.equal(headers['Cherry-Body-SHA256'], bodyHash)
  assert.equal(headers['Cherry-Signature-Version'], '2')
  assert.equal(headers['Cherry-Machine-Code'], 'machine-code')

  const canonical = [
    'cherry-device-signature-v2',
    'POST',
    '/v1/chat/completions?x=1',
    '1700000000',
    'req-1',
    bodyHash,
    'idem-1',
    'machine-code',
  ].join('\n')
  const spki = Buffer.concat([
    Buffer.from('302a300506032b6570032100', 'hex'),
    Buffer.from(publicKey, 'base64url'),
  ])
  const key = createPublicKey({ key: spki, format: 'der', type: 'spki' })
  const ok = verify(null, Buffer.from(canonical, 'utf8'), key, Buffer.from(headers['Cherry-Signature'], 'base64url'))
  assert.equal(ok, true)
})
