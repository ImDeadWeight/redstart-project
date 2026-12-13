'use strict'

// =============================================================================
// Redstart Nest — the fit calculator (redstart-info plan piece 3;
// docs/notes/fit-calculator-plan.md)
// =============================================================================
// "Will this model fit on this machine, and at what context?" A pure function:
// no I/O, no model, no randomness. The same file on the same hardware gives
// the same answer, which is what lets propose_launch_profile show a computed
// profile on its approval card and save exactly that profile afterwards.
//
// WHAT IT DECIDES, AND WHAT IT LEAVES ALONE. llama-server's own --fit splits
// layers between GPU and CPU at launch, against real free memory and real
// tensor sizes, so gpuLayers and nCpuMoe stay unset and nothing here competes
// with it. What --fit cannot choose is the context size: that is this module's
// output, with a verdict and the reasons for it.
//
// TWO SOURCES OF NUMBERS. When llama.cpp's own planner (llama-fit-params,
// shipped beside llama-server) has measured the model, fit-probe.mjs hands
// its numbers in as `measured` and they are used: llama.cpp knows where each
// tensor goes (the input embedding and Qwen4's n-gram table stay on the CPU,
// experts can move to RAM, an MTP head is not loaded) and what a new
// attention type costs, which no hand rule here keeps up with. The arithmetic
// below is the FALLBACK, for a binary without the planner or a planner that
// failed. Its answers carry confidence 'exact' (from the file's header and
// size); the planner's carry 'measured'. The measured terms, from the
// planner's memory breakdown at two context sizes (fit-probe.mjs):
//
//   weights    model bytes on the GPU devices with every layer offloaded
//   cold       model bytes llama.cpp keeps on the CPU even then (token_embd,
//              n-gram tables): read a few rows a token, so with mmap on they
//              are paged from the file and need not fit in RAM
//   dense      (MoE) model bytes on the GPU with every expert in RAM; the
//              experts are weights - dense, and are read every token, so RAM
//   context    base + perToken x ctx (KV, recurrent state, indexer caches)
//   compute    the planner's compute buffers. AN UPPER BOUND: it reserves
//              logits for a whole micro-batch, llama-server for far fewer
//              (Ornith 9B at 16k: 521 MiB planned, 120 MiB at launch).
//
// THE ARITHMETIC (fallback), all in bytes:
//
//   weights    the GGUF file's size (every shard). Exact, and a little high:
//              the header's tokenizer is counted as if it were tensors.
//   kv         ctx x for each attention layer: kvHeads x (keyLen x bytes(K)
//              + valueLen x bytes(V)). K and V are separate terms because the
//              memory-saving presets are asymmetric (kv-cache.mjs).
//   recurrent  hybrid models (Qwen3.5/3.6, Mamba-style layers): a fixed state
//              per layer per slot, independent of ctx.
//   compute    llama.cpp's scratch for one micro-batch: the logits
//              (UBATCH x vocab x 4) plus a base. UNCALIBRATED (see below).
//   overhead   the GPU runtime's own context. UNCALIBRATED.
//
// ERRING HIGH, ON PURPOSE (fit-calculator plan, Tier 3: +15% / -5%).
// Under-predicting runs a person out of memory mid-chat; over-predicting costs
// them some context. So every unknown is resolved upwards:
//   - a memory-saving preset is costed at the larger of its two mappings
//     (upstream llama.cpp, TurboQuant+), since which binary runs is a launch
//     detail this function does not see;
//   - the TurboQuant+ types are costed at bounds ABOVE the fork's claimed
//     sizes (KV_TYPE_BYTES), pending a measurement;
//   - sliding-window layers are costed as full-context layers;
//   - a hybrid model's attention layers are rounded up.
//
// THE BUDGET is the machine's TOTAL memory, not what is free now: a profile is
// saved for a later launch, and right now the chat model being talked to is
// itself holding the VRAM. A reserve is kept back for the display and other
// programs. Units: the hardware scan reports VRAM in MB and RAM in GB
// (ipc/hardware.mjs); both are converted to bytes once, in memoryBudget().
//
// REASONS are codes, not prose (fit-calculator plan): a model reads them and
// explains; it never parses a sentence or invents a number.
//
// NOT HERE (plan U10): ranking candidates across a catalog (piece 7), the
// Models tab badge, a speed prediction, running the planner (fit-probe.mjs)
// or reading a header from Hugging Face (hub-fit.mjs): this module stays pure.
// The pre-download tier is tensorMeasured(): the tensor list, read before a
// download, gives the same weight split as the planner.
// =============================================================================

