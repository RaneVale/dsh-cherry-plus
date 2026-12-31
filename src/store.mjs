/**
 * Local credential storage for the Cherry Plus plugin.
 * The file holds the device private key and Cherry Cloud session tokens;
 * it is written with owner-only permissions under the DSH home directory.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function resolveStateDir(config = {}) {
  if (config.stateDir) return config.stateDir
  if (process.env.DSH_CHERRY_PLUS_STATE_DIR) return process.env.DSH_CHERRY_PLUS_STATE_DIR
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'cherry-plus')
}

function normalizeDevice(value) {
  if (!value || typeof value !== 'object') return null
  const { publicKey, privateKey, machineCode } = value
  if (typeof publicKey !== 'string' || !publicKey) return null
  if (typeof privateKey !== 'string' || !privateKey) return null
  if (typeof machineCode !== 'string' || !machineCode) return null
  return { publicKey, privateKey, machineCode }
}

function normalizeSession(value) {
  if (!value || typeof value !== 'object') return null
  const {
    apiOrigin, accessToken, accessExpiresAt, refreshToken,
    sessionId, sessionExpiresAt, deviceId, accountId, displayName,
  } = value
  if (typeof apiOrigin !== 'string' || typeof refreshToken !== 'string' || !refreshToken) return null
  if (typeof sessionId !== 'string' || !sessionId) return null
  if (!Number.isFinite(sessionExpiresAt)) return null
  return {
    apiOrigin,
    accessToken: typeof accessToken === 'string' ? accessToken : '',
    accessExpiresAt: Number.isFinite(accessExpiresAt) ? accessExpiresAt : 0,
    refreshToken,
    sessionId,
    sessionExpiresAt,
    deviceId: typeof deviceId === 'string' ? deviceId : '',
    accountId: typeof accountId === 'string' ? accountId : '',
    displayName: typeof displayName === 'string' && displayName ? displayName : null,
  }
}

export class CredentialStore {
  constructor(stateDir) {
    this.stateDir = stateDir
    this.file = path.join(stateDir, 'credentials.json')
  }

  async load() {
    let raw
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { device: null, session: null }
      throw error
    }
    try {
      const parsed = JSON.parse(raw)
      return { device: normalizeDevice(parsed?.device), session: normalizeSession(parsed?.session) }
    } catch {
      return { device: null, session: null }
    }
  }

  async save(value) {
    await fs.mkdir(this.stateDir, { recursive: true })
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    const payload = JSON.stringify({
      version: 1,
      device: normalizeDevice(value?.device),
      session: normalizeSession(value?.session),
    }, null, 2)
    await fs.writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 })
    try {
      await fs.rename(temp, this.file)
    } catch {
      // Windows occasionally refuses to replace an existing file atomically.
      await fs.rm(this.file, { force: true })
      await fs.rename(temp, this.file)
    }
    try { await fs.chmod(this.file, 0o600) } catch { /* best effort on non-POSIX */ }
  }
}
