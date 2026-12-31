/**
 * DSH plugin entry: registers the cherry-plus LLM adapter and the local
 * settings API used by the browser half (client/client.js).
 */
import { createRequire } from 'node:module'
import { CherryCloudClient } from './cloud.mjs'
import { LoginController, DEFAULT_CLIENT_VERSION } from './auth.mjs'
import { CherryPlusAdapter, PROVIDER_ID } from './adapter.mjs'
import { registerRoutes } from './routes.mjs'
import { resolveStateDir } from './store.mjs'

const require = createRequire(import.meta.url)
const { version: VERSION } = require('../package.json')

export const name = 'cherry-plus'
export const inject = ['llm']

function makeLogger(ctx) {
  try {
    if (typeof ctx.logger === 'function') {
      const logger = ctx.logger('cherry-plus')
      if (logger) return logger
    }
  } catch { /* fall through */ }
  return console
}

export function apply(ctx, config = {}) {
  const logger = makeLogger(ctx)
  const stateDir = resolveStateDir(config ?? {})
  const cloud = new CherryCloudClient({ stateDir, logger })
  const login = new LoginController(cloud, {
    clientVersion: config?.clientVersion || DEFAULT_CLIENT_VERSION,
    logger,
  })

  const notifyModels = () => {
    try { ctx.emit('llm/models-updated', PROVIDER_ID) } catch (error) {
      logger?.warn?.('Cherry Plus：通知模型目录更新失败', error)
    }
  }

  cloud.on('changed', (reason) => {
    notifyModels()
    if (reason === 'sign-in') {
      cloud.syncCatalog().catch((error) => {
        logger?.warn?.('Cherry Plus：登录后同步模型目录失败', error)
      })
    }
  })

  const adapter = new CherryPlusAdapter({
    cloud,
    getAttachments: () => {
      try { return ctx.get('attachments') } catch { return undefined }
    },
    logger,
  })

  ctx.effect(() => ctx.llm.registerAdapter([PROVIDER_ID], adapter), 'cherry-plus.adapter')
  ctx.effect(() => () => {
    login.dispose()
    cloud.removeAllListeners()
  }, 'cherry-plus.cleanup')

  cloud.init()
    .then(() => {
      if (cloud.isSignedIn()) {
        return cloud.syncCatalog()
          .then(() => notifyModels())
          .catch((error) => {
            logger?.warn?.('Cherry Plus：启动时同步模型目录失败（将使用缓存或稍后重试）', error)
            notifyModels()
          })
      }
      notifyModels()
      return undefined
    })
    .catch((error) => logger?.warn?.('Cherry Plus：初始化失败', error))

  ctx.inject(['webServer'], (wctx) => {
    const disposers = registerRoutes({
      webServer: wctx.webServer,
      cloud,
      login,
      onCatalogChanged: notifyModels,
      version: VERSION,
    })
    wctx.effect(() => () => {
      for (const dispose of disposers) {
        try { dispose() } catch { /* already removed */ }
      }
    }, 'cherry-plus.routes')
  })
}