import { KV_CACHE_PRESETS } from './kv-cache.mjs'

const MiB = 1024 ** 2
const GiB = 1024 ** 3

/**
 * Bytes per element of each KV-cache type.
 *
 * Exact for the ggml block types: a q8_0 block is 32 values + an f16 scale
 * (34 B / 32), q4_0 is 16 B + scale (18 B / 32), and so on.
 *
 * The turbo types are NOT measured on this build. Their values are upper
 * bounds set above what the TurboQuant+ fork documents (turbo3 ~3.5 bits a
 * value, kv-cache.mjs): turbo4 at q4_0's 4.5 bits, turbo3 at 4, turbo2 at 3.
 * Calibration (fit-calculator plan, "Calibration") replaces them with
 * measured figures; until then they can only over-count.
 */
export const KV_TYPE_BYTES = Object.freeze({
  f32: 4,
  f16: 2,
  bf16: 2,
  q8_0: 34 / 32,
  q5_1: 24 / 32,
  q5_0: 22 / 32,
  q4_1: 20 / 32,
  q4_0: 18 / 32,
  iq4_nl: 18 / 32,
  turbo4: 4.5 / 8,
  turbo3: 4 / 8,
  turbo2: 3 / 8,
})

/** llama-server's default micro-batch (-ub). The compute buffer scales with it. */
export const UBATCH = 512
/** Slots llama-server keeps by default (-np auto); each holds a recurrent state. */
export const PARALLEL_SLOTS = 4
/** Compute scratch beyond the logits. UNCALIBRATED estimate. */
export const COMPUTE_BASE_BYTES = 256 * MiB
/** The GPU runtime's own context (CUDA/Metal/Vulkan). UNCALIBRATED estimate. */
export const GPU_RUNTIME_BYTES = 400 * MiB
/**
 * A vision projector (mmproj) on the GPU: its file, plus the image encoder's
 * compute buffer as a share of it, at least PROJECTOR_COMPUTE_MIN. One
 * measurement (b13002, RTX 3060): Ornith 9B's 879 MiB BF16 projector,
 * llama-server's own worst case 1152 MiB (file + 248 MiB GPU + 25 MiB CPU
 * compute); this rule gives 1187 MiB. The planner does not take --mmproj, so
 * this is a rule in both tiers.
 */
export const PROJECTOR_COMPUTE_SHARE = 0.35
export const PROJECTOR_COMPUTE_MIN = 256 * MiB
/** What a projector file of this size costs on the GPU, in bytes (0 for none). */
export function projectorCostBytes(fileBytes) {
  if (!(Number.isFinite(fileBytes) && fileBytes > 0)) return 0
  return Math.ceil(fileBytes + Math.max(PROJECTOR_COMPUTE_MIN, fileBytes * PROJECTOR_COMPUTE_SHARE))
}
/** Kept back on a GPU for the display and other programs: this share, at least GPU_RESERVE_MIN. */
export const GPU_RESERVE_SHARE = 0.05
export const GPU_RESERVE_MIN = 512 * MiB
/** Share of RAM a model may take (the OS and other programs keep the rest). */
export const RAM_SHARE = 0.75
/** Share of unified memory (Apple Silicon) the whole footprint may take. */
export const UNIFIED_RAM_SHARE = 0.85
/** At or under this share of the GPU budget a fit is 'comfortable'; above it, 'tight'. */
export const COMFORTABLE_SHARE = 0.9
/** Context sizes are whole multiples of this. */
export const CTX_STEP = 1024
/** The smallest context a profile is proposed with. */
export const MIN_CTX = 4096
/** Below this, a smaller context is not traded for staying on the GPU: offload instead. */
export const GPU_FIRST_FLOOR = 8192

export const VERDICTS = Object.freeze(['comfortable', 'tight', 'experts-offload', 'partial-offload', 'wont-fit'])

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   layers: number,
 *   attentionLayers: number,
 *   kvHeadsTotal: number,
 *   keyLength: number,
 *   valueLength: number,
 *   embeddingLength: number | null,
 *   vocabSize: number | null,
 *   recurrentLayers: number,
 *   recurrentStateBytes: number,
 *   experts: number | null,
 *   expertsUsed: number | null,
 *   slidingWindow: number | null,
 *   indexerKeyBytesPerToken: number,
 * }} Geometry
 *   kvHeadsTotal: the KV heads summed over the attention layers;
 *   recurrentStateBytes: one slot's state for ONE recurrent layer;
 *   indexerKeyBytesPerToken: a sparse-attention indexer's key cache per token,
 *   over every attention layer (Qwen4), else 0
 */

