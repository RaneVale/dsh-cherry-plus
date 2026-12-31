import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildAnthropicRequest,
  buildOpenAIChatRequest,
  parseAnthropicStream,
  parseOpenAIStream,
} from '../src/translate.mjs'

function sseResponse(chunks) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

async function collect(iterator) {
  const out = []
  for await (const chunk of iterator) out.push(chunk)
  return out
}

function assertBalanced(chunks) {
  const started = new Map()
  for (const chunk of chunks) {
    if (chunk.type === 'block-start') started.set(chunk.index, chunk.blockType)
    if (chunk.type === 'block-end') {
      assert.ok(started.has(chunk.index), `block-end without block-start for index ${chunk.index}`)
      started.delete(chunk.index)
    }
  }
  assert.equal(started.size, 0, `unclosed blocks: ${[...started.keys()].join(',')}`)
}

const sampleOptions = {
  provider: 'cherry-plus',
  model: 'm-chat',
  system: 'You are terse.',
  temperature: 0.2,
  maxTokens: 256,
  stop: ['###'],
  tools: [{ name: 'bash', description: 'run', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } }],
  messages: [
    { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'System prompt.' }] },
    {
      role: 'user', source: { kind: 'user' },
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'a.png' } },
        { type: 'file', attachment: { attachmentId: 'f1', name: 'notes.txt', bytes: 12 } },
      ],
    },
    {
      role: 'assistant', source: { kind: 'model', provider: 'cherry-plus', model: 'm-chat' },
      content: [
        { type: 'reasoning', text: 'hidden thoughts' },
        { type: 'text', text: 'calling tool' },
        { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"cmd":"ls"}' },
      ],
    },
    { role: 'tool', source: { kind: 'tool', callId: 'call_1' }, toolCallId: 'call_1', content: [{ type: 'text', text: 'file.txt' }] },
  ],
}

test('buildOpenAIChatRequest translates messages, images and tools', () => {
  const images = new Map([['img-1', { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }]])
  const body = buildOpenAIChatRequest(sampleOptions, { model: { max_output_tokens: 4096 }, images })
  assert.equal(body.model, 'm-chat')
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
  assert.equal(body.temperature, 0.2)
  assert.equal(body.max_tokens, 256)
  assert.deepEqual(body.stop, ['###'])
  assert.equal(body.messages[0].role, 'system')
  assert.match(body.messages[0].content, /System prompt\./)
  const user = body.messages[1]
  assert.equal(user.role, 'user')
  assert.ok(Array.isArray(user.content))
  const imagePart = user.content.find((part) => part.type === 'image_url')
  assert.equal(imagePart.image_url.url, 'data:image/png;base64,AQID')
  assert.match(user.content.map((part) => part.text || '').join(' '), /notes\.txt/)
  const assistant = body.messages[2]
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.content, 'calling tool')
  assert.equal(assistant.tool_calls[0].id, 'call_1')
  assert.equal(assistant.tool_calls[0].function.name, 'bash')
  const tool = body.messages[3]
  assert.equal(tool.role, 'tool')
  assert.equal(tool.tool_call_id, 'call_1')
  assert.equal(tool.content, 'file.txt')
  assert.equal(body.tools[0].type, 'function')
  assert.equal(body.tools[0].function.name, 'bash')
  assert.throws(() => buildOpenAIChatRequest({ ...sampleOptions, reasoningEffort: 'high' }, {}), (error) => error.code === 'UNSUPPORTED_REASONING_EFFORT')
})

test('parseOpenAIStream emits reasoning, text, tool calls, usage and finish', async () => {
  const chunks = [
    'data: {"id":"chatcmpl-1","choices":[{"delta":{"role":"assistant","reasoning_content":"think "},"finish_reason":null}]}\n\n',
    'data: {"id":"chatcmpl-1","choices":[{"delta":{"reasoning_content":"more"},"finish_reason":null}]}\n\n',
    'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}\n\n',
    'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"lo"},"finish_reason":null}]}\n\n',
    'data: {"id":"chatcmpl-1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"bash","arguments":"{\\"cmd\\":"}}]},"finish_reason":null}]}\n\n',
    'data: {"id":"chatcmpl-1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ls\\"}"}}]},"finish_reason":null}]}\n\n',
    'data: {"id":"chatcmpl-1","choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    'data: {"id":"chatcmpl-1","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120,"prompt_tokens_details":{"cached_tokens":30},"completion_tokens_details":{"reasoning_tokens":5}}}\n\n',
    'data: [DONE]\n\n',
  ]
  const out = await collect(parseOpenAIStream(sseResponse(chunks)))
  assertBalanced(out)
  const starts = out.filter((chunk) => chunk.type === 'block-start').map((chunk) => chunk.blockType)
  assert.deepEqual(starts, ['reasoning', 'text', 'tool-call'])
  const text = out.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'Hello')
  const reasoning = out.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join('')
  assert.equal(reasoning, 'think more')
  const toolEnd = out.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(toolEnd.block.id, 'call_a')
  assert.equal(toolEnd.block.name, 'bash')
  assert.equal(toolEnd.block.arguments, '{"cmd":"ls"}')
  const usage = out.find((chunk) => chunk.type === 'usage')
  assert.deepEqual(usage.usage, { inputTokens: 70, outputTokens: 20, totalTokens: 120, cacheReadTokens: 30, reasoningTokens: 5 })
  const finish = out[out.length - 1]
  assert.equal(finish.type, 'finish')
  assert.deepEqual(finish.reason, { kind: 'tool-calls' })
  assert.equal(finish.requestId, 'chatcmpl-1')
})

