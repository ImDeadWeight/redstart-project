// =============================================================================
// Tests for "Recommended for this PC" (daemon/recommended-models.mjs).
//
// What has to hold:
//   - the best model that is comfortable comes first, not the quickest
//   - experts shared with RAM count only where they can be pinned
//   - nothing flagged, gated, incomplete or too big for the drive is offered
//   - when nothing is comfortable, the smallest that runs, marked slow
//
// No network. Run: node scripts/test-recommended-models.mjs
// =============================================================================

import assert from 'node:assert/strict'
import { RECOMMENDED, isComfortable, recommendModels } from '../daemon/recommended-models.mjs'

const GiB = 1024 ** 3
let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`) } catch (e) { failed++; console.error(`FAIL  ${name}\n      ${e.message}`) }
}

const pc = (gpuGb, ramGb, extra = {}) => ({
  memory: { total: ramGb },
  gpu: { vram: gpuGb * 1024, devices: gpuGb ? [{ name: 'GPU' }] : [], ...extra },
})
const SIZES = { 'UD-Q4_K_XL': 20, 'UD-Q3_K_XL': 15, Q6_K: 7, Q4_K_M: 5 }
const detailOf = (repoId, over = {}) => ({
  repoId, revision: 'abc', gated: false, compat: { usable: true, support: 'supported' },
  artifacts: RECOMMENDED.find((m) => m.repoId === repoId).quants.map((q) => ({
    id: q, quantLabel: q, complete: true, flagged: false, totalBytes: SIZES[q] * GiB, files: [{ rfilename: `${repoId.split('/')[1]}-${q}.gguf` }], projector: null,
  })),
  ...over,
})
const ok = (verdict, ctx = 65536, expertBytes = 0) => ({ verdict, ctx, expertBytes })
/** fits: short model name → quant → fit; anything left out will not fit. */
const run = (hw, fits, over = {}) => recommendModels({
  detail: async (id) => ({ ok: true, detail: detailOf(id) }),
  check: async ({ repoId, artifact }) => ({ ok: true, fit: fits[RECOMMENDED.find((m) => m.repoId === repoId).label]?.[artifact.quantLabel] ?? ok('wont-fit') }),
  hardware: async () => hw,
  freeBytes: async () => 500 * GiB,
  ...over,
})
const names = (r) => r.picks.map((p) => `${p.label} ${p.artifact.quantLabel}${p.slow ? ' slow' : ''}`)
const ALL = {
  'Qwen3.6 35B': { 'UD-Q4_K_XL': ok('experts-offload', 65536, 18 * GiB), 'UD-Q3_K_XL': ok('experts-offload', 65536, 13 * GiB) },
  'Qwen4 35B': { 'UD-Q4_K_XL': ok('experts-offload', 65536, 20 * GiB), 'UD-Q3_K_XL': ok('experts-offload', 65536, 15 * GiB) },
  'Ornith 1.5 9B': { Q6_K: ok('comfortable'), Q4_K_M: ok('comfortable') },
  'Qwen3 4B': { 'UD-Q4_K_XL': ok('comfortable') },
}

await test('12 GB GPU, 31 GB RAM: the most capable first, and Qwen4 in the size whose experts can be pinned', async () => {
  assert.deepEqual(names(await run(pc(12, 31), ALL)), ['Qwen3.6 35B UD-Q4_K_XL', 'Qwen4 35B UD-Q3_K_XL', 'Ornith 1.5 9B Q6_K', 'Qwen3 4B UD-Q4_K_XL'])
})

await test('12 GB GPU, 16 GB RAM: no room to pin experts, so the one that fits the GPU', async () => {
  assert.equal(names(await run(pc(12, 16), ALL))[0], 'Ornith 1.5 9B Q6_K')
})

await test('a size partly on the processor gives way to a smaller one on the GPU', async () => {
  const fits = { 'Ornith 1.5 9B': { Q6_K: ok('partial-offload'), Q4_K_M: ok('tight', 19456) } }
  assert.deepEqual(names(await run(pc(8, 16), fits)), ['Ornith 1.5 9B Q4_K_M'])
})

await test('comfortable: needs room for tools, a big enough card for experts, and no unified memory for them', () => {
  assert.equal(isComfortable(ok('tight', 8192), pc(12, 32), {}), false)
  assert.equal(isComfortable(ok('experts-offload', 65536, 10 * GiB), pc(6, 64), {}), false)
  assert.equal(isComfortable(ok('experts-offload', 65536, 10 * GiB), pc(12, 64, { unifiedMemory: true }), {}), false)
  assert.equal(isComfortable({ verdict: 'experts-offload', ctx: 65536 }, pc(12, 64), {}), false)
  assert.equal(isComfortable(ok('comfortable'), pc(0, 32, { unifiedMemory: true }), {}), true)
})

await test('no GPU: only the small model', async () => {
  const fits = { 'Ornith 1.5 9B': { Q6_K: ok('partial-offload') }, 'Qwen3 4B': { 'UD-Q4_K_XL': ok('partial-offload') } }
  assert.deepEqual(names(await run(pc(0, 32), fits)), ['Qwen3 4B UD-Q4_K_XL'])
})

await test('nothing comfortable: the smallest that runs, marked slow; nothing at all: no pick', async () => {
  const fits = { 'Ornith 1.5 9B': { Q4_K_M: ok('partial-offload') }, 'Qwen3 4B': { 'UD-Q4_K_XL': ok('partial-offload') } }
  assert.deepEqual(names(await run(pc(4, 16), fits)), ['Qwen3 4B UD-Q4_K_XL slow'])
  assert.deepEqual(await run(pc(4, 4), {}), { ok: true, picks: [] })
})

await test('flagged, incomplete, gated and unsupported are never offered', async () => {
  for (const spoil of [
    (d) => ({ ...d, gated: true }),
    (d) => ({ ...d, compat: { usable: false, support: 'unsupported' } }),
    (d) => ({ ...d, artifacts: d.artifacts.map((a) => ({ ...a, flagged: true })) }),
    (d) => ({ ...d, artifacts: d.artifacts.map((a) => ({ ...a, complete: false })) }),
  ]) {
    const r = await run(pc(12, 31), ALL, { detail: async (id) => ({ ok: true, detail: id.includes('Qwen3.6') ? spoil(detailOf(id)) : detailOf(id) }) })
    assert.equal(r.picks[0].label, 'Qwen4 35B')
  }
})

await test('too big for the drive is skipped, unless it is already there', async () => {
  const freeBytes = async () => 13 * GiB
  assert.equal((await run(pc(12, 31), ALL, { freeBytes })).picks[0].label, 'Ornith 1.5 9B')
  assert.equal((await run(pc(12, 31), ALL, { freeBytes, isLocal: () => true })).picks[0].label, 'Qwen3.6 35B')
})

await test('one model that cannot be read leaves the others; none read is an error, not "nothing runs here"', async () => {
  const r = await run(pc(12, 31), ALL, { detail: async (id) => { if (id.includes('Qwen3.6')) throw new Error('504'); return { ok: true, detail: detailOf(id) } } })
  assert.equal(r.picks[0].label, 'Qwen4 35B')
  assert.equal((await run(pc(12, 31), ALL, { detail: async () => { throw new Error('offline') } })).ok, false)
  assert.equal((await run(null, ALL)).ok, false)
})

console.log(`\n${passed}/${passed + failed} passed`)
process.exit(failed ? 1 : 0)