const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null)

/**
 * The geometry the arithmetic needs, from gguf-meta.mjs's header read, or
 * null when the header does not say enough (no layer count, no head counts).
 * Null means "cannot compute": the caller refuses rather than guesses.
 *
 * @param {{ ints?: Record<string, number>, arrays?: Record<string, number[]>, vocabSize?: number | null } | null | undefined} g
 * @returns {Geometry | null}
 */
export function modelGeometry(g) {
  if (!g || typeof g !== 'object') return null
  const ints = g.ints ?? {}
  const arrays = g.arrays ?? {}
  const blockCount = posInt(ints.block_count)
  const heads = posInt(ints['attention.head_count'])
  const embd = posInt(ints.embedding_length)
  if (!blockCount) return null
  // A multi-token-prediction head (Qwen3.5/3.6/4, GLM: nextn_predict_layers)
  // is the last block(s) of block_count, and llama-server does not load it
  // unless asked to draft with it: on b13002 every one of its tensors is
  // "unused -- ignoring", and Ornith 9B's KV buffer (512 MiB at 16k) is that
  // of 8 attention layers, not ceil(33 / 4) = 9.
  const nextn = posInt(ints.nextn_predict_layers) ?? 0
  const layers = nextn > 0 && nextn < blockCount ? blockCount - nextn : blockCount

  // Per-layer KV heads when the file lists them (0 = a layer with no
  // attention); else one count for every attention layer.
  const perLayer = Array.isArray(arrays['attention.head_count_kv']) ? arrays['attention.head_count_kv'] : null
  let attentionLayers
  let kvHeadsTotal
  if (perLayer && perLayer.length) {
    const used = perLayer.slice(0, layers).filter((n) => Number.isSafeInteger(n) && n > 0)
    attentionLayers = used.length
    kvHeadsTotal = used.reduce((a, b) => a + b, 0)
  } else {
    const kvHeads = posInt(ints['attention.head_count_kv']) ?? heads
    if (!kvHeads) return null
    // Hybrid models: one full-attention layer every N, the rest recurrent.
    // Rounded up, so a remainder is counted as attention (erring high).
    const interval = posInt(ints.full_attention_interval)
    attentionLayers = interval && interval > 1 ? Math.ceil(layers / interval) : layers
    kvHeadsTotal = kvHeads * attentionLayers
  }

  const headDim = heads && embd ? Math.ceil(embd / heads) : null
  const keyLength = posInt(ints['attention.key_length']) ?? headDim
  const valueLength = posInt(ints['attention.value_length']) ?? headDim
  if (!keyLength || !valueLength) return null

  // A recurrent layer's state, per slot, in f32: the SSM state (inner x
  // state) plus the convolution's rolling window.
  const inner = posInt(ints['ssm.inner_size'])
  const state = posInt(ints['ssm.state_size'])
  const conv = posInt(ints['ssm.conv_kernel'])
  const groups = posInt(ints['ssm.group_count']) ?? 1
  const recurrentLayers = inner && state ? Math.max(0, layers - attentionLayers) : 0
  const recurrentStateBytes = recurrentLayers
    ? 4 * (inner * state + (conv ? (conv - 1) * (inner + 2 * groups * state) : 0))
    : 0

  // A sparse-attention indexer (Qwen4: attention.indexer.head_count 4 x
  // key_length 128) keeps its own key per token in each attention layer.
  // Costed at f16 whatever the cache preset: how llama.cpp stores it is not
  // pinned yet, and f16 errs high (Qwen4-35B-A3B: KV 20,480 + indexer 10,240
  // bytes a token against the planner's measured 25,600).
  const indexerHeads = posInt(ints['attention.indexer.head_count'])
  const indexerKey = posInt(ints['attention.indexer.key_length'])
  const indexerKeyBytesPerToken = indexerHeads && indexerKey ? attentionLayers * indexerHeads * indexerKey * KV_TYPE_BYTES.f16 : 0

  return {
    layers,
    attentionLayers,
    kvHeadsTotal,
    keyLength,
    valueLength,
    embeddingLength: embd,
    vocabSize: posInt(g.vocabSize ?? null),
    recurrentLayers,
    recurrentStateBytes,
    experts: posInt(ints.expert_count),
    expertsUsed: posInt(ints.expert_used_count),
    slidingWindow: posInt(ints['attention.sliding_window']),
    indexerKeyBytesPerToken,
  }
}

