'use strict'

// =============================================================================
// Redstart Nest — what llama-server's own log says about this run
// =============================================================================
// The live facts behind "why is it slow": how much of the model is on the GPU,
// what the context cache is made of, whether flash attention runs, how fast
// recent replies were and how full the context was for each, and the warnings
// llama.cpp prints when something falls back to a slow path. redstart_info
// shows them (installation-state.mjs), so a model answers from what this
// machine measured rather than from llama.cpp folklore.
//
// FACTS, NOT KNOBS. Nothing here suggests a llama-server flag. A finding names
// a setting the launcher has (context, Memory saving, a smaller file), the
// same words product-docs/launch-profiles.md uses. The model cannot set flags
// anyway (launch-profile-tool.mjs), and flag advice from a small model is
// where bad advice comes from.
//
// ONE PER LAUNCH. ipc/server.mjs spawnLlama makes one and feeds it every line
// beside the tokens/s parser; it stays after the process exits, so "why did it
// stop" can still be answered until the next launch.
//
// THE LINES (llama.cpp b13002, read from its source and checked against a real
// run; the level/timestamp prefix varies, so nothing is anchored at the start).
// The load lines are printed at -lv 4 only, which server-help.mjs
// resolveVerbosity adds when the binary offers it; at the default (3) only the
// reply lines and the warnings are there, and the section says less.
//   common_params_print_info: build 13002 (e339c7d31) with GNU 11.4.0 ...
//   llama_context: flash_attn            = enabled
//   llama_model_load_from_file_impl: using device CUDA0 (NVIDIA GeForce RTX 3070) (0000:01:00.0) - 7200 MiB free
//   load_tensors: offloaded 33/33 layers to GPU
//   load_tensors:        CUDA0 model buffer size =  5120.00 MiB
//   load_tensors:   CPU_Mapped model buffer size =   300.00 MiB
//   llama_kv_cache:      CUDA0 KV buffer size =  1152.00 MiB
//   llama_kv_cache: size = 1152.00 MiB ( 65536 cells,   8 layers,  4/1 seqs), K (q8_0):  576.00 MiB, V (q8_0):  576.00 MiB
//   resolve_fused_ops: Flash Attention enabled
//   resolve_fused_ops: Flash Attention not supported, set to disabled
//   sched_reserve:      CUDA0 compute buffer size =   600.00 MiB
//   sched_reserve: graph (pp bs=512, tg bs=1): nodes = 1500 / 1400, splits = 2 / 2, ...
//   srv          init: initializing, n_slots = 4, n_ctx_slot = 65536, kv_unified = 'true'
//   slot print_timing: id  0 | task 12 | prompt eval time = ... /  1200 tokens (... 950.00 tokens per second)
//   slot print_timing: id  0 | task 12 |        eval time = ... /   300 tokens (... 17.00 tokens per second)
//   slot launch_slot_: id  0 | task 12 | processing task, is_child = 0
//   slot      release: id  0 | task 12 | stop processing: n_tokens = 1500, truncated = 0
// and, with a draft head (-lv 4), its totals so far, apart from the drafting from context:
//   spec common_specu: statistics        draft-mtp: #calls(b,g,a) = ..., #gen tokens = 3315, #acc tokens = 1754, ...
// and the warnings:
//   ggml_cuda_flash_attn_ext_vec: no FlashAttention vector kernel compiled for K/V types q8_0-q4_0, converting K and V to f16 instead (slow). ...
//   ggml_backend_cuda_buffer_type_alloc_buffer: allocating 512.00 MiB on device 0: cudaMalloc failed: out of memory
//   alloc_tensor_range: failed to allocate CUDA0 buffer of size 536870912
//   common_fit_params: failed to fit params to free device memory: ...
//   request (70000 tokens) exceeds the available context size (65536 tokens), ...
//   llama_context: n_ctx_seq (131072) > n_ctx_train (40960) -- possible training context overflow
// =============================================================================

