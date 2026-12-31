// Renders the 180x180 storefront icon (assets/icon-180.png) with plain math,
// so the raster icon matches market/icon.svg without any image tooling.
import { deflateSync } from 'node:zlib'
import { writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const SIZE = 180
const SCALE = SIZE / 128

const clamp01 = (v) => Math.max(0, Math.min(1, v))
const mix = (a, b, t) => a + (b - a) * t
const hex = (value) => [parseInt(value.slice(1, 3), 16), parseInt(value.slice(3, 5), 16), parseInt(value.slice(5, 7), 16)]

function sdRoundedBox(px, py, cx, cy, halfW, halfH, r) {
  const qx = Math.abs(px - cx) - halfW + r
  const qy = Math.abs(py - cy) - halfH + r
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}
function sdCircle(px, py, cx, cy, r) { return Math.hypot(px - cx, py - cy) - r }
function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax, pay = py - ay, bax = bx - ax, bay = by - ay
  const h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay))
  return Math.hypot(pax - bax * h, pay - bay * h)
}
function sdEllipseApprox(px, py, cx, cy, rx, ry, rotation) {
  const c = Math.cos(rotation), s = Math.sin(rotation)
  const dx = px - cx, dy = py - cy
  const lx = dx * c + dy * s, ly = -dx * s + dy * c
  return (Math.hypot(lx / rx, ly / ry) - 1) * Math.min(rx, ry)
}

// Each layer paints over the previous when its signed distance is <= 0.
const bgA = hex('#e2554f'), bgB = hex('#b8323a')
const fruitA = hex('#ff8f86'), fruitB = hex('#e2554f')

function colorAt(x, y) {
  // x, y in 0..128 coordinate space
  const t = clamp01((x + y) / 256)
  let color = [mix(bgA[0], bgB[0], t), mix(bgA[1], bgB[1], t), mix(bgA[2], bgB[2], t)]
  let alpha = 1
  if (sdRoundedBox(x, y, 64, 64, 56, 56, 28) > 0) alpha = 0

  const paint = (d, rgb) => { if (d <= 0) color = rgb }
  paint(sdSegment(x, y, 64, 30, 46, 54) - 3, hex('#ffd9a0'))
  paint(sdSegment(x, y, 66, 30, 88, 48) - 3, hex('#ffd9a0'))
  paint(sdEllipseApprox(x, y, 47, 24, 16, 8, -0.45), hex('#7fd08a'))

  const grad = (x, y, cx, cy) => {
    const tt = clamp01(((x - cx) + (y - cy) + 40) / 80)
    return [mix(fruitA[0], fruitB[0], tt), mix(fruitA[1], fruitB[1], tt), mix(fruitA[2], fruitB[2], tt)]
  }
  if (sdCircle(x, y, 46, 76, 20) <= 0) color = grad(x, y, 46, 76)
  if (sdCircle(x, y, 84, 82, 20) <= 0) color = grad(x, y, 84, 82)

  const highlight = (d, opacity) => {
    if (d <= 0) color = color.map((v) => v + (255 - v) * opacity)
  }
  highlight(sdCircle(x, y, 40, 69, 5), 0.45)
  highlight(sdCircle(x, y, 78, 75, 5), 0.45)
  return { color, alpha }
}

const samples = 4
const pixels = Buffer.alloc(SIZE * SIZE * 4)
for (let py = 0; py < SIZE; py += 1) {
  for (let px = 0; px < SIZE; px += 1) {
    let r = 0, g = 0, b = 0, a = 0
    for (let sy = 0; sy < samples; sy += 1) {
      for (let sx = 0; sx < samples; sx += 1) {
        const x = (px + (sx + 0.5) / samples) / SCALE
        const y = (py + (sy + 0.5) / samples) / SCALE
        const sample = colorAt(x, y)
        r += sample.color[0] * sample.alpha
        g += sample.color[1] * sample.alpha
        b += sample.color[2] * sample.alpha
        a += sample.alpha
      }
    }
    const n = samples * samples
    const out = (py * SIZE + px) * 4
    const alpha = a / n
    pixels[out] = alpha > 0 ? Math.round(r / a) : 0
    pixels[out + 1] = alpha > 0 ? Math.round(g / a) : 0
    pixels[out + 2] = alpha > 0 ? Math.round(b / a) : 0
    pixels[out + 3] = Math.round(alpha * 255)
  }
}

const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n += 1) {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  crcTable[n] = c >>> 0
}
function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE)
for (let y = 0; y < SIZE; y += 1) {
  raw[y * (SIZE * 4 + 1)] = 0
  pixels.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4)
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0); ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
])

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'assets')
mkdirSync(outDir, { recursive: true })
const outFile = path.join(outDir, 'icon-180.png')
writeFileSync(outFile, png)
console.log(`wrote ${outFile} (${png.length} bytes)`)
