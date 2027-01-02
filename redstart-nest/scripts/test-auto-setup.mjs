// =============================================================================
// Tests for setting up a model just chosen: daemon/auto-setup.mjs works the
// values out, src/launcher/autoSetup.ts applies or offers them.
//
// What has to hold:
//   - the context is the longest that fits, up to 64K, and shorter when the
//     processor does the work
//   - nothing set by hand, and nothing in a saved profile, is changed
//   - a computer or a file that cannot be read changes nothing
//
// No GPU, no llama-server. Run: node scripts/test-auto-setup.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { registerElectronStub } from './electron-stub-hooks.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-auto-setup-'))
process.env.REDSTART_TEST_USERDATA_DIR = dir
registerElectronStub()
await import('./electron-stub.mjs')
const { FULL_CTX, SLOW_CTX, suggestSetup } = await import('../daemon/auto-setup.mjs')
const { STARTING, applySetup, setupLine, takeSetup } = await import('../src/launcher/autoSetup.ts')

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push(true)
    console.log(`  ok  - ${name}`)
  } catch (err) {
    results.push(false)
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}
function assert(cond, message) { if (!cond) throw new Error(message) }

const GiB = 1024 ** 3
const INTS = { block_count: 32, embedding_length: 4096, 'attention.head_count': 32, 'attention.head_count_kv': 8, 'attention.key_length': 128, 'attention.value_length': 128 }
const meta = { architecture: 'qwen3', contextLength: 262144, geometry: { architecture: 'qwen3', ints: INTS, vocabSize: 150000 } }
const gpu = (gb) => (gb ? { vram: gb * 1024, devices: [{ id: 'CUDA0', totalMb: gb * 1024 }] } : { vram: 0, devices: [] })
const hw = (gb, ram = 32) => ({ cpu: { cores: 8, threads: 16 }, memory: { total: ram }, gpu: gpu(gb) })
const readers = (gbFile, machine, over = {}) => ({
  modelsDir: () => 'D:/elsewhere', readProfiles: () => ({}), writeProfiles() {}, lastHardware: () => machine, scanHardware: async () => machine,
  readMeta: () => meta, statFile: () => ({ size: gbFile * GiB, isFile: () => true }), projectorFor: () => null, tensorSplit: () => null, ...over,
})
const ask = (r, over = {}) => suggestSetup({ modelPath: 'E:/Models/m.gguf', kvCache: 'balanced', ...over }, r)

console.log('\n-- what fits --')

await test('🔍 64K where it fits, less where it does not, the model\'s own limit, and physical cores', async () => {
  const roomy = await ask(readers(3, hw(24)))
  assert(roomy.ok && roomy.ctxSize === FULL_CTX && roomy.verdict === 'comfortable' && roomy.threads >= 1 && roomy.threads <= 16, JSON.stringify(roomy))
  const close = await ask(readers(7, hw(12)))
  assert(close.ok && close.ctxSize >= 8192 && close.ctxSize <= FULL_CTX && ['comfortable', 'tight'].includes(close.verdict), JSON.stringify(close))
  const short = await ask(readers(3, hw(24), { readMeta: () => ({ ...meta, contextLength: 32768 }) }))
  assert(short.ok && short.ctxSize === 32768, JSON.stringify(short))
})

await test('🔍 the processor does the work: no longer than 16K', async () => {
  const none = await ask(readers(3, hw(0)))
  assert(none.ok && none.verdict === 'cpu' && none.ctxSize === SLOW_CTX, JSON.stringify(none))
  const part = await ask(readers(14, hw(8, 64)))
  assert(part.ok && part.verdict === 'partial-offload' && part.ctxSize === SLOW_CTX, JSON.stringify(part))
})

await test('too big is said; not knowing is not "too big"; neither throws', async () => {
  assert((await ask(readers(200, hw(8)))).reason === 'wont-fit', 'too big')
  for (const r of [
    readers(3, null), readers(3, hw(24), { readMeta: () => null }), readers(3, hw(24), { readMeta: () => ({ architecture: 'qwen3', geometry: null }) }),
    readers(3, hw(24), { statFile: () => { throw new Error('gone') } }), readers(3, null, { scanHardware: async () => { throw new Error('no scan') } }),
  ]) assert((await ask(r)).reason === 'unknown', JSON.stringify(await ask(r)))
  assert((await ask(readers(3, hw(24)), { modelPath: 7 })).reason === 'unknown' && (await suggestSetup(undefined, readers(3, hw(24)))).reason === 'unknown', 'bad asks')
})

console.log('\n-- applied or offered --')

const fresh = { modelPath: 'm', ctxSize: 4096, threads: 4, batchSize: 512, port: 1, host: '' }
const S = { ok: true, ctxSize: 65536, threads: 8, verdict: 'comfortable' }

await test('the starting values are the ones a fresh Nest has', () => {
  const types = fs.readFileSync(new URL('../src/launcher/types.ts', import.meta.url), 'utf8')
  assert(types.includes(`ctxSize: ${STARTING.ctxSize}, batchSize: 512, threads: ${STARTING.threads},`), 'DEFAULT_CONFIG moved away from STARTING')
})

await test('🔍 a fresh Nest is set up, and the next model again', () => {
  const one = applySetup(fresh, S, false)
  assert(one.ctxSize === 65536 && one.threads === 8, JSON.stringify(one))
  const two = applySetup(one, { ctxSize: 16384, threads: 8 }, false)
  assert(two.ctxSize === 16384, JSON.stringify(two))
  assert(!setupLine(one, S).offer && /64K tokens/.test(setupLine(one, S).text), 'the line')
})

await test('🔍 a value set by hand stays, through any number of models', () => {
  const mine = { ...applySetup(fresh, S, false), ctxSize: 131072 }
  const next = applySetup(mine, { ctxSize: 32768, threads: 6 }, false)
  assert(next.ctxSize === 131072 && next.threads === 6, JSON.stringify(next))
  assert(applySetup(next, { ctxSize: 65536, threads: 6 }, false).ctxSize === 131072, 'changed at the second model')
  assert(setupLine(next, S).offer, 'not offered')
  const took = takeSetup(next, S)
  assert(took.ctxSize === 65536 && !setupLine(took, S).offer && applySetup(took, { ctxSize: 8192, threads: 8 }, false).ctxSize === 8192, 'taking the offer')
})

await test('🔍 a saved profile, or layers placed by hand, is left exactly as it is', () => {
  assert(applySetup(fresh, S, true) === fresh, 'profile')
  for (const over of [{ gpuLayers: 0 }, { nCpuMoe: 4 }]) { const c = { ...fresh, ...over }; assert(applySetup(c, S, false) === c, JSON.stringify(over)) }
  assert(setupLine(fresh, S).offer, 'not offered')
})

await test('too big is said, and not knowing says nothing', () => {
  assert(/too big for this computer/.test(setupLine(fresh, { ok: false, reason: 'wont-fit' }).text), 'too big')
  assert(setupLine(fresh, { ok: false, reason: 'unknown' }) === null, 'unknown')
})

fs.rmSync(dir, { recursive: true, force: true })
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