// ---------------------------------------------------------------------------
// The terms
// ---------------------------------------------------------------------------

/** 'off', unknown or absent → f16 both; a preset → its two mappings (kv-cache.mjs). */
function kvTypePairs(kvCache) {
  if (typeof kvCache !== 'string' || !Object.hasOwn(KV_CACHE_PRESETS, kvCache)) return [{ k: 'f16', v: 'f16' }]
  const p = KV_CACHE_PRESETS[kvCache]
  return [p.upstream, p.turbo]
}

/**
 * KV bytes per token of context, summed over the attention layers, at the
 * larger of the preset's two mappings.
 *
 * @param {Geometry} geo
 * @param {string | undefined} kvCache
 */
export function kvBytesPerToken(geo, kvCache) {
  let worst = 0
  for (const { k, v } of kvTypePairs(kvCache)) {
    const bk = KV_TYPE_BYTES[k] ?? KV_TYPE_BYTES.f16
    const bv = KV_TYPE_BYTES[v] ?? KV_TYPE_BYTES.f16
    // Per layer it is kvHeads x (keyLen x bk + valueLen x bv); kvHeadsTotal
    // already sums the heads over the attention layers.
    worst = Math.max(worst, geo.kvHeadsTotal * (geo.keyLength * bk + geo.valueLength * bv))
  }
  return worst + (geo.indexerKeyBytesPerToken ?? 0)
}

/**
 * Every term of the footprint at one context size, in bytes.
 *
 * @param {{ weightsBytes: number, geometry: Geometry, ctx: number, kvCache?: string, gpu: boolean }} p
 *   gpu: false leaves out the GPU runtime's overhead (a CPU-only machine)
 */
export function estimateFootprint({ weightsBytes, geometry, ctx, kvCache, gpu, projectorBytes = 0 }) {
  const kvBytes = Math.ceil(ctx * kvBytesPerToken(geometry, kvCache))
  const recurrentBytes = geometry.recurrentLayers * geometry.recurrentStateBytes * PARALLEL_SLOTS
  // Logits for a micro-batch, f32. A file with no vocabulary count gets a
  // large one (256k), which only ever over-counts.
  const computeBytes = UBATCH * (geometry.vocabSize ?? 262144) * 4 + COMPUTE_BASE_BYTES
  const overheadBytes = gpu ? GPU_RUNTIME_BYTES : 0
  return {
    weightsBytes,
    kvBytes,
    recurrentBytes,
    computeBytes,
    overheadBytes,
    projectorBytes,
    totalBytes: weightsBytes + kvBytes + recurrentBytes + computeBytes + overheadBytes + projectorBytes,
  }
}

// ---------------------------------------------------------------------------
// The budget
// ---------------------------------------------------------------------------

/**
 * What a model may use on this machine, in bytes, from a hardware scan
 * (ipc/hardware.mjs: VRAM in MB, RAM in GB). Null when the scan says nothing
 * usable about RAM, since then no verdict can be given.
 *
 * @param {any} hw
 * @returns {{ gpuBytes: number, ramBytes: number, unified: boolean, gpuReserveBytes: number } | null}
 */
export function memoryBudget(hw) {
  const ramTotal = Number(hw?.memory?.total)
  if (!Number.isFinite(ramTotal) || ramTotal <= 0) return null
  const ramBytes = ramTotal * GiB
  const g = hw?.gpu ?? {}
  const unified = g.unifiedMemory === true
  const devices = Array.isArray(g.devices) ? g.devices.filter((d) => Number(d?.totalMb) > 0) : []
  // --fit spreads a model over every device llama-server lists; the headline
  // gpu.vram is the largest one alone. With no device list (the OS fallback
  // probe), gpu.vram is all there is, and only if the bundled engine can use
  // it, which the device list is the proof of. No list: the CPU runs it.
  let totalMb = 0
  if (unified) totalMb = Number(g.vram) || 0
  else if (devices.length) totalMb = devices.reduce((a, d) => a + Number(d.totalMb), 0)
  const gpuTotal = totalMb * MiB
  if (unified) {
    // One pool: the GPU's share of it, and everything else from the same RAM.
    const gpuBytes = Math.min(gpuTotal, ramBytes * UNIFIED_RAM_SHARE)
    return { gpuBytes, ramBytes: ramBytes * UNIFIED_RAM_SHARE, unified: true, gpuReserveBytes: 0 }
  }
  const reserve = gpuTotal > 0 ? Math.max(gpuTotal * GPU_RESERVE_SHARE, GPU_RESERVE_MIN) : 0
  return {
    gpuBytes: Math.max(0, gpuTotal - reserve),
    ramBytes: ramBytes * RAM_SHARE,
    unified: false,
    gpuReserveBytes: reserve,
  }
}

