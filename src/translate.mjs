/**
 * Wire translation between DSH's provider-neutral request/stream vocabulary
 * and Cherry Cloud's OpenAI Chat Completions and Anthropic Messages APIs.
 */
import { iterateSSE } from './sse.mjs'
import { classifyStreamError, failureError } from './errors.mjs'

const UNSUPPORTED_REASONING = () => failureError(
  'Cherry Plus 适配器当前未声明推理强度选项，请勿指定 reasoningEffort',
  'UNSUPPORTED_REASONING_EFFORT',
)

function blocksToText(blocks) {
  let text = ''
  for (const block of blocks ?? []) {
    if (block.type === 'text') text += block.text ?? ''
    else if (block.type === 'image') text += imagePlaceholder(block)
    else if (block.type === 'file') text += `[文件：${block.attachment?.name ?? '未命名'}（${block.attachment?.bytes ?? 0} 字节）]`
  }
  return text
}

function imagePlaceholder(block) {
  if (block.offloaded) return '[图片已省略]'
  const name = block.attachment?.name ?? block.attachment?.attachmentId ?? '未知'
  return `[图片：${name}]`
}

function dataUrl(image) {
  return `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`
}

function toolSchemas(options) {
  const tools = Array.isArray(options.tools) && options.tools.length > 0
    ? options.tools
    : (Array.isArray(options.toolHistory?.tools) ? options.toolHistory.tools : [])
  return tools.filter((tool) => tool && typeof tool.name === 'string' && tool.name)
}

function openAIUserContent(blocks, images) {
  const parts = []
  let hasImage = false
  for (const block of blocks ?? []) {
    if (block.type === 'text') {
      if (block.text) parts.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      if (block.offloaded) { parts.push({ type: 'text', text: '[图片已省略]' }); continue }
      const image = images?.get(block.attachment?.attachmentId)
      if (image) {
        parts.push({ type: 'image_url', image_url: { url: dataUrl(image) } })
        hasImage = true
      } else {
        parts.push({ type: 'text', text: imagePlaceholder(block) })
      }
    } else if (block.type === 'file') {
      parts.push({ type: 'text', text: `[文件：${block.attachment?.name ?? '未命名'}（${block.attachment?.bytes ?? 0} 字节）]` })
    }
  }
  if (parts.length === 0) return ''
  if (!hasImage) return parts.map((part) => part.text).join('\n')
  return parts
}

/** Build an OpenAI Chat Completions request body for one DSH generate call. */
export function buildOpenAIChatRequest(options, context = {}) {
  if (options.reasoningEffort) throw UNSUPPORTED_REASONING()
  const messages = []
  const systemParts = []
  if (typeof options.system === 'string' && options.system.trim()) systemParts.push(options.system)

  for (const message of options.messages ?? []) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = blocksToText(message.content)
      if (text.trim()) systemParts.push(text)
      continue
    }
    if (message.role === 'user') {
      const content = openAIUserContent(message.content, context.images)
      if (content !== '' && !(Array.isArray(content) && content.length === 0)) messages.push({ role: 'user', content })
      continue
    }
    if (message.role === 'assistant') {
      let text = ''
      const toolCalls = []
      for (const block of message.content ?? []) {
        if (block.type === 'text') text += block.text ?? ''
        else if (block.type === 'tool-call') {
          toolCalls.push({
            id: String(block.id),
            type: 'function',
            function: { name: block.name, arguments: block.arguments ?? '' },
          })
        }
      }
      if (!text && toolCalls.length === 0) continue
      const entry = { role: 'assistant', content: text || null }
      if (toolCalls.length > 0) entry.tool_calls = toolCalls
      messages.push(entry)
      continue
    }
    if (message.role === 'tool') {
      messages.push({
        role: 'tool',
        tool_call_id: String(message.toolCallId ?? message.source?.callId ?? ''),
        content: blocksToText(message.content) || '(无输出)',
      })
    }
  }

  const body = {
    model: options.model,
    messages: systemParts.length > 0 ? [{ role: 'system', content: systemParts.join('\n\n') }, ...messages] : messages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (typeof options.temperature === 'number') body.temperature = options.temperature
  if (Number.isFinite(options.maxTokens) && options.maxTokens > 0) body.max_tokens = Math.floor(options.maxTokens)
  if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
  const tools = toolSchemas(options)
  if (tools.length > 0) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? { type: 'object', properties: {} } },
    }))
  }
  return body
}

