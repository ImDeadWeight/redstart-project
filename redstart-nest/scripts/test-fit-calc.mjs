// =============================================================================
// Tests for daemon/fit-calc.mjs and gguf-meta.mjs's geometry read — the fit
// calculator (redstart-info plan piece 3).
// =============================================================================
// Three tiers, as fit-calculator-plan.md asks:
//   1. golden values, hand-computed from the formula in fit-calc.mjs's header,
//      on the geometry of real files (Qwen3-4B, Ornith 9B / Qwen3.5 hybrid,
//      Qwen3.6-35B-A3B MoE hybrid), including the MB/GB unit trap;
//   2. invariants that need no ground truth;
//   3. the header reader on synthesized GGUF headers.
// Recorded ground truth (peak VRAM of real launches) is not here yet: see the
// plan's "as built" gaps.
//
// Run:  node scripts/test-fit-calc.mjs
// =============================================================================

const fc = await import('../daemon/fit-calc.mjs')
const { parseGgufGeneral } = await import('../daemon/gguf-meta.mjs')
const { KV_CACHE_PRESETS } = await import('../daemon/kv-cache.mjs')

const results = []
async function test(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, pass: true, detail })
    console.log(`  ok  - ${name}${detail ? `  (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, pass: false, detail: err.message })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}
