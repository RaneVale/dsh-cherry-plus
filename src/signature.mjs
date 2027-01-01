/**
 * Cherry Cloud device identity: Ed25519 key pair, machine code and request
 * signatures (cherry-device-signature-v2), implemented with node:crypto only.
 */
import { createHash, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, promises as fs, readFileSync } from 'node:fs'
import path from 'node:path'

const MACHINE_CODE_KEY = 'cherry-studio:cloud-machine-code:v1'
const HEX32 = /^[0-9a-f]{32}$/

/** Generate the device key pair Cherry Cloud binds a session to. */
export function createDeviceKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicDer = publicKey.export({ format: 'der', type: 'spki' })
  const privateDer = privateKey.export({ format: 'der', type: 'pkcs8' })
  return {
    publicKey: Buffer.from(publicDer).subarray(-32).toString('base64url'),
    privateKey: Buffer.from(privateDer).toString('base64'),
  }
}

export function createIdempotencyKey() {
  return Buffer.from(randomBytes(32)).toString('base64url')
}

/**
 * Derive the privacy-preserving machine code from a raw system UUID.
 * @param {string} platform - process.platform value (`win32`, `darwin`, `linux`).
 * @param {string} rawUuid - OS machine UUID, formatted or plain hex.
 */
export function deriveMachineCode(platform, rawUuid) {
  const machineId = String(rawUuid ?? '').trim().toLowerCase().replaceAll('-', '')
  if (!HEX32.test(machineId) || /^(?:0+|f+)$/.test(machineId)) {
    throw new Error('Cherry Plus 登录需要有效的系统机器码（无法读取系统 UUID）')
  }
  return createHmac('sha256', MACHINE_CODE_KEY)
    .update(platform)
    .update('\0')
    .update(machineId)
    .digest('base64url')
}

/**
 * Build the signed headers of one Cherry Cloud request.
 * `requestTarget` is the pathname plus query string, exactly as sent.
 */
export function createDeviceSignature(input) {
  const timestamp = Math.floor((input.now ?? new Date()).getTime() / 1000).toString()
  const requestId = input.requestId ?? randomUUID()
  const body = input.body ?? Buffer.alloc(0)
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const canonical = [
    'cherry-device-signature-v2',
    String(input.method).toUpperCase(),
    input.requestTarget,
    timestamp,
    requestId,
    bodyHash,
    input.idempotencyKey ?? '',
    input.machineCode,
  ].join('\n')
  const privateKey = createPrivateKey({
    key: Buffer.from(input.privateKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  return {
    'Cherry-Request-ID': requestId,
    'Cherry-Timestamp': timestamp,
    'Cherry-Body-SHA256': bodyHash,
    'Cherry-Signature-Version': '2',
    'Cherry-Machine-Code': input.machineCode,
    'Cherry-Signature': sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64url'),
  }
}

function run(command, args, timeout = 8000) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error)
      else resolve(String(stdout))
    })
  })
}

function isContainer() {
  if (process.env.container) return true
  try {
    if (existsSync('/.dockerenv') || existsSync('/run/.containerenv')) return true
    const cgroup = readFileSync('/proc/1/cgroup', 'utf8')
    if (/docker|containerd|kubepods|podman|lxc|libpod/i.test(cgroup)) return true
  } catch { /* not Linux, or /proc is unavailable */ }
  return false
}

async function systemUuid(platform = process.platform) {
  if (platform === 'win32') {
    try {
      const out = await run('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_ComputerSystemProduct).UUID',
      ])
      if (out.trim()) return out
    } catch { /* fall through to wmic */ }
    return run('wmic', ['csproduct', 'get', 'uuid'])
  }
  if (platform === 'darwin') {
    const out = await run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
    const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)
    if (!match) throw new Error('IOPlatformUUID not found')
    return match[1]
  }
  const candidates = ['/sys/class/dmi/id/product_uuid']
  // A container often shares the host's DMI UUID (or cannot read it) and its
  // /etc/machine-id may be baked into the image. Prefer a per-install id there.
  if (!isContainer()) candidates.push('/etc/machine-id', '/var/lib/dbus/machine-id')
  for (const file of candidates) {
    try {
      const text = await fs.readFile(file, 'utf8')
      if (text.trim()) return text
    } catch { /* try next */ }
  }
  throw new Error('system machine id not found')
}

let cachedMachineCode

/** Read the OS machine UUID and derive this process's Cherry Cloud machine code. */
export async function getMachineCode() {
  if (cachedMachineCode) return cachedMachineCode
  const raw = await systemUuid()
  cachedMachineCode = deriveMachineCode(process.platform, raw)
  return cachedMachineCode
}

/**
 * Derive the machine code from the OS UUID, falling back to a random UUID
 * persisted under the plugin state directory. Containers, NAS images and
 * minimal Linux systems often expose no readable system UUID at all; the
 * persisted id keeps the device identity stable across restarts and upgrades.
 */
export async function resolveMachineCode({ stateDir, platform = process.platform, readSystemUuid } = {}) {
  try {
    const raw = await (readSystemUuid ? readSystemUuid(platform) : systemUuid(platform))
    return deriveMachineCode(platform, raw)
  } catch (systemError) {
    if (!stateDir) throw systemError
    const file = path.join(stateDir, 'machine-id')
    let raw = ''
    try { raw = (await fs.readFile(file, 'utf8')).trim() } catch { /* create below */ }
    if (!HEX32.test(raw) || /^(?:0+|f+)$/.test(raw)) {
      raw = randomBytes(16).toString('hex')
      try {
        await fs.mkdir(stateDir, { recursive: true })
        const temp = `${file}.${process.pid}.${Date.now()}.tmp`
        await fs.writeFile(temp, `${raw}\n`, { encoding: 'utf8', mode: 0o600 })
        try {
          await fs.rename(temp, file)
        } catch {
          await fs.rm(file, { force: true })
          await fs.rename(temp, file)
        }
        try { await fs.chmod(file, 0o600) } catch { /* best effort on non-POSIX */ }
      } catch (writeError) {
        throw new Error(`无法读取系统机器码，且无法在状态目录保存本地机器标识（${stateDir}）：${writeError.message}`, { cause: writeError })
      }
    }
    return deriveMachineCode(platform, raw)
  }
}

/** Test seam: forget the cached machine code. */
export function resetMachineCodeCache() {
  cachedMachineCode = undefined
}
