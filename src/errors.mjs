/**
 * Provider failure facts that DSH's adapter boundary understands.
 * `normalizeLlmFailure` trusts an error carrying its own `code` and a
 * matching `failure` snapshot, so no runtime import is required here.
 */

export class LlmFailureError extends Error {
  constructor(message, code, details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined)
    this.name = 'LlmError'
    this.code = code
    const failure = { message, code }
    if (details.status !== undefined) failure.status = details.status
    if (details.providerRetryAfterMs !== undefined) failure.providerRetryAfterMs = details.providerRetryAfterMs
    if (details.requestId) failure.requestId = details.requestId
    this.failure = Object.freeze(failure)
  }
}

export function failureError(message, code, details) {
  return new LlmFailureError(message, code, details)
}

const CONTEXT_PATTERNS = [
  /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-]*(?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)/i,
  /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i,
  /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context/i,
  /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+this\s+model\b/i,
]

export function isContextOverflowText(text) {
  if (typeof text !== 'string' || !text) return false
  if (/(?:maximum|max).{0,30}tokens?/i.test(text) && /context/i.test(text)) return true
  return CONTEXT_PATTERNS.some((pattern) => pattern.test(text))
}

export function retryAfterMsFromHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return undefined
  const value = headers.get('retry-after')
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000)
  const date = Date.parse(value)
  if (Number.isFinite(date) && date > Date.now()) return date - Date.now()
  return undefined
}

function parseErrorBody(bodyText) {
  let bodyCode = null
  let bodyMessage = null
  let bodyType = null
  try {
    const parsed = JSON.parse(bodyText)
    const err = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed
    if (typeof err?.code === 'string') bodyCode = err.code
    else if (typeof err?.code === 'number') bodyCode = String(err.code)
    if (typeof err?.message === 'string') bodyMessage = err.message
    if (typeof err?.type === 'string') bodyType = err.type
    if (!bodyMessage && typeof parsed?.message === 'string') bodyMessage = parsed.message
  } catch { /* not JSON */ }
  return { bodyCode, bodyMessage, bodyType }
}

/** Map an HTTP error response from Cherry Cloud to a DSH LLM failure. */
export function classifyHttpFailure(status, headers, bodyText) {
  const headerCode = typeof headers?.get === 'function' ? headers.get('cherry-error-code') : null
  const { bodyCode, bodyMessage, bodyType } = parseErrorBody(bodyText)
  const serverCode = headerCode || bodyCode
  const detail = [serverCode, bodyType, bodyMessage, bodyText].filter(Boolean).join(' ').slice(0, 1200)
  const retryAfterMs = retryAfterMsFromHeaders(headers)
  let code
  let message

  if (status === 401) {
    const relogin = ['AUTH_REQUIRED', 'SESSION_EXPIRED', 'REAUTH_REQUIRED', 'ACCOUNT_DISABLED'].includes(serverCode ?? '')
    code = relogin ? 'ACCOUNT_SIGN_IN_REQUIRED' : 'AUTH'
    message = relogin
      ? 'Cherry Plus 登录已失效或尚未登录，请在「设置 → Cherry Plus」中重新登录'
      : `Cherry Plus 认证失败（HTTP 401）${bodyMessage ? `：${bodyMessage}` : ''}`
  } else if (status === 402) {
    code = 'ACCOUNT_QUOTA'
    message = `Cherry Plus 账号额度不足：${bodyMessage || serverCode || '需要订阅或额度已用尽'}`
  } else if (status === 403) {
    const quota = /QUOTA|ENTITLEMENT|SUBSCRIPTION|PLAN|CREDIT|ACTIVATION/i.test(detail)
    code = quota ? 'ACCOUNT_QUOTA' : 'AUTH'
    message = `Cherry Plus 拒绝了请求（HTTP 403${serverCode ? ` ${serverCode}` : ''}）${bodyMessage ? `：${bodyMessage}` : ''}`
  } else if (status === 429) {
    const quota = serverCode === 'QUOTA_EXHAUSTED' || /quota|额度|balance|credit/i.test(detail)
    code = quota ? 'QUOTA' : 'RATE_LIMIT'
    message = quota
      ? 'Cherry Plus 当前套餐额度已用尽，请查看「设置 → Cherry Plus」中的用量或稍后重试'
      : `Cherry Plus 请求过于频繁（HTTP 429）${bodyMessage ? `：${bodyMessage}` : ''}`
  } else if (status === 400 || status === 413 || status === 422) {
    code = isContextOverflowText(detail) ? 'CONTEXT_WINDOW_EXCEEDED' : 'INVALID_REQUEST'
    message = `Cherry Plus 拒绝了请求（HTTP ${status}）${bodyMessage ? `：${bodyMessage}` : ''}`
  } else if (status === 404) {
    code = /model/i.test(detail) ? 'UNKNOWN_MODEL' : 'INVALID_REQUEST'
    message = `Cherry Plus 找不到请求的资源（HTTP 404）${bodyMessage ? `：${bodyMessage}` : ''}`
  } else if (status === 408) {
    code = 'TIMEOUT'
    message = 'Cherry Plus 请求超时'
  } else if (status >= 500) {
    code = 'SERVER'
    message = `Cherry Plus 服务暂时不可用（HTTP ${status}）${bodyMessage ? `：${bodyMessage}` : ''}`
  } else {
    code = `HTTP_${status}`
    message = `Cherry Plus 请求失败（HTTP ${status}）${bodyMessage ? `：${bodyMessage}` : ''}`
  }
  return failureError(message, code, { status, providerRetryAfterMs: retryAfterMs })
}

/** Map an in-stream provider error object (OpenAI or Anthropic shape) to a failure. */
export function classifyStreamError(error) {
  const err = error && typeof error === 'object' ? error : { message: String(error ?? '未知错误') }
  const type = String(err.type ?? err.code ?? '')
  const rawMessage = String(err.message ?? 'Cherry Plus 流式响应返回错误')
  const detail = `${type} ${rawMessage}`
  let code = 'SERVER'
  if (/authentication|unauthorized/i.test(type)) code = 'AUTH'
  else if (/permission/i.test(type)) code = 'AUTH'
  else if (/rate_limit|too_many/i.test(type)) code = 'RATE_LIMIT'
  else if (/quota|insufficient_quota|billing/i.test(type) || /quota|balance|credit/i.test(rawMessage)) code = 'QUOTA'
  else if (isContextOverflowText(detail)) code = 'CONTEXT_WINDOW_EXCEEDED'
  else if (/invalid_request|bad_request/i.test(type)) code = 'INVALID_REQUEST'
  else if (/not_found/i.test(type)) code = 'UNKNOWN_MODEL'
  else if (/overloaded|api_error|server_error/i.test(type)) code = 'SERVER'
  return failureError(`Cherry Plus 流式响应错误：${rawMessage}`, code)
}

export function abortFailure() {
  return failureError('请求已取消', 'ABORTED')
}

export function transportFailure(error) {
  if (error?.name === 'AbortError') return abortFailure()
  if (error?.name === 'TimeoutError') return failureError('Cherry Plus 请求超时', 'TIMEOUT')
  const message = error instanceof Error ? error.message : String(error)
  return failureError(`无法连接 Cherry Plus：${message}`, 'TRANSPORT', { cause: error })
}