function anthropicToolInput(argumentsText) {
  try {
    const parsed = JSON.parse(argumentsText || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Build an Anthropic Messages request body for one DSH generate call. */
export function buildAnthropicRequest(options, context = {}) {
  if (options.reasoningEffort) throw UNSUPPORTED_REASONING()
  const systemParts = []
  if (typeof options.system === 'string' && options.system.trim()) systemParts.push(options.system)
  const raw = []

  for (const message of options.messages ?? []) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = blocksToText(message.content)
      if (text.trim()) systemParts.push(text)
      continue
    }
    if (message.role === 'user') {
      const content = []
      for (const block of message.content ?? []) {
        if (block.type === 'text') {
          if (block.text) content.push({ type: 'text', text: block.text })
        } else if (block.type === 'image') {
          if (block.offloaded) { content.push({ type: 'text', text: '[图片已省略]' }); continue }
          const image = context.images?.get(block.attachment?.attachmentId)
          if (image) {
            content.push({
              type: 'image',
              source: { type: 'base64', media_type: image.mediaType, data: Buffer.from(image.data).toString('base64') },
            })
          } else {
            content.push({ type: 'text', text: imagePlaceholder(block) })
          }
        } else if (block.type === 'file') {
          content.push({ type: 'text', text: `[文件：${block.attachment?.name ?? '未命名'}（${block.attachment?.bytes ?? 0} 字节）]` })
        }
      }
      if (content.length > 0) raw.push({ role: 'user', content })
      continue
    }
    if (message.role === 'assistant') {
      const content = []
      for (const block of message.content ?? []) {
        if (block.type === 'text') {
          if (block.text) content.push({ type: 'text', text: block.text })
        } else if (block.type === 'tool-call') {
          content.push({
            type: 'tool_use',
            id: String(block.id),
            name: block.name,
            input: anthropicToolInput(block.arguments),
          })
        }
      }
      if (content.length > 0) raw.push({ role: 'assistant', content })
      continue
    }
    if (message.role === 'tool') {
      const text = blocksToText(message.content)
      raw.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: String(message.toolCallId ?? message.source?.callId ?? ''),
          content: text || '(无输出)',
          ...(message.isError ? { is_error: true } : {}),
        }],
      })
    }
  }

  const messages = []
  for (const message of raw) {
    const last = messages[messages.length - 1]
    if (last && last.role === message.role) last.content.push(...message.content)
    else messages.push({ role: message.role, content: [...message.content] })
  }

  const fallbackMax = Math.min(context.model?.max_output_tokens || 8192, 8192) || 8192
  const maxTokens = Number.isFinite(options.maxTokens) && options.maxTokens > 0 ? Math.floor(options.maxTokens) : fallbackMax
  const body = { model: options.model, max_tokens: maxTokens, stream: true, messages }
  if (systemParts.length > 0) body.system = systemParts.join('\n\n')
  if (typeof options.temperature === 'number') body.temperature = options.temperature
  if (Array.isArray(options.stop) && options.stop.length > 0) body.stop_sequences = options.stop
  const tools = toolSchemas(options)
  if (tools.length > 0) {
    body.tools = tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      input_schema: tool.parameters ?? { type: 'object', properties: {} },
    }))
  }
  return body
}

function mapOpenAIUsage(raw) {
  const prompt = Number(raw.prompt_tokens) || 0
  const completion = Number(raw.completion_tokens) || 0
  const cached = Number(raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens) || 0
  const reasoning = Number(raw.completion_tokens_details?.reasoning_tokens) || 0
  const total = Number(raw.total_tokens) || (prompt + completion)
  const usage = { inputTokens: Math.max(0, prompt - cached), outputTokens: completion }
  if (total > 0) usage.totalTokens = total
  if (cached > 0) usage.cacheReadTokens = cached
  if (reasoning > 0) usage.reasoningTokens = reasoning
  return usage
}

function closeTextAndReasoning(st) {
  const chunks = []
  if (st.reasoning) {
    chunks.push({ type: 'block-end', index: st.reasoning.index, block: { type: 'reasoning', text: st.reasoning.text } })
    st.reasoning = null
  }
  if (st.text) {
    chunks.push({ type: 'block-end', index: st.text.index, block: { type: 'text', text: st.text.text } })
    st.text = null
  }
  return chunks
}

