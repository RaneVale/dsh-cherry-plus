/**
 * DSH LLM adapter backed by a Cherry Plus subscription and Cherry Cloud.
 */
import { LlmAdapter, attributionHeaders } from '@deepseek-ai/dsh-llm'
import { CherryCloudError } from './cloud.mjs'
import { classifyHttpFailure, classifyStreamError, failureError, abortFailure, transportFailure } from './errors.mjs'
import { buildAnthropicRequest, buildOpenAIChatRequest, parseAnthropicStream, parseOpenAIStream } from './translate.mjs'

export const PROVIDER_ID = 'cherry-plus'
export const PROVIDER_DISPLAY_NAME = 'Cherry Plus'

function isFailureError(error) {
  return error instanceof Error && typeof error.code === 'string' && error.failure && typeof error.failure === 'object'
}

/** Translate a cloud-client error into the failure facts DSH's runtime expects. */
export function mapCloudError(error) {
  if (isFailureError(error)) return error
  if (error instanceof CherryCloudError) {
    if (error.code === 'ACCOUNT_SIGN_IN_REQUIRED') {
      return failureError(error.message, 'ACCOUNT_SIGN_IN_REQUIRED', { status: 401 })
    }
    if (error.code === 'TRANSPORT') {
      return failureError(error.message, 'TRANSPORT', { cause: error.cause ?? error })
    }
    if (error.code === 'INVALID_RESPONSE') return failureError(error.message, 'INVALID_RESPONSE')
    if (error.code === 'HTTP') {
      const status = error.status ?? 500
      if (status === 401 || status === 403) return failureError(error.message, 'AUTH', { status })
      if (status === 429) return failureError(error.message, 'RATE_LIMIT', { status, providerRetryAfterMs: error.retryAfterMs })
      return failureError(error.message, status >= 500 ? 'SERVER' : 'INVALID_REQUEST', { status })
    }
    return failureError(error.message, 'UNKNOWN', { cause: error })
  }
  if (error instanceof Error && error.name === 'AbortError') return abortFailure()
  return transportFailure(error)
}

function modelModalities(model) {
  const modalities = ['text']
  if (Array.isArray(model.capabilities) && model.capabilities.includes('image-recognition')) modalities.push('image')
  return modalities
}