/**
 * The verdict for one total against a budget.
 *
 * @param {number} total
 * @param {{ gpuBytes: number, ramBytes: number, unified: boolean }} budget
 * @returns {'comfortable' | 'tight' | 'partial-offload' | 'wont-fit'}
 */
export function verdictFor(total, budget) {
  if (budget.unified) {
    if (total <= budget.gpuBytes * COMFORTABLE_SHARE) return 'comfortable'
    if (total <= budget.gpuBytes) return 'tight'
    // Past the GPU's share the rest runs on the CPU, from the same RAM.
    return total <= budget.ramBytes ? 'partial-offload' : 'wont-fit'
  }
  if (budget.gpuBytes <= 0) {
    // CPU only: RAM is the whole budget.
    if (total <= budget.ramBytes * COMFORTABLE_SHARE) return 'comfortable'
    return total <= budget.ramBytes ? 'tight' : 'wont-fit'
  }
  if (total <= budget.gpuBytes * COMFORTABLE_SHARE) return 'comfortable'
  if (total <= budget.gpuBytes) return 'tight'
  return total - budget.gpuBytes <= budget.ramBytes ? 'partial-offload' : 'wont-fit'
}

const onGpu = (v) => v === 'comfortable' || v === 'tight'

// ---------------------------------------------------------------------------
// Measured: llama.cpp's own numbers (fit-probe.mjs)
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   gpuDevices: number,
 *   weightsBytes: number,
 *   coldBytes: number,
 *   denseBytes: number | null,
 *   contextBaseBytes: number,
 *   contextPerTokenBytes: number,
 *   gpuComputeBytes: number,
 *   hostComputeBytes: number,
 *   denseComputeBytes: number | null,
 *   source?: 'planner' | 'tensors',
 * }} Measured
 *   gpuDevices: GPU devices the planner listed (0: it ran on the CPU alone,
 *   and weightsBytes is 0, coldBytes every weight);
 *   denseBytes / denseComputeBytes: MoE only, the GPU side with every expert
 *   in RAM; null for a dense model;
 *   source: 'planner' (fit-probe.mjs, the default) or 'tensors' (from the
 *   header's tensor list, tensorMeasured() below)
 */

/** Whether a value is a usable Measured. */
export function isMeasured(m) {
  if (!m || typeof m !== 'object') return false
  const n = (v) => Number.isFinite(v) && v >= 0
  return Number.isInteger(m.gpuDevices) && m.gpuDevices >= 0 &&
    n(m.weightsBytes) && n(m.coldBytes) && n(m.contextBaseBytes) && n(m.contextPerTokenBytes) &&
    n(m.gpuComputeBytes) && n(m.hostComputeBytes) &&
    (m.denseBytes === null || n(m.denseBytes)) && (m.denseComputeBytes === null || n(m.denseComputeBytes)) &&
    m.weightsBytes + m.coldBytes > 0
}

/**
 * Every term at one context size, from llama.cpp's numbers. Same fields as
 * estimateFootprint, plus:
 *   gpuNeedBytes    the GPU side with every layer offloaded
 *   denseNeedBytes  (MoE) the GPU side with every expert in RAM, else null
 *   expertBytes     (MoE) what moves to RAM in that case, else 0
 *   coldBytes       the CPU-kept tables
 *
 * @param {Measured} m
 * @param {number} ctx
 * @param {boolean} gpu false leaves out the GPU runtime's overhead
 */
export function measuredFootprint(m, ctx, gpu, projectorBytes = 0) {
  const kvBytes = Math.ceil(ctx * m.contextPerTokenBytes)
  const recurrentBytes = m.contextBaseBytes
  const overheadBytes = gpu ? GPU_RUNTIME_BYTES : 0
  const context = kvBytes + recurrentBytes
  const gpuNeedBytes = m.weightsBytes + context + m.gpuComputeBytes + overheadBytes + projectorBytes
  const moe = m.denseBytes !== null && m.denseComputeBytes !== null && m.denseBytes < m.weightsBytes
  return {
    weightsBytes: m.weightsBytes,
    coldBytes: m.coldBytes,
    kvBytes,
    recurrentBytes,
    computeBytes: m.gpuComputeBytes + m.hostComputeBytes,
    overheadBytes,
    projectorBytes,
    totalBytes: m.weightsBytes + m.coldBytes + context + m.gpuComputeBytes + m.hostComputeBytes + overheadBytes + projectorBytes,
    gpuNeedBytes,
    denseNeedBytes: moe ? m.denseBytes + context + m.denseComputeBytes + overheadBytes + projectorBytes : null,
    expertBytes: moe ? m.weightsBytes - m.denseBytes : 0,
  }
}

/**
 * The verdict for a measured footprint. The cold tables count against RAM
 * only when the file is not memory-mapped (noMmap): mapped, they are read from
 * the file a few rows a token. 'experts-offload': a mixture of experts whose
 * dense part and context fit the GPU, with the experts that do not fit there
 * in RAM (llama-server's --fit fills the GPU with experts first, then RAM).
 *
 * @param {ReturnType<typeof measuredFootprint>} f
 * @param {{ gpuBytes: number, ramBytes: number, unified: boolean }} budget
 * @param {{ mmap: boolean, gpuDevices: number }} o
 */
export function measuredVerdict(f, budget, { mmap, gpuDevices }) {
  const coldInRam = mmap ? 0 : f.coldBytes
  if (gpuDevices === 0 || budget.gpuBytes <= 0) {
    // The CPU runs it. With no GPU split, cold is every weight, all of it read.
    const total = f.coldBytes + f.weightsBytes + f.kvBytes + f.recurrentBytes + f.computeBytes + f.projectorBytes
    if (total <= budget.ramBytes * COMFORTABLE_SHARE) return 'comfortable'
    return total <= budget.ramBytes ? 'tight' : 'wont-fit'
  }
  const need = f.gpuNeedBytes
  if (budget.unified) {
    if (need + coldInRam <= budget.gpuBytes * COMFORTABLE_SHARE) return 'comfortable'
    if (need + coldInRam <= budget.gpuBytes) return 'tight'
    return need + coldInRam <= budget.ramBytes ? (f.denseNeedBytes !== null && f.denseNeedBytes <= budget.gpuBytes ? 'experts-offload' : 'partial-offload') : 'wont-fit'
  }
  const ramLeft = budget.ramBytes - coldInRam
  if (ramLeft < 0) return 'wont-fit'
  if (need <= budget.gpuBytes * COMFORTABLE_SHARE) return 'comfortable'
  if (need <= budget.gpuBytes) return 'tight'
  if (need - budget.gpuBytes > ramLeft) return 'wont-fit'
  return f.denseNeedBytes !== null && f.denseNeedBytes <= budget.gpuBytes ? 'experts-offload' : 'partial-offload'
}

/** Cold tables at least this large get the 'tables-read-from-disk' reason. */
export const COLD_REASON_BYTES = 1 * GiB

/**
 * A Measured from a file's tensor list (gguf-tensors.mjs) instead of the
 * planner: the weight terms are where llama.cpp puts each tensor (checked
 * against the planner on b13002: Qwen4-35B-A3B and Ornith 9B to the MiB),
 * the context and compute terms are the arithmetic's. For a model that is
 * not on disk yet (hub-fit.mjs reads the header from Hugging Face), and so
 * computed for one GPU: the planner is what knows a multi-GPU split.
 *
 * @param {{ split: import('./gguf-tensors.mjs').TensorSplit, geometry: Geometry, kvCache?: string }} p
 * @returns {Measured}
 */
export function tensorMeasured({ split, geometry, kvCache }) {
  const compute = UBATCH * (geometry.vocabSize ?? 262144) * 4 + COMPUTE_BASE_BYTES
  const moe = split.expertBytes > 0
  return {
    gpuDevices: 1,
    weightsBytes: split.gpuBytes + split.expertBytes,
    coldBytes: split.coldBytes,
    denseBytes: moe ? split.gpuBytes : null,
    contextBaseBytes: geometry.recurrentLayers * geometry.recurrentStateBytes * PARALLEL_SLOTS,
    contextPerTokenBytes: kvBytesPerToken(geometry, kvCache),
    gpuComputeBytes: compute,
    hostComputeBytes: 0,
    denseComputeBytes: moe ? compute : null,
    source: 'tensors',
  }
}

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   ctx: number | null,
 *   verdict: 'comfortable' | 'tight' | 'experts-offload' | 'partial-offload' | 'wont-fit',
 *   confidence: 'measured' | 'tensors' | 'exact' | 'estimated',
 *   reasons: string[],
 *   footprint: (ReturnType<typeof estimateFootprint> & Partial<ReturnType<typeof measuredFootprint>>) | null,
 *   budget: ReturnType<typeof memoryBudget>,
 * }} FitResult
 *
 * confidence: 'measured' from llama.cpp's planner; 'tensors' from the file's
 * tensor list (where each tensor goes) with the arithmetic's context and
 * compute; 'exact' from the file's header and size (the arithmetic);
 * 'estimated' when nothing was computed.
 *
 * Reason codes:
 *   geometry-missing        the header does not say enough; nothing computed
 *   hardware-unknown        the scan says nothing about RAM; nothing computed
 *   weights-unknown         no file size; nothing computed
 *   ctx-capped-to-trained   asked for more context than the model was trained for
 *   ctx-reduced-to-fit      context lowered so the model stays on the GPU
 *   ctx-reduced-to-memory   context lowered so the model fits in GPU + RAM at all
 *   experts-offload         (measured) the dense part and the context are on
 *                           the GPU, experts that do not fit there in RAM
 *   partial-offload         some layers will run on the CPU (slower)
 *   moe-experts-offload     (arithmetic) a mixture of experts: llama-server
 *                           moves experts to the CPU first, which costs less speed
 *   moe-all-experts-resident every expert is held in memory, not only the active ones
 *   kv-dominates            the KV cache is larger than the weights
 *   no-gpu                  no GPU the bundled llama.cpp can use; the CPU runs it
 *   unified-memory          GPU and CPU share the same RAM
 *   gpu-reserve             part of the GPU is kept back for the display
 *   hybrid-attention        (arithmetic) only some layers keep a KV cache
 *   swa-counted-full        (arithmetic) sliding-window layers counted at full context (high)
 *   kv-turbo-bound          (arithmetic) a TurboQuant+ type was costed at its upper bound
 *   measured-by-llama-cpp   the numbers are llama.cpp's own (its planner)
 *   from-tensor-list        the weights are split by the file's tensor list
 *                           (where llama.cpp puts each), context by arithmetic
 *   tables-read-from-disk   (measured, tensors) a large lookup table stays in the file,
 *                           read a few rows a token, not loaded into memory
 *   compute-upper-bound     (measured) the working memory is the planner's
 *                           upper bound; llama-server uses less
 *   vision-projector        the model's paired vision projector is costed on the GPU
 *   weights-exceed-memory   even the smallest context does not fit
 */