import { parseEvalTokensPerSec } from './eval-speed.mjs'

/** Replies remembered, newest last. */
export const MAX_REQUESTS = 20
/** A reply shorter than this says little about speed (start-up costs dominate). */
export const MIN_SPEED_TOKENS = 16
/** Replies this long or longer count towards `written`, the speed draft-record.mjs compares launches by. */
export const MIN_WRITTEN_REPLY = 64
/** GPU memory in use past this share of what was free at load is "nearly full". */
export const NEAR_FULL_SHARE = 0.95
/** Speed at the longest context under this share of the speed at the shortest is a slowdown worth saying. */
export const SLOWDOWN_SHARE = 0.6
/** ...when the two contexts are at least this far apart (tokens). */
export const SLOWDOWN_MIN_SPREAD = 4096
/** Graph splits past this, with every layer on one GPU, mean some operations run on the CPU. */
export const SPLITS_EXPECTED = 3

const RE = {
  build: /\bbuild:? (\d+) \(([0-9a-f]+)\)/,
  device: /using device (\S+) \((.+?)\) \(.*?\) - (\d+) MiB free/,
  offloaded: /offloaded (\d+)\/(\d+) layers to GPU/,
  modelBuf: /\s(\S+) model buffer size\s*=\s*([\d.]+) MiB/,
  kvBuf: /\s(\S+) KV buffer size\s*=\s*([\d.]+) MiB/,
  computeBuf: /\s(\S+) compute buffer size\s*=\s*([\d.]+) MiB/,
  // A hybrid model's recurrent state: context memory like the KV cache.
  rsBuf: /\s(\S+) RS buffer size\s*=\s*([\d.]+) MiB/,
  // Builds with --moe-cache-mib (moe-cache.mjs):
  //   impl:      CUDA0 MoE cache size =  4091.51 MiB for 20928.00 MiB of host experts, ...
  moeCache: /\s(\S+) MoE cache size\s*=\s*([\d.]+) MiB/,
  // A draft context (--spec-type draft-mtp, -md): its compute buffer is the
  // next one printed, and is held beside the main context's.
  //   common_speculative_init_result: creating MTP draft context against the target model '...'
  draftStart: /creating .*draft context/,
  // The vision projector: its weights ("load_hparams: model size: 857.60 MiB"),
  // the device it goes on ("mtmd_backends: using CUDA0 backend") and its compute
  // ("mtmd_context:      CUDA0 compute buffer size =   248.10 MiB").
  projSize: /load_hparams: model size:\s*([\d.]+) MiB/,
  projBackend: /mtmd_backends: using (\S+) backend/,
  projCompute: /mtmd_context:\s+(\S+) compute buffer size\s*=\s*([\d.]+) MiB/,
  kvSize: /llama_kv_cache\w*: size\s*=\s*([\d.]+) MiB \(\s*(\d+) cells,\s*(\d+) layers.*?K \((\w+)\):.*?V \((\w+)\)/,
  faConfig: /llama_context: flash_attn\s*=\s*(enabled|disabled|auto)\b/,
  faOn: /: Flash Attention enabled\b/,
  faOff: /: Flash Attention not supported, set to disabled/,
  graph: /graph(?: \(pp bs=\d+, tg bs=\d+\))?: nodes = [\d /]+, splits = (\d+)(?: \/ (\d+))?/,
  slots: /n_slots = (\d+), n_ctx_slot = (\d+)/,
  faFallback: /no FlashAttention vector kernel compiled for K\/V types (\w+)-(\w+)/,
  alloc: /cudaMalloc failed|failed to allocate \S+ buffer of size|ErrorOutOfDeviceMemory|out of memory/i,
  fitFailed: /failed to fit params to free device memory/,
  ctxExceeded: /exceeds the available context size/,
  ctxTrain: /possible training context overflow/,
  slotCapped: /slot context \((\d+)\) exceeds the training context of the model \((\d+)\) - capping/,
  task: /\btask (\d+)\b/,
  promptTiming: /prompt eval time\s*=\s*[\d.]+ ms \/\s*(\d+) tokens.*?([\d.]+) tokens per second/,
  evalCount: /(?<!prompt )eval time\s*=\s*[\d.]+ ms \/\s*(\d+) (?:tokens|runs)/,
  started: /launch_slot_: id\s+\d+ \| task (\d+) \| processing task/,
  draftHead: /statistics\s+draft-mtp:.*?#gen tokens\s*=\s*(\d+), #acc tokens\s*=\s*(\d+)/,
  stop: /stop processing: n_tokens = (\d+), truncated = (\d)/,
}

const EVENTS = ['faFallback', 'alloc', 'fitFailed', 'ctxExceeded', 'ctxTrain']

/**
 * A fresh record for one launch. `observe` takes every line llama-server
 * prints; `snapshot` is a plain copy for the readers. Never throws.
 *
 * @param {{ now?: () => number }} [opts]
 */
export function createRunDiagnostics({ now = Date.now } = {}) {
  const s = {
    startedAt: now(),
    build: null,
    devices: [],
    layers: null,
    // compute: the main context's (the largest it reserved); draft: a draft
    // context's; projector: the vision projector's weights and compute;
    // moeCache: the GPU expert cache. MiB by buffer name.
    buffers: { model: {}, kv: {}, compute: {}, draft: {}, projector: {}, moeCache: {} },
    kv: null,
    flashAttn: null,
    splits: null,
    slots: null,
    faFallbackTypes: null,
    slotCapped: null,
    events: Object.fromEntries(EVENTS.map((e) => [e, 0])),
    requests: [],
    // Every reply of this launch that ran alone: two at once each look slow.
    written: { tokens: 0, ms: 0 },
    // The model's own draft head (MTP): tokens it guessed, and how many were kept.
    draftHead: null,
  }
  // Tasks in a slot now, and those that shared the GPU with another.
  const active = new Set()
  const shared = new Set()
  /** @type {Map<string, object>} task id → its reply */
  const byTask = new Map()
  // A draft context was just created: its compute line comes next.
  let draftPending = false
  // The projector's weights, until the line naming its device.
  let projectorMib = 0
  const add = (kind, name, mib) => { s.buffers[kind][name] = (s.buffers[kind][name] ?? 0) + mib }

  const replyFor = (line, create) => {
    const id = RE.task.exec(line)?.[1] ?? null
    if (id !== null && byTask.has(id)) return byTask.get(id)
    // Older builds print no task id: the line belongs to the latest reply.
    if (!create) return id === null ? (s.requests.at(-1) ?? null) : null
    const r = { promptTokens: null, promptTps: null, genTokens: null, genTps: null, contextTokens: null, truncated: false, at: now() }
    s.requests.push(r)
    if (id !== null) byTask.set(id, r)
    if (s.requests.length > MAX_REQUESTS) {
      const gone = s.requests.shift()
      for (const [k, v] of byTask) if (v === gone) byTask.delete(k)
    }
    return r
  }

  function observe(line) {
    if (typeof line !== 'string' || !line) return
    try {
      let m
      if ((m = RE.promptTiming.exec(line))) {
        const r = replyFor(line, true)
        r.promptTokens = +m[1]
        r.promptTps = +m[2]
        return
      }
      const tps = parseEvalTokensPerSec(line)
      if (tps !== null) {
        const r = replyFor(line, false) ?? replyFor(line, true)
        r.genTps = tps
        const c = RE.evalCount.exec(line)
        if (c) r.genTokens = +c[1]
        if (r.genTokens >= MIN_WRITTEN_REPLY && tps > 0 && !shared.has(RE.task.exec(line)?.[1])) {
          s.written.tokens += r.genTokens
          s.written.ms += (r.genTokens / tps) * 1000
        }
        return
      }
      if ((m = RE.started.exec(line))) {
        active.add(m[1])
        if (active.size > 1) for (const id of active) shared.add(id)
        return
      }
      if ((m = RE.draftHead.exec(line))) { s.draftHead = { drafted: +m[1], kept: +m[2] }; return }
      if ((m = RE.stop.exec(line))) {
        const id = RE.task.exec(line)?.[1]
        active.delete(id)
        shared.delete(id)
        const r = replyFor(line, false)
        if (r) {
          r.contextTokens = +m[1]
          r.truncated = m[2] === '1'
        }
        return
      }
      if ((m = RE.build.exec(line))) { s.build = { number: +m[1], commit: m[2] }; return }
      if ((m = RE.device.exec(line))) {
        if (!s.devices.some((d) => d.id === m[1])) s.devices.push({ id: m[1], name: m[2], freeMb: +m[3] })
        return
      }
      if ((m = RE.offloaded.exec(line))) { s.layers = { gpu: +m[1], total: +m[2] }; return }
      if ((m = RE.modelBuf.exec(line))) { s.buffers.model[m[1]] = (s.buffers.model[m[1]] ?? 0) + +m[2]; return }
      if ((m = RE.kvBuf.exec(line))) { s.buffers.kv[m[1]] = (s.buffers.kv[m[1]] ?? 0) + +m[2]; return }
      if ((m = RE.kvSize.exec(line))) {
        // A hybrid or sliding-window model prints one per cache; the types are the same.
        s.kv = { mib: (s.kv?.mib ?? 0) + +m[1], cells: Math.max(s.kv?.cells ?? 0, +m[2]), k: m[4], v: m[5] }
        return
      }
      if ((m = RE.rsBuf.exec(line))) { add('kv', m[1], +m[2]); return }
      if ((m = RE.moeCache.exec(line))) { add('moeCache', m[1], +m[2]); return }
      if (RE.draftStart.test(line)) { draftPending = true; return }
      if ((m = RE.projSize.exec(line))) { projectorMib = +m[1]; return }
      if ((m = RE.projBackend.exec(line))) {
        if (projectorMib > 0) add('projector', m[1], projectorMib)
        projectorMib = 0
        return
      }
      if ((m = RE.projCompute.exec(line))) { add('projector', m[1], +m[2]); return }
      if ((m = RE.computeBuf.exec(line))) {
        if (draftPending) {
          // The draft context prints its own buffers on the same devices.
          s.buffers.draft[m[1]] = +m[2]
          if (gpuDeviceOf(m[1])) draftPending = false
        } else {
          // Re-reserved during the run (the same context): the largest counts.
          s.buffers.compute[m[1]] = Math.max(s.buffers.compute[m[1]] ?? 0, +m[2])
        }
        return
      }
      if ((m = RE.faConfig.exec(line))) {
        // What was asked; resolve_fused_ops may still turn an 'auto' off.
        if (m[1] !== 'auto' && s.flashAttn !== 'off-unsupported') s.flashAttn = m[1] === 'enabled' ? 'on' : 'off'
        return
      }
      if (RE.faOn.test(line)) { s.flashAttn = 'on'; return }
      if (RE.faOff.test(line)) { s.flashAttn = 'off-unsupported'; return }
      if ((m = RE.graph.exec(line))) { s.splits = { pp: +m[1], tg: m[2] !== undefined ? +m[2] : +m[1] }; return }
      if ((m = RE.slots.exec(line))) { s.slots = { n: +m[1], ctxPerSlot: +m[2] }; return }
      if ((m = RE.faFallback.exec(line))) {
        s.events.faFallback++
        s.faFallbackTypes = { k: m[1], v: m[2] }
        return
      }
      if (RE.fitFailed.test(line)) { s.events.fitFailed++; return }
      if (RE.ctxExceeded.test(line)) { s.events.ctxExceeded++; return }
      if ((m = RE.slotCapped.exec(line))) { s.slotCapped = { asked: +m[1], trained: +m[2] }; return }
      if (RE.ctxTrain.test(line)) { s.events.ctxTrain++; return }
      if (RE.alloc.test(line)) { s.events.alloc++; return }
    } catch { /* a line that breaks a pattern is just not counted */ }
  }

  return { observe, snapshot: () => structuredClone(s) }
}

// ---------------------------------------------------------------------------
// Reading a snapshot (pure)
// ---------------------------------------------------------------------------

const median = (xs) => {
  if (!xs.length) return null
  const a = [...xs].sort((x, y) => x - y)
  const mid = Math.floor(a.length / 2)
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2
}
const n0 = (x) => Math.round(x).toLocaleString('en-US')
const n1 = (x) => (Math.round(x * 10) / 10).toFixed(1)
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0)
// A GPU buffer is named after its device (CUDA0, Vulkan0, ROCm0, MTL0, MTL0_Mapped);
// everything else is the CPU's: CPU, CPU_Mapped, CUDA_Host, and repacked CPU
// weights (AMX, CPU_REPACK).
const GPU_BUFFER = /^(CUDA|ROCm|HIP|Vulkan|MTL|Metal|SYCL|CANN|OpenCL|MUSA)\d*(_Mapped)?$/i
const gpuDeviceOf = (name) => (GPU_BUFFER.test(name) ? name.replace(/_Mapped$/i, '') : null)
const isHostBuffer = (name) => gpuDeviceOf(name) === null

