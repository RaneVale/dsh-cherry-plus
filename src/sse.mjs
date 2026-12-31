/**
 * Minimal Server-Sent Events reader over a Fetch ReadableStream.
 * Yields `{ event, data }` for each dispatched event.
 */
export async function* iterateSSE(body) {
  if (!body || typeof body.getReader !== 'function') return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const raw = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const parsed = parseEventBlock(raw)
        if (parsed) yield parsed
        boundary = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode().replace(/\r\n/g, '\n')
    const tail = parseEventBlock(buffer)
    if (tail) yield tail
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
}

function parseEventBlock(raw) {
  if (!raw) return null
  let event = null
  const data = []
  for (const line of raw.split('\n')) {
    if (line === '' || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  if (event === null && data.length === 0) return null
  return { event, data: data.join('\n') }
}