/**
 * The context to propose for one model on one machine, with its verdict.
 *
 * Order of preference: the asked-for context on the GPU; (measured MoE) the
 * asked-for context with experts in RAM; else a smaller one on the GPU, but
 * not below GPU_FIRST_FLOOR (or the asked-for context, if that is lower); else
 * the asked-for context with layers offloaded to the CPU; else the largest
 * context that fits in GPU + RAM at all; else 'wont-fit'. Deterministic.
 *
 * Experts in RAM come before a smaller context because they cost a mixture of
 * experts little speed (only the active experts are read each token, and the
 * dense part, attention and context stay on the GPU), while a smaller context
 * costs the person what they asked for.
 *
 * @param {{ weightsBytes: number, geometry: Geometry | null, hw: any, kvCache?: string,
 *   targetCtx: number, trainedCtx?: number | null, measured?: Measured | null, mmap?: boolean }} p
 *   measured: llama.cpp's numbers for this file and cache type (fit-probe.mjs);
 *   when given, weightsBytes, geometry and kvCache are not used for the sizes.
 *   mmap: false when the profile turns memory-mapping off (cold tables then
 *   load into RAM). Default true.
 *   projectorBytes: projectorCostBytes() of the vision projector the launch
 *   will load (projector.mjs), or 0.
 * @returns {FitResult}
 */