/**
 * MiB on each GPU device by kind, from the buffer lines: model, kv, compute
 * (a draft context's included), and projector / moeCache only where there is
 * one. Pure.
 */
export function gpuUse(snap) {
  const out = {}
  const into = { model: 'model', kv: 'kv', compute: 'compute', draft: 'compute', projector: 'projector', moeCache: 'moeCache' }
  for (const [kind, key] of Object.entries(into)) {
    for (const [name, mib] of Object.entries(snap.buffers?.[kind] ?? {})) {
      const dev = gpuDeviceOf(name)
      if (!dev) continue
      out[dev] ??= { model: 0, kv: 0, compute: 0 }
      out[dev][key] = (out[dev][key] ?? 0) + mib
    }
  }
  return out
}

/** Everything gpuUse() counts on one device, in MiB. */
export function gpuTotal(u) {
  return u.model + u.kv + u.compute + (u.projector ?? 0) + (u.moeCache ?? 0)
}

/** Replies with enough tokens to say something about speed. */
function timedReplies(snap) {
  return (snap.requests ?? []).filter((r) => Number.isFinite(r.genTps) && (r.genTokens ?? MIN_SPEED_TOKENS) >= MIN_SPEED_TOKENS)
}

/** Speed figures: median generation and prompt reading, and the slowdown with context if any. Pure. */
export function speedSummary(snap) {
  const replies = timedReplies(snap)
  const gen = replies.map((r) => r.genTps)
  const prompt = (snap.requests ?? []).filter((r) => Number.isFinite(r.promptTps) && (r.promptTokens ?? 0) >= 64).map((r) => r.promptTps)
  let slowdown = null
  const withCtx = replies.filter((r) => Number.isFinite(r.contextTokens)).sort((a, b) => a.contextTokens - b.contextTokens)
  if (withCtx.length >= 2) {
    const lo = withCtx[0]
    const hi = withCtx.at(-1)
    if (hi.contextTokens - lo.contextTokens >= SLOWDOWN_MIN_SPREAD && hi.genTps < lo.genTps * SLOWDOWN_SHARE) {
      slowdown = { fromTps: lo.genTps, atTokens: lo.contextTokens, toTps: hi.genTps, toTokens: hi.contextTokens }
    }
  }
  return {
    replies: replies.length,
    genMedian: median(gen),
    genMin: gen.length ? Math.min(...gen) : null,
    genMax: gen.length ? Math.max(...gen) : null,
    promptMedian: median(prompt),
    slowdown,
  }
}

