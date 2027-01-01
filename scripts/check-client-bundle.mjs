// Smoke test for the browser-side bundle without a browser: it must register
// itself with window.__ModuleLoader__ under the package name, and its
// factory must return the cordis plugin shape the DSH web client expects.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import vm from 'node:vm'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const source = await readFile(path.join(root, 'client', 'client.js'), 'utf8')

let registered = null
const sandbox = {
  window: { __ModuleLoader__: { load(def) { registered = def } } },
  document: { baseURI: 'http://192.168.31.253:3080/' },
  console,
  URL,
  Date,
  Math,
  JSON,
  Number,
  String,
  Array,
  Object,
  Error,
}
sandbox.globalThis = sandbox
vm.runInNewContext(source, sandbox, { filename: 'client/client.js' })

if (!registered) throw new Error('bundle did not call window.__ModuleLoader__.load')
if (registered.id !== pkg.name) throw new Error(`bundle id ${registered.id} does not match package name ${pkg.name}`)
if (typeof registered.factory !== 'function') throw new Error('bundle factory is not a function')

// A minimal React stub is enough to construct the plugin exports.
const react = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
  useCallback: (fn) => fn,
  Fragment: Symbol('Fragment'),
}
const exported = registered.factory((id) => {
  if (id === 'react') return react
  throw new Error(`unexpected require("${id}")`)
})
const plugin = exported?.default ?? exported
if (!plugin || typeof plugin.apply !== 'function') throw new Error('client entry does not export apply()')
if (plugin.name !== 'cherry-plus') throw new Error(`unexpected client plugin name: ${plugin.name}`)
if (!Array.isArray(plugin.inject) || !plugin.inject.includes('slots')) throw new Error('client plugin must inject slots')

// API paths must join with a slash; the panel once requested "apistatus".
if (typeof exported.__apiUrl !== 'function') throw new Error('client entry does not expose __apiUrl for checks')
const apiCases = [
  ['status', '/dsh-cherry-plus/api/status'],
  ['/login', '/dsh-cherry-plus/api/login'],
  ['login/cancel', '/dsh-cherry-plus/api/login/cancel'],
  ['login/complete', '/dsh-cherry-plus/api/login/complete'],
  ['refresh', '/dsh-cherry-plus/api/refresh'],
  ['logout', '/dsh-cherry-plus/api/logout'],
  ['models', '/dsh-cherry-plus/api/models'],
]
for (const [input, expected] of apiCases) {
  const actual = exported.__apiUrl(input)
  if (actual !== expected) throw new Error(`apiUrl(${JSON.stringify(input)}) = ${actual}, expected ${expected}`)
}
// A deployment mounted under a base path must keep that prefix.
sandbox.document.baseURI = 'http://example.test/subpath/'
const prefixed = exported.__apiUrl('status')
if (prefixed !== '/subpath/dsh-cherry-plus/api/status') throw new Error(`base-path apiUrl = ${prefixed}`)
sandbox.document.baseURI = 'http://192.168.31.253:3080/'

// Mount once against a fake context to make sure the two slot registrations run.
const registeredSlots = []
const fakeCtx = {
  slots: {
    inject(name, fn) { fn() },
    register(meta, component) { registeredSlots.push({ meta, component }); return () => {} },
  },
}
plugin.apply(fakeCtx)
for (const expected of ['settings.section', 'settings.section.icon']) {
  if (!registeredSlots.some((slot) => slot.meta.name === expected)) {
    throw new Error(`client plugin did not register slot ${expected}`)
  }
}
for (const slot of registeredSlots) {
  if (typeof slot.component !== 'function') throw new Error(`slot ${slot.meta.name} has no component`)
}
for (const slot of registeredSlots.filter((s) => s.meta.name === 'settings.section')) {
  const tree = slot.component({})
  if (!tree) throw new Error('settings panel rendered empty')
}

console.log(`client bundle OK: ${registered.id} (${Buffer.byteLength(source)} bytes, slots: ${registeredSlots.map((s) => s.meta.name).join(', ')})`)