function contentText(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

function applyOpenAIDelta(st, delta) {
  const chunks = []
  const reasoningText = contentText(delta.reasoning_content ?? delta.reasoning)
  const text = contentText(delta.content)

  if (reasoningText) {
    if (st.text) {
      chunks.push({ type: 'block-end', index: st.text.index, block: { type: 'text', text: st.text.text } })
      st.text = null
    }
    if (!st.reasoning) {
      const index = st.nextIndex++
      st.reasoning = { index, text: '' }
      chunks.push({ type: 'block-start', index, blockType: 'reasoning' })
    }
    st.reasoning.text += reasoningText
    chunks.push({ type: 'reasoning-delta', index: st.reasoning.index, text: reasoningText })
  }

  if (text) {
    if (st.reasoning) {
      chunks.push({ type: 'block-end', index: st.reasoning.index, block: { type: 'reasoning', text: st.reasoning.text } })
      st.reasoning = null
    }
    if (!st.text) {
      const index = st.nextIndex++
      st.text = { index, text: '' }
      chunks.push({ type: 'block-start', index, blockType: 'text' })
    }
    st.text.text += text
    chunks.push({ type: 'text-delta', index: st.text.index, text })
  }

  if (Array.isArray(delta.tool_calls)) {
    for (const [position, call] of delta.tool_calls.entries()) {
      const key = Number.isInteger(call?.index) ? call.index : position
      let block = st.tools.get(key)
      if (!block) {
        chunks.push(...closeTextAndReasoning(st))
        block = { index: st.nextIndex++, id: '', name: '', args: '', emittedName: false }
        st.tools.set(key, block)
        chunks.push({ type: 'block-start', index: block.index, blockType: 'tool-call' })
      }
      if (typeof call?.id === 'string' && call.id && !block.id) block.id = call.id
      if (typeof call?.function?.name === 'string' && call.function.name && !block.name) block.name = call.function.name
      const argumentDelta = typeof call?.function?.arguments === 'string' ? call.function.arguments : ''
      if (!block.id) block.id = `call_${block.index}`
      if (!block.emittedName || argumentDelta) {
        const chunk = { type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta: argumentDelta }
        if (!block.emittedName) { chunk.name = block.name; block.emittedName = true }
        block.args += argumentDelta
        chunks.push(chunk)
      }
    }
  }
  return chunks
}

/** Translate an OpenAI Chat Completions SSE response into DSH stream chunks. */
export async function* parseOpenAIStream(response) {
  if (!response.body) throw failureError('Cherry Plus 返回了空的响应体', 'EMPTY_RESPONSE')
  const st = { nextIndex: 0, text: null, reasoning: null, tools: new Map(), finishReason: null, usage: null, sawDone: false, responseId: null }
  for await (const event of iterateSSE(response.body)) {
    const data = event.data
    if (!data) continue
    if (data.trim() === '[DONE]') { st.sawDone = true; break }
    let payload
    try { payload = JSON.parse(data) } catch { continue }
    if (payload?.error) throw classifyStreamError(payload.error)
    if (typeof payload?.id === 'string' && payload.id) st.responseId = payload.id
    if (payload?.usage && typeof payload.usage === 'object') {
      st.usage = st.usage ? { ...st.usage, ...payload.usage } : payload.usage
    }
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : undefined
    if (!choice) continue
    if (choice.delta && typeof choice.delta === 'object') {
      for (const chunk of applyOpenAIDelta(st, choice.delta)) yield chunk
    }
    if (choice.finish_reason) st.finishReason = choice.finish_reason
  }

  if (!st.sawDone && st.finishReason === null) {
    throw failureError('Cherry Plus 流式响应意外中断（未收到结束标记）', 'STREAM_CLOSED')
  }
  for (const chunk of closeTextAndReasoning(st)) yield chunk
  const tools = [...st.tools.values()].sort((a, b) => a.index - b.index)
  for (const tool of tools) {
    yield { type: 'block-end', index: tool.index, block: { type: 'tool-call', id: tool.id, name: tool.name, arguments: tool.args } }
  }
  if (st.usage) yield { type: 'usage', usage: mapOpenAIUsage(st.usage) }

  const hasToolCalls = tools.length > 0
  let reason
  if (st.finishReason === 'length') reason = { kind: 'max-tokens' }
  else if (st.finishReason === 'content_filter') {
    reason = { kind: 'error', failure: { message: '模型因内容安全策略中止了回复', code: 'CONTENT_REFUSED' } }
  } else if (hasToolCalls) reason = { kind: 'tool-calls' }
  else reason = { kind: 'stop' }
  yield { type: 'finish', reason, ...(st.responseId ? { requestId: st.responseId } : {}) }
}

function applyAnthropicUsage(st, usage) {
  if (!usage || typeof usage !== 'object') return
  let touched = false
  if (Number.isFinite(usage.input_tokens)) { st.inputTokens = usage.input_tokens; touched = true }
  if (Number.isFinite(usage.output_tokens)) { st.outputTokens = usage.output_tokens; touched = true }
  if (Number.isFinite(usage.cache_read_input_tokens)) { st.cacheReadTokens = usage.cache_read_input_tokens; touched = true }
  if (Number.isFinite(usage.cache_creation_input_tokens)) { st.cacheWriteTokens = usage.cache_creation_input_tokens; touched = true }
  if (touched) st.sawUsage = true
}

function mapAnthropicUsage(st) {
  const usage = { inputTokens: Math.max(0, st.inputTokens), outputTokens: Math.max(0, st.outputTokens) }
  if (st.cacheReadTokens > 0) usage.cacheReadTokens = st.cacheReadTokens
  if (st.cacheWriteTokens > 0) usage.cacheWriteTokens = st.cacheWriteTokens
  const total = usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  if (total > 0) usage.totalTokens = total
  return usage
}

function anthropicBlockEnd(block) {
  if (block.kind === 'text') return { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } }
  if (block.kind === 'reasoning') return { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } }
  return {
    type: 'block-end',
    index: block.index,
    block: { type: 'tool-call', id: block.id, name: block.name, arguments: block.args || '{}' },
  }
}