function assert(cond, message) { if (!cond) throw new Error(message) }
function eq(a, b, message) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${message}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`)
}
const near = (a, b, message, tol = 1) => { if (Math.abs(a - b) > tol) throw new Error(`${message}: got ${a}, expected ${b}`) }

const MiB = 1024 ** 2
const GiB = 1024 ** 3

// Header geometry as gguf-meta.mjs reads it off the real files (2026-12-03).
const QWEN3_4B = {
  ints: { block_count: 36, context_length: 262144, embedding_length: 2560, 'attention.head_count': 32, 'attention.head_count_kv': 8, 'attention.key_length': 128, 'attention.value_length': 128 },
  arrays: {}, vocabSize: 151936,
}
const ORNITH_9B = {
  ints: { block_count: 33, context_length: 262144, embedding_length: 4096, 'attention.head_count': 16, 'attention.head_count_kv': 4, 'attention.key_length': 256, 'attention.value_length': 256, 'ssm.conv_kernel': 4, 'ssm.state_size': 128, 'ssm.group_count': 16, 'ssm.inner_size': 4096, full_attention_interval: 4, nextn_predict_layers: 1 },
  arrays: {}, vocabSize: 248320,
}
const QWEN36_MOE = {
  ints: { block_count: 41, context_length: 262144, embedding_length: 2048, 'attention.head_count': 16, 'attention.head_count_kv': 2, expert_count: 256, expert_used_count: 8, 'attention.key_length': 256, 'attention.value_length': 256, 'ssm.conv_kernel': 4, 'ssm.state_size': 128, 'ssm.group_count': 16, 'ssm.inner_size': 4096, full_attention_interval: 4, nextn_predict_layers: 1 },
  arrays: {}, vocabSize: 248320,
}
const W_4B = 2546340960
const W_9B = 7558901696
const W_35B = 22853663008

// An RTX 3060 (12 GB) in a 32 GB machine, as the scan reports it: VRAM in MB, RAM in GB.
const HW_3060 = { memory: { total: 32, available: 20 }, gpu: { name: 'RTX 3060', vram: 12288, vramFree: 11000, devices: [{ id: 'CUDA0', backend: 'CUDA', name: 'RTX 3060', totalMb: 12288, freeMb: 11000 }] } }
const HW_CPU = { memory: { total: 16 }, gpu: { name: 'Intel UHD', vram: 1024, devices: [] } }
const HW_MAC = { memory: { total: 32 }, gpu: { name: 'Apple M2 GPU', vram: 21845, unifiedMemory: true, devices: [{ id: 'MTL0', backend: 'Metal', totalMb: 21845, freeMb: 20000 }] } }

// ---------------------------------------------------------------------------
// Tier 1 — golden values
// ---------------------------------------------------------------------------

await test('geometry: a dense model (Qwen3-4B)', () => {
  const g = fc.modelGeometry(QWEN3_4B)
  eq([g.layers, g.attentionLayers, g.kvHeadsTotal, g.keyLength, g.valueLength, g.recurrentLayers, g.experts], [36, 36, 288, 128, 128, 0, null], 'fields')
})

await test('geometry: a hybrid keeps a KV cache on one layer in four (Ornith 9B: 33 blocks, the last an MTP head)', () => {
  const g = fc.modelGeometry(ORNITH_9B)
  // 32 layers once the unloaded MTP block is set aside: 8 with attention, 24
  // recurrent. llama-server b13002 at 16k f16 reported a 512 MiB KV buffer:
  // 8 layers x 4 heads x (256 + 256) x 2 B x 16384 = 512 MiB exactly.
  eq([g.layers, g.attentionLayers, g.kvHeadsTotal, g.recurrentLayers], [32, 8, 32, 24], 'fields')
  eq(Math.ceil(16384 * fc.kvBytesPerToken(g, undefined)), 512 * MiB, 'KV at 16k, as llama-server reported it')
  // 4 x (4096 x 128 + 3 x (4096 + 2 x 16 x 128)) = 4 x 548,864 = 2,195,456 bytes per layer per slot
  eq(g.recurrentStateBytes, 2195456, 'recurrent state')
})

await test('geometry: MoE carries its expert counts (Qwen3.6-35B-A3B)', () => {
  const g = fc.modelGeometry(QWEN36_MOE)
  // 41 blocks, the last an MTP head: 40 layers, 10 with attention.
  eq([g.experts, g.expertsUsed, g.attentionLayers, g.kvHeadsTotal], [256, 8, 10, 20], 'fields')
})

await test('KV per token: f16, and each preset at the larger of its two mappings', () => {
  const g = fc.modelGeometry(QWEN3_4B)
  // 288 heads x 128 x (2 + 2) = 147,456 B/token at f16
  eq(fc.kvBytesPerToken(g, 'off'), 147456, 'off')
  eq(fc.kvBytesPerToken(g, undefined), 147456, 'absent = f16')
  // conservative: upstream q8_0/q8_0 = 288 x 128 x 2.125 = 78,336; turbo q8_0/turbo4 smaller
  eq(fc.kvBytesPerToken(g, 'conservative'), 78336, 'conservative')
  // balanced: upstream q8_0/q8_0 = 78,336 (one type for K and V, kv-cache.mjs); turbo q8_0/turbo3 = 288 x 128 x 1.5625 = 57,600
  eq(fc.kvBytesPerToken(g, 'balanced'), 78336, 'balanced')
  // aggressive: upstream q4_0/q4_0 = 41,472; turbo q8_0/turbo2 = 288 x 128 x 1.4375 = 52,992 → the turbo one
  eq(fc.kvBytesPerToken(g, 'aggressive'), 52992, 'aggressive')
})

await test('footprint at 32k, balanced (Qwen3-4B on a GPU)', () => {
  const g = fc.modelGeometry(QWEN3_4B)
  const f = fc.estimateFootprint({ weightsBytes: W_4B, geometry: g, ctx: 32768, kvCache: 'balanced', gpu: true })
  eq(f.kvBytes, 32768 * 78336, 'kv')
  eq(f.computeBytes, 512 * 151936 * 4 + 256 * MiB, 'compute')
  eq(f.overheadBytes, 400 * MiB, 'overhead')
  eq(f.recurrentBytes, 0, 'no recurrent state')
  eq(f.totalBytes, W_4B + f.kvBytes + f.computeBytes + f.overheadBytes, 'total')
})

await test('footprint: a CPU-only machine pays no GPU runtime', () => {
  const g = fc.modelGeometry(QWEN3_4B)
  eq(fc.estimateFootprint({ weightsBytes: W_4B, geometry: g, ctx: 8192, gpu: false }).overheadBytes, 0, 'overhead')
})

await test('footprint: a hybrid pays a recurrent state per slot (Ornith 9B)', () => {
  const g = fc.modelGeometry(ORNITH_9B)
  const f = fc.estimateFootprint({ weightsBytes: W_9B, geometry: g, ctx: 8192, gpu: true })
  eq(f.recurrentBytes, 24 * 2195456 * fc.PARALLEL_SLOTS, 'recurrent')
  // llama-server b13002 reported "RS buffer size = 201.00 MiB" for it (4 slots).
  near(f.recurrentBytes / MiB, 201, 'as llama-server reported it', 0.05)
})

await test('budget: VRAM in MB, RAM in GB, both to bytes (the unit trap)', () => {
  const b = fc.memoryBudget(HW_3060)
  const gpuTotal = 12288 * MiB
  eq(b.gpuBytes, gpuTotal - gpuTotal * 0.05, 'gpu = total less 5%')
  eq(b.ramBytes, 32 * GiB * 0.75, 'ram')
  // Had RAM been read as MB, or VRAM as GB, these would be off by 1024x.
  assert(b.gpuBytes > 11 * GiB && b.gpuBytes < 12 * GiB, `gpu budget ${b.gpuBytes} not ~11.4 GiB`)
  assert(b.ramBytes > 20 * GiB && b.ramBytes < 30 * GiB, `ram budget ${b.ramBytes} not ~24 GiB`)
})

await test('budget: the reserve is at least 512 MB on a small card', () => {
  const b = fc.memoryBudget({ memory: { total: 16 }, gpu: { devices: [{ totalMb: 4096 }] } })
  eq(b.gpuReserveBytes, 512 * MiB, 'reserve')
  eq(b.gpuBytes, 3584 * MiB, 'budget')
})

await test('budget: every device llama-server lists counts (--fit spreads over them)', () => {
  const b = fc.memoryBudget({ memory: { total: 64 }, gpu: { vram: 12288, devices: [{ totalMb: 12288 }, { totalMb: 8192 }] } })
  near(b.gpuBytes, 20480 * MiB * 0.95, 'two cards')
})

await test('budget: the OS-probe VRAM is not used when llama-server listed no device', () => {
  const b = fc.memoryBudget(HW_CPU)
  eq(b.gpuBytes, 0, 'no usable GPU')
})

await test('budget: unified memory is one pool', () => {
  const b = fc.memoryBudget(HW_MAC)
  eq(b.unified, true, 'unified')
  eq(b.gpuBytes, 21845 * MiB, 'gpu share (under 85% of RAM)')
  eq(b.ramBytes, 32 * GiB * 0.85, 'whole pool')
})

await test('end to end: Qwen3-4B at 32k on a 3060 is comfortable', () => {
  const r = fc.fitContext({ weightsBytes: W_4B, geometry: fc.modelGeometry(QWEN3_4B), hw: HW_3060, kvCache: 'balanced', targetCtx: 32768, trainedCtx: 262144 })
  eq([r.ctx, r.verdict, r.confidence], [32768, 'comfortable', 'exact'], 'result')
  assert(!r.reasons.includes('ctx-reduced-to-fit'), 'not reduced')
})

await test('end to end: Qwen3-4B at 256k on a 3060 is reduced to stay on the GPU', () => {
  const r = fc.fitContext({ weightsBytes: W_4B, geometry: fc.modelGeometry(QWEN3_4B), hw: HW_3060, kvCache: 'balanced', targetCtx: 262144, trainedCtx: 262144 })
  assert(r.reasons.includes('ctx-reduced-to-fit'), `reasons: ${r.reasons}`)
  assert(r.verdict === 'tight' || r.verdict === 'comfortable', r.verdict)
  // Balanced is q8_0/q8_0 upstream (kv-cache.mjs), so about 108k stays on the GPU
  assert(r.ctx >= 98304 && r.ctx < 262144, `ctx ${r.ctx}`)
  assert(r.reasons.includes('kv-dominates'), 'kv dominates at this size')
})

await test('end to end: the MoE (22 GB file) partially offloads on a 3060, experts first', () => {
  const r = fc.fitContext({ weightsBytes: W_35B, geometry: fc.modelGeometry(QWEN36_MOE), hw: HW_3060, kvCache: 'balanced', targetCtx: 131072, trainedCtx: 262144 })
  eq([r.ctx, r.verdict], [131072, 'partial-offload'], 'result')
  for (const code of ['partial-offload', 'moe-experts-offload', 'moe-all-experts-resident', 'hybrid-attention']) assert(r.reasons.includes(code), `missing ${code}`)
})

await test('end to end: the MoE will not fit a 16 GB CPU-only laptop', () => {
  const r = fc.fitContext({ weightsBytes: W_35B, geometry: fc.modelGeometry(QWEN36_MOE), hw: HW_CPU, kvCache: 'balanced', targetCtx: 8192, trainedCtx: 262144 })
  eq([r.ctx, r.verdict], [null, 'wont-fit'], 'result')
  assert(r.reasons.includes('weights-exceed-memory'), `reasons: ${r.reasons}`)
})

await test('end to end: the 4B on a CPU-only laptop runs from RAM', () => {
  const r = fc.fitContext({ weightsBytes: W_4B, geometry: fc.modelGeometry(QWEN3_4B), hw: HW_CPU, kvCache: 'balanced', targetCtx: 16384, trainedCtx: 262144 })
  eq([r.ctx, r.verdict], [16384, 'comfortable'], 'result')
  assert(r.reasons.includes('no-gpu'), 'no-gpu')
  eq(r.footprint.overheadBytes, 0, 'no GPU runtime counted')
})

await test('end to end: capped to the trained context', () => {
  const r = fc.fitContext({ weightsBytes: W_4B, geometry: fc.modelGeometry(QWEN3_4B), hw: HW_3060, kvCache: 'balanced', targetCtx: 65536, trainedCtx: 40960 })
  eq(r.ctx, 40960, 'ctx')
  assert(r.reasons.includes('ctx-capped-to-trained'), 'reason')
})

await test('end to end: unified memory says so', () => {
  const r = fc.fitContext({ weightsBytes: W_9B, geometry: fc.modelGeometry(ORNITH_9B), hw: HW_MAC, kvCache: 'balanced', targetCtx: 32768, trainedCtx: 262144 })
  eq(r.verdict, 'comfortable', 'verdict')
  assert(r.reasons.includes('unified-memory') && !r.reasons.includes('gpu-reserve'), `reasons: ${r.reasons}`)
})

// ---------------------------------------------------------------------------
// Tier 2 — invariants
// ---------------------------------------------------------------------------

const GEOS = [['Qwen3-4B', QWEN3_4B, W_4B], ['Ornith 9B', ORNITH_9B, W_9B], ['Qwen3.6 MoE', QWEN36_MOE, W_35B]]
const PRESETS = ['off', 'conservative', 'balanced', 'aggressive']
const CTXS = [4096, 8192, 16384, 32768, 65536, 131072]

await test('KV bytes strictly increase with context', () => {
  for (const [name, raw] of GEOS) {
    const g = fc.modelGeometry(raw)
    for (const p of PRESETS) {
      let prev = -1
      for (const ctx of CTXS) {
        const kv = fc.estimateFootprint({ weightsBytes: 1, geometry: g, ctx, kvCache: p, gpu: true }).kvBytes
        assert(kv > prev, `${name} ${p} ${ctx}`)
        prev = kv
      }
    }
  }
})

await test('KV bytes never increase from off → conservative → balanced → aggressive', () => {
  for (const [name, raw] of GEOS) {
    const g = fc.modelGeometry(raw)
    const per = PRESETS.map((p) => fc.kvBytesPerToken(g, p))
    for (let i = 1; i < per.length; i++) assert(per[i] <= per[i - 1], `${name}: ${PRESETS[i]} ${per[i]} > ${PRESETS[i - 1]} ${per[i - 1]}`)
    assert(per[0] > per[2], `${name}: balanced saves nothing`)
  }
})

await test('a preset is never costed below either of its mappings', () => {
  const g = fc.modelGeometry(QWEN3_4B)
  for (const p of Object.keys(KV_CACHE_PRESETS)) {
    for (const pair of [KV_CACHE_PRESETS[p].upstream, KV_CACHE_PRESETS[p].turbo]) {
      const own = g.kvHeadsTotal * (g.keyLength * fc.KV_TYPE_BYTES[pair.k] + g.valueLength * fc.KV_TYPE_BYTES[pair.v])
      assert(fc.kvBytesPerToken(g, p) >= own, `${p} ${pair.k}/${pair.v}`)
    }
  }
})

await test('every cache type a preset can emit has a size', () => {
  for (const p of Object.values(KV_CACHE_PRESETS)) {
    for (const t of [p.upstream.k, p.upstream.v, p.turbo.k, p.turbo.v]) assert(typeof fc.KV_TYPE_BYTES[t] === 'number', t)
  }
})

await test('a comfortable or tight verdict never exceeds the GPU budget', () => {
  for (const [name, raw, w] of GEOS) {
    for (const hw of [HW_3060, HW_MAC]) {
      for (const p of PRESETS) {
        for (const t of CTXS) {
          const r = fc.fitContext({ weightsBytes: w, geometry: fc.modelGeometry(raw), hw, kvCache: p, targetCtx: t, trainedCtx: 262144 })
          if (r.verdict === 'comfortable' || r.verdict === 'tight') assert(r.footprint.totalBytes <= r.budget.gpuBytes, `${name} ${p} ${t}`)
          if (r.verdict === 'comfortable') assert(r.footprint.totalBytes <= r.budget.gpuBytes * fc.COMFORTABLE_SHARE, `${name} ${p} ${t} comfortable`)
        }
      }
    }
  }
})

await test('free VRAM is never read (a profile is for a later launch; 0 free is not 0 VRAM)', () => {
  const zeroFree = { ...HW_3060, gpu: { ...HW_3060.gpu, vramFree: 0, devices: [{ ...HW_3060.gpu.devices[0], freeMb: 0 }] } }
  const a = fc.fitContext({ weightsBytes: W_4B, geometry: fc.modelGeometry(QWEN3_4B), hw: HW_3060, kvCache: 'balanced', targetCtx: 32768 })
  const b = fc.fitContext({ weightsBytes: W_4B, geometry: fc.modelGeometry(QWEN3_4B), hw: zeroFree, kvCache: 'balanced', targetCtx: 32768 })
  eq(b, a, 'same result')
})

await test('deterministic: the same input gives the same answer', () => {
  const run = () => fc.fitContext({ weightsBytes: W_9B, geometry: fc.modelGeometry(ORNITH_9B), hw: HW_3060, kvCache: 'aggressive', targetCtx: 200000, trainedCtx: 262144 })
  eq(run(), run(), 'twice')
})

await test('a proposed context is a whole multiple of CTX_STEP, at least MIN_CTX', () => {
  for (const [name, raw, w] of GEOS) {
    for (const t of [1, 5000, 33333, 100000, 999999]) {
      const r = fc.fitContext({ weightsBytes: w, geometry: fc.modelGeometry(raw), hw: HW_3060, kvCache: 'balanced', targetCtx: t, trainedCtx: 262144 })
      if (r.ctx === null) continue
      assert(r.ctx % fc.CTX_STEP === 0 && r.ctx >= fc.MIN_CTX, `${name} ${t} → ${r.ctx}`)
    }
  }
})

await test('never above the asked-for context, nor the trained one', () => {
  for (const t of [4096, 20000, 65536]) {
    const r = fc.fitContext({ weightsBytes: W_4B, geometry: fc.modelGeometry(QWEN3_4B), hw: HW_3060, kvCache: 'off', targetCtx: t, trainedCtx: 32768 })
    assert(r.ctx <= Math.max(fc.MIN_CTX, t) && r.ctx <= 32768, `${t} → ${r.ctx}`)
  }
})

await test('every answer carries at least one reason', () => {
  for (const [, raw, w] of GEOS) {
    for (const hw of [HW_3060, HW_CPU, HW_MAC]) {
      const r = fc.fitContext({ weightsBytes: w, geometry: fc.modelGeometry(raw), hw, kvCache: 'balanced', targetCtx: 32768 })
      assert(r.reasons.length >= 1, 'no reasons')
    }
  }
})

await test('MoE footprint follows the file (all experts), not the active share', () => {
  const g = fc.modelGeometry(QWEN36_MOE)
  const f = fc.estimateFootprint({ weightsBytes: W_35B, geometry: g, ctx: 8192, kvCache: 'balanced', gpu: true })
  assert(f.weightsBytes === W_35B, 'weights are the whole file')
})

await test('degenerate inputs refuse rather than guess', () => {
  const g = fc.modelGeometry(QWEN3_4B)
  const cases = [
    [{ weightsBytes: W_4B, geometry: null, hw: HW_3060, targetCtx: 8192 }, 'geometry-missing'],
    [{ weightsBytes: W_4B, geometry: g, hw: null, targetCtx: 8192 }, 'hardware-unknown'],
    [{ weightsBytes: W_4B, geometry: g, hw: { memory: { total: 0 }, gpu: {} }, targetCtx: 8192 }, 'hardware-unknown'],
    [{ weightsBytes: 0, geometry: g, hw: HW_3060, targetCtx: 8192 }, 'weights-unknown'],
    [{ weightsBytes: null, geometry: g, hw: HW_3060, targetCtx: 8192 }, 'weights-unknown'],
  ]
  for (const [input, code] of cases) {
    const r = fc.fitContext(input)
    eq([r.ctx, r.verdict, r.confidence, r.reasons], [null, 'wont-fit', 'estimated', [code]], code)
  }
  eq(fc.modelGeometry(null), null, 'no header')
  eq(fc.modelGeometry({ ints: {} }), null, 'no layers')
  eq(fc.modelGeometry({ ints: { block_count: 32 } }), null, 'no heads')
  // A tiny ctx is raised to the minimum, never computed at 1.
  const r = fc.fitContext({ weightsBytes: W_4B, geometry: g, hw: HW_3060, targetCtx: 1 })
  eq(r.ctx, fc.MIN_CTX, 'ctx 1')
})

await test('head dim is derived when key/value length are absent', () => {
  const g = fc.modelGeometry({ ints: { block_count: 32, embedding_length: 4096, 'attention.head_count': 32, 'attention.head_count_kv': 8 } })
  eq([g.keyLength, g.valueLength, g.kvHeadsTotal], [128, 128, 256], 'llama-style')
})

await test('per-layer KV heads: layers with 0 keep no cache', () => {
  const g = fc.modelGeometry({ ints: { block_count: 4, embedding_length: 1024, 'attention.head_count': 8 }, arrays: { 'attention.head_count_kv': [2, 0, 4, 0] } })
  eq([g.attentionLayers, g.kvHeadsTotal], [2, 6], 'per layer')
})

// ---------------------------------------------------------------------------
// Measured — llama.cpp's planner numbers (recorded ground truth, 2026-12-13)
// ---------------------------------------------------------------------------
// From llama-fit-params b13002 on an RTX 3060 (12 GB), -np 4, f16 cache:
// the first memory breakdown (every layer on the GPU) at -c 4096 and -c 65536
// (Qwen4) or 4096 and 16384 (Ornith), and the --cpu-moe breakdown for the MoE.
// context per token = the difference of the two context columns over the
// difference in ctx; base = the rest. Compute: the larger of the two runs.

// Qwen4-35B-A3B UD-Q4_K_XL (two shards: the second is the 10.7 GiB n-gram table).
//   all on GPU: CUDA0 model 22724, context 352 / 1852, compute 512 / 524; Host model 11259, compute 21 / 37
//   --cpu-moe:  CUDA0 model  2324, compute 535; Host model 31659
const QWEN4_MEASURED = {
  gpuDevices: 1,
  weightsBytes: 22724 * MiB,
  coldBytes: 11259 * MiB,
  denseBytes: 2324 * MiB,
  contextBaseBytes: 252 * MiB, // 352 MiB - 4096 x 25600 B
  contextPerTokenBytes: 25600, // (1852 - 352) MiB / 61440 tokens
  gpuComputeBytes: 524 * MiB,
  hostComputeBytes: 37 * MiB,
  denseComputeBytes: 535 * MiB,
}
// Ornith-1.5-9B Q6_K (dense hybrid). All on GPU: model 6212, context 329 / 713,
// compute 518 / 521; Host model 795 (token_embd), compute 33 / 36.
const ORNITH_MEASURED = {
  gpuDevices: 1,
  weightsBytes: 6212 * MiB,
  coldBytes: 795 * MiB,
  denseBytes: null,
  contextBaseBytes: 201 * MiB, // the recurrent state, as llama-server's RS buffer
  contextPerTokenBytes: 32768, // 8 layers x 4 heads x 512 x 2 B
  gpuComputeBytes: 521 * MiB,
  hostComputeBytes: 36 * MiB,
  denseComputeBytes: null,
}
// The same file with -dev none (the CPU alone): Host model 7007, context 713 at 16k, compute 529.
const ORNITH_CPU_MEASURED = {
  gpuDevices: 0, weightsBytes: 0, coldBytes: 7007 * MiB, denseBytes: null,
  contextBaseBytes: 201 * MiB, contextPerTokenBytes: 32768,
  gpuComputeBytes: 0, hostComputeBytes: 529 * MiB, denseComputeBytes: null,
}

await test('measured: the planner\'s numbers agree with themselves (context at 4k and 16k)', () => {
  eq(ORNITH_MEASURED.contextBaseBytes + 4096 * ORNITH_MEASURED.contextPerTokenBytes, 329 * MiB, 'Ornith at 4k')
  eq(ORNITH_MEASURED.contextBaseBytes + 16384 * ORNITH_MEASURED.contextPerTokenBytes, 713 * MiB, 'Ornith at 16k')
  eq(QWEN4_MEASURED.contextBaseBytes + 65536 * QWEN4_MEASURED.contextPerTokenBytes, 1852 * MiB, 'Qwen4 at 64k')
})

await test('measured: Qwen4 at 128k on a 3060 keeps the context, experts in RAM, the n-gram table on disk', () => {
  const r = fc.fitContext({ weightsBytes: 0, geometry: null, hw: HW_3060, targetCtx: 131072, trainedCtx: 1048576, measured: QWEN4_MEASURED })
  eq([r.ctx, r.verdict, r.confidence], [131072, 'experts-offload', 'measured'], 'answer')
  for (const code of ['experts-offload', 'measured-by-llama-cpp', 'tables-read-from-disk', 'compute-upper-bound', 'gpu-reserve']) {
    assert(r.reasons.includes(code), `reason ${code} in ${r.reasons}`)
  }
  // dense side: 2324 + 252 + 3200 (128k x 25600 B) + 535 + 400 runtime = 6711 MiB of the 11673.6 usable
  eq(r.footprint.denseNeedBytes, (2324 + 252 + 3200 + 535) * MiB + fc.GPU_RUNTIME_BYTES, 'dense side')
})

await test('measured: the same Qwen4 with memory-mapping off loads the n-gram table into RAM, so less context', () => {
  const r = fc.fitContext({ weightsBytes: 0, geometry: null, hw: HW_3060, targetCtx: 131072, measured: QWEN4_MEASURED, mmap: false })
  // RAM left after the table: 24576 - 11259 = 13317 MiB for the experts that
  // do not fit the GPU. GPU side 23900 MiB + ctx / 40.96 MiB must stay within
  // 11673.6 + 13317 = 24990.6 MiB: ctx <= 44,670, so 44,032 (43 x 1024).
  eq([r.ctx, r.verdict], [44032, 'experts-offload'], 'answer')
  assert(r.reasons.includes('ctx-reduced-to-memory'), r.reasons.join(','))
  assert(!r.reasons.includes('tables-read-from-disk'), 'loaded, not read from disk')
})

await test('measured: the fallback arithmetic on the same Qwen4 was wrong (the bug this fixes)', () => {
  // Every shard counted as weights: 34.75 GiB on disk, and the header knows
  // nothing of the n-gram table, the indexer or the experts' split.
  const geo = fc.modelGeometry({ ints: { ...QWEN36_MOE.ints, context_length: 1048576 }, arrays: {}, vocabSize: 248320 })
  const old = fc.fitContext({ weightsBytes: Math.round(34.75 * GiB), geometry: geo, hw: HW_3060, targetCtx: 131072 })
  const now = fc.fitContext({ weightsBytes: 0, geometry: null, hw: HW_3060, targetCtx: 131072, measured: QWEN4_MEASURED })
  assert(old.ctx === null || old.ctx < 131072, `the arithmetic gave ${old.ctx} ${old.verdict}`)
  eq(now.ctx, 131072, 'measured keeps the asked context')
})

await test('measured: Ornith 9B, a dense model, is lowered to stay on the GPU and never offered experts-offload', () => {
  const r = fc.fitContext({ weightsBytes: 0, geometry: null, hw: HW_3060, targetCtx: 262144, trainedCtx: 262144, measured: ORNITH_MEASURED })
  // GPU side 6212 + 201 + 521 + 400 = 7334 MiB + ctx / 32 MiB within 11673.6: ctx <= 138,867 → 138,240.
  eq([r.ctx, r.verdict], [138240, 'tight'], 'answer')
  assert(r.reasons.includes('ctx-reduced-to-fit'), r.reasons.join(','))
  assert(!r.reasons.includes('tables-read-from-disk'), 'token_embd (795 MiB) is under the 1 GiB line')
  const all = [4096, 32768, 65536, 131072, 262144].map((c) => fc.fitContext({ weightsBytes: 0, geometry: null, hw: HW_3060, targetCtx: c, measured: ORNITH_MEASURED }).verdict)
  assert(!all.includes('experts-offload'), all.join(','))
})

await test('measured: on the CPU alone every weight is in RAM', () => {
  const r = fc.fitContext({ weightsBytes: 0, geometry: null, hw: HW_CPU, targetCtx: 16384, measured: ORNITH_CPU_MEASURED })
  // 7007 + 713 + 529 = 8249 MiB of 12288 usable (16 GB x 0.75)
  eq([r.ctx, r.verdict], [16384, 'comfortable'], 'answer')
  assert(r.reasons.includes('no-gpu'), r.reasons.join(','))
})

await test('measured: a comfortable or tight verdict never exceeds the GPU budget', () => {
  const b = fc.memoryBudget(HW_3060)
  for (const m of [QWEN4_MEASURED, ORNITH_MEASURED]) {
    for (let ctx = 4096; ctx <= 262144; ctx += 4096) {
      const f = fc.measuredFootprint(m, ctx, true)
      const v = fc.measuredVerdict(f, b, { mmap: true, gpuDevices: 1 })
      if (v === 'comfortable' || v === 'tight') assert(f.gpuNeedBytes <= b.gpuBytes, `${ctx}: ${f.gpuNeedBytes} > ${b.gpuBytes}`)
      if (v === 'experts-offload') assert(f.denseNeedBytes <= b.gpuBytes, `${ctx}: dense ${f.denseNeedBytes} > ${b.gpuBytes}`)
    }
  }
})

await test('measured: anything malformed is not used; the arithmetic answers instead', () => {
  for (const bad of [{}, { ...ORNITH_MEASURED, weightsBytes: -1 }, { ...ORNITH_MEASURED, gpuDevices: 1.5 }, { ...ORNITH_MEASURED, contextPerTokenBytes: NaN }, { ...ORNITH_MEASURED, weightsBytes: 0, coldBytes: 0 }]) {
    assert(!fc.isMeasured(bad), JSON.stringify(bad))
    const r = fc.fitContext({ weightsBytes: W_9B, geometry: fc.modelGeometry(ORNITH_9B), hw: HW_3060, targetCtx: 32768, measured: bad })
    eq(r.confidence, 'exact', 'fell back')
  }
})

await test('projector: costed at or above llama-server\'s own worst case, within 5%', () => {
  // Ornith 9B's BF16 projector, 879.006 MiB on disk; llama-server b13002 logged
  // "estimated worst-case memory usage of mmproj is 1152.01 MiB".
  const c = fc.projectorCostBytes(879.006 * MiB)
  assert(c >= 1152.01 * MiB && c <= 1152.01 * MiB * 1.05, `${(c / MiB).toFixed(1)} MiB`)
  eq([fc.projectorCostBytes(0), fc.projectorCostBytes(NaN)], [0, 0], 'none')
  eq(fc.projectorCostBytes(100 * MiB), 356 * MiB, 'a small projector still gets the minimum compute')
})

await test('projector: it takes GPU memory from the context, in both tiers, and says so', () => {
  const p = fc.projectorCostBytes(879 * MiB)
  const a = fc.fitContext({ weightsBytes: 0, geometry: null, hw: HW_3060, targetCtx: 262144, measured: ORNITH_MEASURED })
  const b = fc.fitContext({ weightsBytes: 0, geometry: null, hw: HW_3060, targetCtx: 262144, measured: ORNITH_MEASURED, projectorBytes: p })
  // 1187 MiB at 32 KiB a token is 37,984 tokens: 138,240 → 100,352.
  eq([a.ctx, b.ctx], [138240, 100352], 'measured')
  assert(b.reasons.includes('vision-projector') && !a.reasons.includes('vision-projector'), b.reasons.join(','))
  const geo = fc.modelGeometry(ORNITH_9B)
  const c = fc.fitContext({ weightsBytes: W_9B, geometry: geo, hw: HW_3060, targetCtx: 262144 })
  const d = fc.fitContext({ weightsBytes: W_9B, geometry: geo, hw: HW_3060, targetCtx: 262144, projectorBytes: p })
  assert(d.ctx < c.ctx && d.footprint.projectorBytes === p, `arithmetic: ${c.ctx} → ${d.ctx}`)
})

// ---------------------------------------------------------------------------
// Tier 3 — the header read (gguf-meta.mjs)
// ---------------------------------------------------------------------------

const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b }
const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b }
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b }
const gstr = (s) => { const bytes = Buffer.from(s, 'utf8'); return Buffer.concat([u64(bytes.length), bytes]) }
function gguf(kvs) {
  const parts = [Buffer.from('GGUF', 'ascii'), u32(3), u64(0), u64(kvs.length)]
  for (const [key, type, value] of kvs) {
    parts.push(gstr(key))
    if (type === 'str') parts.push(u32(8), gstr(value))
    else if (type === 'u32') parts.push(u32(4), u32(value))
    else if (type === 'i32') parts.push(u32(5), i32(value))
    else if (type === 'i32arr') parts.push(u32(9), u32(5), u64(value.length), ...value.map(i32))
    else if (type === 'f32arr') parts.push(u32(9), u32(6), u64(value), Buffer.alloc(value * 4))
    else if (type === 'strarr') parts.push(u32(9), u32(8), u64(value.length), ...value.map(gstr))
  }
  return Buffer.concat(parts)
}

await test('reads every integer <arch>.* key and the vocabulary size', () => {
  const meta = parseGgufGeneral(gguf([
    ['general.architecture', 'str', 'qwen3'],
    ['qwen3.block_count', 'u32', 36],
    ['qwen3.context_length', 'u32', 262144],
    ['qwen3.attention.head_count', 'u32', 32],
    ['qwen3.attention.head_count_kv', 'u32', 8],
    ['qwen3.rope.freq_base', 'f32arr', 0],
    ['qwen3.attention.key_length', 'u32', 128],
    ['tokenizer.ggml.model', 'str', 'gpt2'],
    ['tokenizer.ggml.tokens', 'strarr', ['a', 'b', 'c']],
    ['general.file_type', 'u32', 15],
  ]))
  eq(meta.geometry.ints, { block_count: 36, context_length: 262144, 'attention.head_count': 32, 'attention.head_count_kv': 8, 'attention.key_length': 128 }, 'ints')
  eq(meta.geometry.vocabSize, 3, 'vocab')
  eq(meta.contextLength, 262144, 'context still read')
})

await test('reads a per-layer integer array, signed values kept signed', () => {
  const meta = parseGgufGeneral(gguf([
    ['general.architecture', 'str', 'x'],
    ['x.attention.head_count_kv', 'i32arr', [2, 0, 4, 0]],
    ['x.something_signed', 'i32', -1],
  ]))
  eq(meta.geometry.arrays['attention.head_count_kv'], [2, 0, 4, 0], 'array')
  assert(!('something_signed' in meta.geometry.ints), 'a negative is not a count')
})

await test('an <arch>.* key after the tokenizer is not read', () => {
  const meta = parseGgufGeneral(gguf([
    ['general.architecture', 'str', 'llama'],
    ['tokenizer.ggml.model', 'str', 'gpt2'],
    ['llama.block_count', 'u32', 32],
  ]))
  eq(meta.geometry.ints, {}, 'ints')
})

await test('the tokens array is never walked: the parse stops at its header', () => {
  // A count claiming far more strings than the buffer holds: a walk would throw.
  const header = Buffer.concat([
    Buffer.from('GGUF', 'ascii'), u32(3), u64(0), u64(3),
    gstr('general.architecture'), u32(8), gstr('qwen3'),
    gstr('qwen3.block_count'), u32(4), u32(36),
    gstr('tokenizer.ggml.tokens'), u32(9), u32(8), u64(151936),
  ])
  const meta = parseGgufGeneral(header)
  eq([meta.geometry.vocabSize, meta.geometry.ints.block_count], [151936, 36], 'read')
})

await test('a truncated header keeps the geometry read so far', () => {
  const full = gguf([
    ['general.architecture', 'str', 'qwen3'],
    ['qwen3.block_count', 'u32', 36],
    ['qwen3.attention.head_count', 'u32', 32],
  ])
  const meta = parseGgufGeneral(full.subarray(0, full.length - 3))
  eq(meta.geometry.ints, { block_count: 36 }, 'partial')
})

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) process.exit(1)