test('parseOpenAIStream rejects a truncated stream', async () => {
  const stream = sseResponse(['data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\n'])
  await assert.rejects(async () => { await collect(parseOpenAIStream(stream)) }, (error) => error.code === 'STREAM_CLOSED')
})

test('parseOpenAIStream maps length and content_filter finishes', async () => {
  const length = await collect(parseOpenAIStream(sseResponse([
    'data: {"choices":[{"delta":{"content":"x"},"finish_reason":"length"}]}\n\n',
    'data: [DONE]\n\n',
  ])))
  assert.deepEqual(length[length.length - 1].reason, { kind: 'max-tokens' })
  const filtered = await collect(parseOpenAIStream(sseResponse([
    'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n',
    'data: [DONE]\n\n',
  ])))
  const finish = filtered[filtered.length - 1]
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'CONTENT_REFUSED')
})

test('buildAnthropicRequest translates messages, images, tools and merges consecutive roles', () => {
  const images = new Map([['img-1', { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }]])
  const body = buildAnthropicRequest(sampleOptions, { model: { max_output_tokens: 4096 }, images })
  assert.equal(body.model, 'm-chat')
  assert.equal(body.stream, true)
  assert.equal(body.max_tokens, 256)
  assert.equal(body.system, 'You are terse.\n\nSystem prompt.')
  assert.deepEqual(body.stop_sequences, ['###'])
  assert.equal(body.messages[0].role, 'user')
  const userBlocks = body.messages[0].content
  assert.ok(userBlocks.some((block) => block.type === 'image' && block.source.media_type === 'image/png' && block.source.data === 'AQID'))
  const assistant = body.messages[1]
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.content[0].text, 'calling tool')
  const toolUse = assistant.content.find((block) => block.type === 'tool_use')
  assert.deepEqual(toolUse.input, { cmd: 'ls' })
  // tool result must be a user message with tool_result and merge with a following user message
  assert.equal(body.messages[2].role, 'user')
  assert.equal(body.messages[2].content[0].type, 'tool_result')
  assert.equal(body.messages[2].content[0].tool_use_id, 'call_1')
  assert.equal(body.tools[0].name, 'bash')
  assert.equal(body.tools[0].input_schema.type, 'object')
})

test('parseAnthropicStream emits text, thinking, tool_use, usage and finish', async () => {
  const events = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":12,"cache_read_input_tokens":4,"output_tokens":0}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"bash","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"cmd\\":"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"pwd\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]
  const out = await collect(parseAnthropicStream(sseResponse(events)))
  assertBalanced(out)
  const starts = out.filter((chunk) => chunk.type === 'block-start').map((chunk) => chunk.blockType)
  assert.deepEqual(starts, ['reasoning', 'text', 'tool-call'])
  assert.equal(out.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join(''), 'hmm')
  const toolEnd = out.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(toolEnd.block.arguments, '{"cmd":"pwd"}')
  const usage = out.find((chunk) => chunk.type === 'usage')
  assert.deepEqual(usage.usage, { inputTokens: 12, outputTokens: 9, cacheReadTokens: 4, totalTokens: 25 })
  const finish = out[out.length - 1]
  assert.deepEqual(finish.reason, { kind: 'tool-calls' })
  assert.equal(finish.requestId, 'msg_1')
})

test('parseAnthropicStream rejects truncated streams and error events', async () => {
  await assert.rejects(async () => {
    await collect(parseAnthropicStream(sseResponse([
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    ])))
  }, (error) => error.code === 'STREAM_CLOSED')
  await assert.rejects(async () => {
    await collect(parseAnthropicStream(sseResponse([
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
    ])))
  }, (error) => error.code === 'SERVER' && /Overloaded/.test(error.message))
})