/** Translate an Anthropic Messages SSE response into DSH stream chunks. */
export async function* parseAnthropicStream(response) {
  if (!response.body) throw failureError('Cherry Plus 返回了空的响应体', 'EMPTY_RESPONSE')
  const st = {
    blocks: new Map(), nextIndex: 0, stopReason: null, finished: false, sawUsage: false,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, toolCount: 0, messageId: null,
  }
  for await (const event of iterateSSE(response.body)) {
    let payload = null
    if (event.data && event.data.trim() !== '[DONE]') {
      try { payload = JSON.parse(event.data) } catch { payload = null }
    }
    const type = event.event || payload?.type
    if (!type) continue

    if (type === 'message_start') {
      const message = payload?.message ?? {}
      if (typeof message.id === 'string' && message.id) st.messageId = message.id
      applyAnthropicUsage(st, message.usage)
    } else if (type === 'content_block_start') {
      const index = Number.isInteger(payload?.index) ? payload.index : st.nextIndex++
      st.nextIndex = Math.max(st.nextIndex, index + 1)
      const block = payload?.content_block ?? {}
      if (block.type === 'text') {
        st.blocks.set(index, { kind: 'text', index, text: '' })
        yield { type: 'block-start', index, blockType: 'text' }
      } else if (block.type === 'thinking') {
        st.blocks.set(index, { kind: 'reasoning', index, text: '' })
        yield { type: 'block-start', index, blockType: 'reasoning' }
      } else if (block.type === 'tool_use') {
        st.toolCount += 1
        st.blocks.set(index, {
          kind: 'tool', index, id: String(block.id ?? `tool_${index}`), name: String(block.name ?? ''), args: '', emittedName: false,
        })
        yield { type: 'block-start', index, blockType: 'tool-call' }
      }
    } else if (type === 'content_block_delta') {
      const index = Number(payload?.index)
      const block = st.blocks.get(index)
      const delta = payload?.delta ?? {}
      if (!block) continue
      if (delta.type === 'text_delta' && block.kind === 'text') {
        const text = String(delta.text ?? '')
        if (text) { block.text += text; yield { type: 'text-delta', index, text } }
      } else if (delta.type === 'thinking_delta' && block.kind === 'reasoning') {
        const text = String(delta.thinking ?? delta.text ?? '')
        if (text) { block.text += text; yield { type: 'reasoning-delta', index, text } }
      } else if (delta.type === 'input_json_delta' && block.kind === 'tool') {
        const partial = String(delta.partial_json ?? '')
        block.args += partial
        const chunk = { type: 'tool-call-delta', index, id: block.id, argumentsDelta: partial }
        if (!block.emittedName) { chunk.name = block.name; block.emittedName = true }
        yield chunk
      }
    } else if (type === 'content_block_stop') {
      const index = Number(payload?.index)
      const block = st.blocks.get(index)
      if (!block) continue
      st.blocks.delete(index)
      yield anthropicBlockEnd(block)
    } else if (type === 'message_delta') {
      applyAnthropicUsage(st, payload?.usage)
      if (payload?.delta?.stop_reason) st.stopReason = payload.delta.stop_reason
    } else if (type === 'message_stop') {
      st.finished = true
    } else if (type === 'error') {
      throw classifyStreamError(payload?.error ?? { message: 'Cherry Plus 流式响应返回错误' })
    }
  }

  if (!st.finished && st.stopReason === null) {
    throw failureError('Cherry Plus 流式响应意外中断（未收到 message_stop）', 'STREAM_CLOSED')
  }
  for (const block of [...st.blocks.values()].sort((a, b) => a.index - b.index)) {
    yield anthropicBlockEnd(block)
  }
  st.blocks.clear()
  if (st.sawUsage) yield { type: 'usage', usage: mapAnthropicUsage(st) }

  let reason
  if (st.stopReason === 'max_tokens' || st.stopReason === 'model_context_window_exceeded') reason = { kind: 'max-tokens' }
  else if (st.stopReason === 'refusal') {
    reason = { kind: 'error', failure: { message: '模型因内容安全策略拒绝了回复', code: 'CONTENT_REFUSED' } }
  } else if (st.stopReason === 'tool_use' || st.toolCount > 0) reason = { kind: 'tool-calls' }
  else reason = { kind: 'stop' }
  yield { type: 'finish', reason, ...(st.messageId ? { requestId: st.messageId } : {}) }
}