/**
 * What is worth saying about a run, most important first. Each finding has a
 * short form for the always-shown summary and a full sentence for the
 * diagnostics section. Pure.
 *
 * @param {object} snap a snapshot
 * @param {{ platform?: string }} [opts]
 * @returns {{ level: 'warn' | 'info', code: string, short: string, text: string }[]}
 */
export function findings(snap, { platform = process.platform } = {}) {
  if (!snap) return []
  const out = []
  const warn = (code, short, text) => out.push({ level: 'warn', code, short, text })
  const info = (code, short, text) => out.push({ level: 'info', code, short, text })
  const ev = snap.events ?? {}
  const gpuDevices = snap.devices ?? []
  const use = gpuUse(snap)

  if (ev.alloc > 0) {
    warn('gpu-out-of-memory', 'the GPU ran out of memory',
      `The GPU ran out of memory${ev.alloc > 1 ? ` (${ev.alloc} times)` : ''} since the model started. A shorter context, more memory saving or a smaller file needs less; closing other programs that use the GPU frees some.`)
  }
  if (ev.fitFailed > 0) {
    warn('fit-failed', 'llama-server could not fit the model in free GPU memory',
      'When it started, llama-server could not work out a way to fit the model in the GPU memory that was free, so it used its defaults. A shorter context or a smaller file usually fixes this.')
  }
  if (ev.faFallback > 0) {
    const t = snap.faFallbackTypes
    warn('kv-pair-slow', 'the context cache uses a slow path on this GPU',
      `This llama.cpp build has no fast GPU code for the context cache's types${t ? ` (K ${t.k}, V ${t.v})` : ''}, so it converts the whole cache on every token. That gets slower the longer the conversation is. Memory saving Light or Maximum uses one type for both and avoids it.`)
  }
  if (snap.flashAttn === 'off-unsupported') {
    warn('flash-attention-off', 'flash attention is off',
      'llama.cpp turned flash attention off because the GPU cannot run it for this model with these settings. Long conversations then use more memory and run slower.')
  }
  const L = snap.layers
  if (L && gpuDevices.length && L.gpu < L.total) {
    const cpu = L.total - L.gpu
    warn('partial-offload', L.gpu === 0 ? 'no layers are on the GPU' : `${cpu} of ${L.total} layers run on the CPU`,
      L.gpu === 0
        ? 'None of the model\'s layers are on the GPU: the CPU runs all of it, which is much slower. A shorter context, more memory saving or a smaller file may let it onto the GPU.'
        : `${L.gpu} of ${L.total} layers are on the GPU; the other ${cpu} run on the CPU. That is usually the main reason replies are slow. A shorter context, more memory saving or a smaller file puts more of it on the GPU.`)
  }
  for (const d of gpuDevices) {
    const u = use[d.id]
    if (!u || !(d.freeMb > 0)) continue
    const used = gpuTotal(u)
    if (used > d.freeMb * NEAR_FULL_SHARE) {
      const spill = platform === 'win32' && /^CUDA/i.test(d.id)
        ? ' On Windows the NVIDIA driver can then borrow system RAM ("shared GPU memory"), which is much slower without any error.'
        : ''
      // The expert cache is not a launcher setting: it comes from the
      // profile's extra flags, where `auto` sizes it to fit (moe-cache.mjs).
      const cache = u.moeCache ? ` ${n0(u.moeCache)} MiB of that is the expert cache from the profile's extra flags; a smaller one, or auto, leaves room too.` : ''
      warn('gpu-nearly-full', `${d.id} is nearly full`,
        `The model uses ${n0(used)} MiB of the ${n0(d.freeMb)} MiB that was free on ${d.name} when it started.${spill} A shorter context leaves room.${cache}`)
    }
  }
  if (ev.ctxExceeded > 0) {
    warn('context-exceeded', 'a conversation was longer than the context',
      `${ev.ctxExceeded} request${ev.ctxExceeded === 1 ? ' was' : 's were'} longer than the context${snap.slots ? ` (${n0(snap.slots.ctxPerSlot)} tokens per conversation)` : ''} and refused. A larger context in the profile, or a new conversation, fixes it.`)
  }
  if (snap.slotCapped) {
    info('context-capped-to-trained', 'the context was capped to what the model was trained for',
      `The profile asks for ${n0(snap.slotCapped.asked)} tokens per conversation, but the model was trained for ${n0(snap.slotCapped.trained)}, so llama-server holds each conversation to ${n0(snap.slotCapped.trained)}. A smaller context in the profile frees that memory.`)
  } else if (ev.ctxTrain > 0) {
    warn('context-over-trained', 'the context is larger than the model was trained for',
      'The context is set larger than the model was trained for; answers may get worse near the end of long conversations.')
  }
  const truncated = (snap.requests ?? []).filter((r) => r.truncated).length
  if (truncated) {
    info('replies-truncated', 'replies were cut off by the context',
      `${truncated} recent repl${truncated === 1 ? 'y was' : 'ies were'} cut off because the conversation filled the context.`)
  }
  const sp = speedSummary(snap)
  if (sp.slowdown) {
    const s = sp.slowdown
    warn('slows-with-context', 'replies slow down as the conversation grows',
      `Replies slowed from ${n1(s.fromTps)} tokens/s with ${n0(s.atTokens)} tokens of conversation to ${n1(s.toTps)} tokens/s with ${n0(s.toTokens)}.`)
  }
  if (snap.splits && L && L.gpu >= L.total && gpuDevices.length === 1 && snap.splits.tg > SPLITS_EXPECTED) {
    info('cpu-fallback-ops', 'some steps run on the CPU',
      `Every layer is on the GPU, but llama.cpp splits each step into ${snap.splits.tg} parts between the GPU and the CPU: some of the operations this model needs probably have no GPU version in this build.`)
  }
  const hostModel = Object.entries(snap.buffers?.model ?? {}).filter(([n]) => isHostBuffer(n) && !/Mapped/i.test(n)).reduce((a, [, v]) => a + v, 0)
  if (L && L.gpu >= L.total && gpuDevices.length && hostModel >= 1024) {
    info('model-in-ram', 'part of the model is in RAM',
      `Every layer is on the GPU, but ${n0(hostModel)} MiB of the model stays in RAM (for example the experts of a mixture-of-experts model that do not fit the GPU).`)
  }
  return out
}