function describeModel(model) {
  const parts = []
  if (Array.isArray(model.capabilities)) {
    if (model.capabilities.includes('reasoning')) parts.push('推理')
    if (model.capabilities.includes('function-call')) parts.push('工具调用')
    if (model.capabilities.includes('image-recognition')) parts.push('图像输入')
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

export class CherryPlusAdapter extends LlmAdapter {
  constructor({ cloud, getAttachments, logger } = {}) {
    super()
    this.cloud = cloud
    this.getAttachments = getAttachments
    this.logger = logger
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_DISPLAY_NAME }
  }

  toModelInfo(model) {
    return {
      provider: PROVIDER_ID,
      id: model.id,
      name: model.display_name || model.id,
      description: describeModel(model),
      inputModalities: modelModalities(model),
    }
  }

  async listModels(provider) {
    if (!this.cloud.isSignedIn()) return []
    const cached = this.cloud.getCachedCatalog()
    if (cached) {
      void this.cloud.syncCatalog().catch((error) => {
        this.logger?.warn?.('Cherry Plus 模型目录后台刷新失败', error)
      })
      return cached.models.map((model) => this.toModelInfo(model))
    }
    try {
      const catalog = await this.cloud.syncCatalog()
      return (catalog?.models ?? []).map((model) => this.toModelInfo(model))
    } catch (error) {
      this.logger?.warn?.('Cherry Plus 模型目录加载失败', error)
      return []
    }
  }

  async resolveModel(provider, modelId, signal) {
    if (!this.cloud.isSignedIn()) return { provider: PROVIDER_ID, id: modelId, name: modelId }
    let model = this.cloud.getModel(modelId)
    if (!model) {
      try {
        await this.cloud.syncCatalog({ signal })
      } catch (error) {
        if (signal?.aborted) throw error
      }
      model = this.cloud.getModel(modelId)
    }
    if (!model) return { provider: PROVIDER_ID, id: modelId, name: modelId }
    const info = {
      provider: PROVIDER_ID,
      id: model.id,
      name: model.display_name || model.id,
      description: describeModel(model),
      inputModalities: modelModalities(model),
    }
    if (model.context_window > 0) info.context = { contextWindow: model.context_window }
    if (model.max_output_tokens > 0) info.defaultMaxTokens = model.max_output_tokens
    return info
  }

  async prepareImages(options, model, signal) {
    const unique = new Map()
    for (const message of options.messages ?? []) {
      for (const block of message.content ?? []) {
        if (block.type === 'image' && !block.offloaded && block.attachment?.attachmentId) {
          unique.set(block.attachment.attachmentId, block.attachment)
        }
      }
    }
    const images = new Map()
    if (unique.size === 0) return images
    if (!Array.isArray(model.capabilities) || !model.capabilities.includes('image-recognition')) {
      throw failureError(`Cherry Plus 模型「${model.display_name}」不支持图片输入`, 'UNSUPPORTED_CONTENT')
    }
    const attachments = this.getAttachments?.()
    if (!attachments || typeof attachments.readImageRequest !== 'function') {
      throw failureError('当前环境未提供图片附件服务，无法向 Cherry Plus 发送图片', 'UNSUPPORTED_CONTENT')
    }
    const abortSignal = signal ?? new AbortController().signal
    for (const [id, ref] of unique) {
      let version
      try {
        const target = this.imageRequestTarget(PROVIDER_ID, options.model, ref)
        version = await attachments.readImageRequest(ref, target, abortSignal)
      } catch (error) {
        if (abortSignal.aborted) throw abortFailure()
        throw failureError(`无法读取图片附件：${error instanceof Error ? error.message : String(error)}`, 'UNSUPPORTED_CONTENT', { cause: error })
      }
      images.set(id, { data: version.data, mediaType: version.mediaType })
    }
    return images
  }

  async *stream(options) {
    if (options.signal?.aborted) throw abortFailure()
    if (!this.cloud.isSignedIn()) {
      throw failureError('尚未登录 Cherry Plus，请在「设置 → Cherry Plus」中登录', 'ACCOUNT_SIGN_IN_REQUIRED', { status: 401 })
    }
    let model = this.cloud.getModel(options.model)
    if (!model) {
      try {
        await this.cloud.syncCatalog()
      } catch (error) {
        if (options.signal?.aborted) throw abortFailure()
        throw mapCloudError(error)
      }
      model = this.cloud.getModel(options.model)
    }
    if (!model) {
      throw failureError(`Cherry Plus 模型目录中没有模型「${options.model}」，请刷新模型目录或重新选择模型`, 'UNKNOWN_MODEL')
    }
    if (options.reasoningEffort) {
      throw failureError('Cherry Plus 适配器尚未公开推理强度选项，请勿指定 reasoningEffort', 'UNSUPPORTED_REASONING_EFFORT')
    }
    const anthropic = model.endpoint_type === 'anthropic-messages'
    const openai = model.endpoint_type === 'openai-chat-completions'
    if (!anthropic && !openai) {
      throw failureError(`Cherry Plus 模型「${model.display_name}」使用当前插件不支持的接口类型（${model.endpoint_type}）`, 'MODEL_UNSUPPORTED')
    }

    const images = await this.prepareImages(options, model, options.signal)
    const context = { model, images }
    const body = anthropic ? buildAnthropicRequest(options, context) : buildOpenAIChatRequest(options, context)
    const headers = {
      ...attributionHeaders(),
      'content-type': 'application/json',
      accept: 'text/event-stream',
    }
    if (anthropic) headers['anthropic-version'] = '2023-06-01'
    const path = anthropic ? '/v1/messages' : '/v1/chat/completions'

    let response
    try {
      response = await this.cloud.chatFetch(path, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (error) {
      if (options.signal?.aborted) throw abortFailure()
      throw mapCloudError(error)
    }

    if (!response.ok) {
      let text = ''
      try { text = await response.text() } catch { /* body unreadable */ }
      throw classifyHttpFailure(response.status, response.headers, text)
    }

    try {
      if (anthropic) yield* parseAnthropicStream(response)
      else yield* parseOpenAIStream(response)
    } catch (error) {
      if (isFailureError(error)) {
        if (error.code === 'STREAM_CLOSED') throw error
        throw error
      }
      if (error && typeof error === 'object' && error.failure) throw error
      if (options.signal?.aborted) throw abortFailure()
      throw transportFailure(error)
    }
  }
}

export { classifyStreamError }