export function fitContext({ weightsBytes, geometry, hw, kvCache, targetCtx, trainedCtx = null, measured = null, mmap = true, projectorBytes = 0 }) {
  const budget = memoryBudget(hw)
  const m = isMeasured(measured) ? measured : null
  const fromTensors = m?.source === 'tensors'
  const refuse = (reason) => ({ ctx: null, verdict: 'wont-fit', confidence: 'estimated', reasons: [reason], footprint: null, budget })
  if (!m && !geometry) return refuse('geometry-missing')
  if (!budget) return refuse('hardware-unknown')
  if (!m && !(Number.isFinite(weightsBytes) && weightsBytes > 0)) return refuse('weights-unknown')
  if (fromTensors && !geometry) return refuse('geometry-missing')
  const confidence = m ? (fromTensors ? 'tensors' : 'measured') : 'exact'

  const reasons = []
  const step = (n) => Math.max(CTX_STEP, Math.floor(n / CTX_STEP) * CTX_STEP)
  let cap = step(Math.max(MIN_CTX, Number(targetCtx) || MIN_CTX))
  if (posInt(trainedCtx) && cap > trainedCtx) {
    cap = Math.max(CTX_STEP, Math.floor(trainedCtx / CTX_STEP) * CTX_STEP)
    reasons.push('ctx-capped-to-trained')
  }
  const gpu = budget.gpuBytes > 0
  const at = m
    ? (ctx) => {
      const footprint = measuredFootprint(m, ctx, gpu && m.gpuDevices > 0, projectorBytes)
      return { ctx, footprint, verdict: measuredVerdict(footprint, budget, { mmap, gpuDevices: m.gpuDevices }) }
    }
    : (ctx) => {
      const footprint = estimateFootprint({ weightsBytes, geometry, ctx, kvCache, gpu, projectorBytes })
      return { ctx, footprint, verdict: verdictFor(footprint.totalBytes, budget) }
    }
  /** The largest ctx in [lo, hi] (CTX_STEP multiples) whose verdict passes, or null. */
  const largest = (lo, hi, pass) => {
    if (lo > hi || !pass(at(lo).verdict)) return null
    let a = lo / CTX_STEP
    let b = hi / CTX_STEP
    while (a < b) {
      const mid = Math.ceil((a + b) / 2)
      if (pass(at(mid * CTX_STEP).verdict)) a = mid
      else b = mid - 1
    }
    return at(a * CTX_STEP)
  }

  const floor = Math.min(cap, GPU_FIRST_FLOOR)
  let pick = at(cap)
  if (!onGpu(pick.verdict) && pick.verdict !== 'experts-offload' && gpu) {
    const smaller = largest(floor, cap, onGpu)
    if (smaller) {
      pick = smaller
      reasons.push('ctx-reduced-to-fit')
    }
  }
  if (pick.verdict === 'wont-fit') {
    const lowest = Math.min(cap, MIN_CTX)
    const fits = largest(lowest, cap, (v) => v !== 'wont-fit')
    if (!fits) {
      return { ctx: null, verdict: 'wont-fit', confidence, reasons: [...reasons, 'weights-exceed-memory'], footprint: at(lowest).footprint, budget }
    }
    pick = fits
    reasons.push('ctx-reduced-to-memory')
  }

  const f = pick.footprint
  if (pick.verdict === 'experts-offload') reasons.push('experts-offload')
  if (pick.verdict === 'partial-offload') {
    reasons.push('partial-offload')
    if (!m && geometry?.experts) reasons.push('moe-experts-offload')
  }
  if (!m && geometry?.experts) reasons.push('moe-all-experts-resident')
  if (f.kvBytes > f.weightsBytes + (f.coldBytes ?? 0)) reasons.push('kv-dominates')
  if (!gpu && !budget.unified) reasons.push('no-gpu')
  if (budget.unified) reasons.push('unified-memory')
  if (budget.gpuReserveBytes > 0) reasons.push('gpu-reserve')
  if (projectorBytes > 0) reasons.push('vision-projector')
  if (m) {
    reasons.push(fromTensors ? 'from-tensor-list' : 'measured-by-llama-cpp')
    if (mmap && m.gpuDevices > 0 && m.coldBytes >= COLD_REASON_BYTES) reasons.push('tables-read-from-disk')
    if (!fromTensors) {
      reasons.push('compute-upper-bound')
      return { ctx: pick.ctx, verdict: pick.verdict, confidence, reasons, footprint: f, budget }
    }
  }
  if (geometry.attentionLayers < geometry.layers) reasons.push('hybrid-attention')
  if (geometry.slidingWindow) reasons.push('swa-counted-full')
  if (kvTypePairs(kvCache).some(({ k, v }) => k.startsWith('turbo') || v.startsWith('turbo'))) {
    // Only when the turbo mapping is the one that set the size.
    const [up, turbo] = kvTypePairs(kvCache)
    const cost = (pair) => (KV_TYPE_BYTES[pair.k] * geometry.keyLength + KV_TYPE_BYTES[pair.v] * geometry.valueLength)
    if (turbo && cost(turbo) > cost(up)) reasons.push('kv-turbo-bound')
  }
  return { ctx: pick.ctx, verdict: pick.verdict, confidence, reasons, footprint: f, budget }
}