/**
 * The diagnostics block for redstart_info, or a line saying there is none.
 * `detail` (administrators) adds the reply-by-reply list. Pure.
 *
 * @param {object | null} snap
 * @param {{ running: boolean, detail?: boolean, now?: number, platform?: string }} opts
 */
export function formatDiagnostics(snap, { running, detail = false, now = Date.now(), platform = process.platform }) {
  if (!snap) return running ? 'Diagnostics: none yet for this run.' : 'Diagnostics: no model has run since Nest started, so nothing has been measured.'
  const mins = Math.max(0, Math.round((now - snap.startedAt) / 60000))
  const out = [`Diagnostics, from llama-server's own log ${running ? `since the model started ${mins} min ago` : '(the last run, which has stopped)'}:`]
  if (snap.build) out.push(`- llama.cpp build b${snap.build.number}`)
  const sp = speedSummary(snap)
  if (sp.replies) {
    out.push(`- Writing speed: ${n1(sp.genMedian)} tokens/s typical over the last ${sp.replies} repl${sp.replies === 1 ? 'y' : 'ies'}${sp.replies > 1 ? ` (from ${n1(sp.genMin)} to ${n1(sp.genMax)})` : ''}`)
  } else {
    out.push('- Writing speed: no replies long enough to measure yet')
  }
  if (sp.promptMedian !== null) out.push(`- Reading speed (the prompt and conversation so far): ${n0(sp.promptMedian)} tokens/s typical`)
  if (snap.draftHead?.drafted > 0) out.push(`- Draft head (MTP): ${Math.round((snap.draftHead.kept / snap.draftHead.drafted) * 100)}% of its guesses were kept`)
  const L = snap.layers
  // A CPU-only build still prints "offloaded N/N layers to GPU"; the devices say whether there is one.
  if (!(snap.devices ?? []).length) out.push(L || snap.kv ? '- GPU: none in use; the CPU runs the model' : '- GPU: not reported (this llama-server prints its load details only at a higher log level)')
  else if (L) out.push(`- Layers on the GPU: ${L.gpu} of ${L.total}${L.gpu >= L.total ? ' (all of it)' : ''}`)
  const use = gpuUse(snap)
  for (const d of snap.devices ?? []) {
    const u = use[d.id]
    const extra = u ? `${u.projector ? `, vision ${n0(u.projector)}` : ''}${u.moeCache ? `, expert cache ${n0(u.moeCache)}` : ''}` : ''
    const parts = u ? `; the model uses ${n0(gpuTotal(u))} MiB of it (weights ${n0(u.model)}, context cache ${n0(u.kv)}, working memory ${n0(u.compute)}${extra})` : ''
    out.push(`- ${d.id} (${d.name}): ${n0(d.freeMb)} MiB free when the model started${parts}`)
  }
  const hostModel = Object.entries(snap.buffers?.model ?? {}).filter(([n]) => isHostBuffer(n)).reduce((a, [, v]) => a + v, 0)
  const hostKv = Object.entries(snap.buffers?.kv ?? {}).filter(([n]) => isHostBuffer(n)).reduce((a, [, v]) => a + v, 0)
  if (hostModel + hostKv >= 1) out.push(`- In RAM: weights ${n0(hostModel)} MiB${hostKv ? `, context cache ${n0(hostKv)} MiB` : ''} (memory-mapped weights are read from the file as needed)`)
  if (snap.kv) {
    const slots = snap.slots && snap.slots.n > 1 ? `, shared by up to ${snap.slots.n} conversations at once (each up to ${n0(snap.slots.ctxPerSlot)} tokens)` : ''
    out.push(`- Context cache: ${n0(snap.kv.cells)} tokens, K ${snap.kv.k} / V ${snap.kv.v}, ${n0(snap.kv.mib)} MiB${slots}`)
  }
  if (snap.flashAttn) out.push(`- Flash attention: ${({ on: 'on', off: 'off (set off)', 'off-unsupported': 'off (not supported here)' })[snap.flashAttn]}`)
  if (snap.splits) out.push(`- Each step is split into ${snap.splits.tg} part${snap.splits.tg === 1 ? '' : 's'} between devices`)
  if (detail) {
    const recent = (snap.requests ?? []).filter((r) => Number.isFinite(r.genTps)).slice(-5)
    if (recent.length) {
      out.push('- Recent replies, newest last:')
      for (const r of recent) {
        const ctx = Number.isFinite(r.contextTokens) ? `${n0(r.contextTokens)} tokens in the conversation` : 'conversation length unknown'
        out.push(`  - ${ctx}: read ${r.promptTokens ?? '?'} new tokens${Number.isFinite(r.promptTps) ? ` at ${n0(r.promptTps)}/s` : ''}, wrote ${r.genTokens ?? '?'} at ${n1(r.genTps)}/s${r.truncated ? ' (cut off)' : ''}`)
      }
    }
  }
  const f = findings(snap, { platform })
  if (f.length) {
    out.push('Findings:')
    for (const x of f) out.push(`- ${x.level === 'warn' ? 'Problem' : 'Note'}: ${x.text}`)
  } else if (sp.replies) {
    out.push('Findings: nothing in the log points to a slow path.')
  }
  return out.join('\n')
}
