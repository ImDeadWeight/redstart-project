// =============================================================================
// Tests for daemon/server-diagnostics.mjs — what llama-server's own log says
// about a run (layers on the GPU, memory, the context cache, flash attention,
// reply speeds), and the findings redstart_info shows from it.
//
// The lines are in the format llama.cpp b13002 prints them at default
// verbosity, taken from its source (the format strings in llama.cpp,
// llama-model.cpp, llama-kv-cache.cpp, llama-context.cpp, server-context.cpp,
// ggml-cuda/fattn.cu and ggml-cuda.cu), with the level/timestamp prefix
// llama-server adds.
//
// Run:  node scripts/test-server-diagnostics.mjs
// =============================================================================

const dx = await import('../daemon/server-diagnostics.mjs')

const results = []
function test(name, fn) {
  try {
    fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}`)
  } catch (err) {
    results.push({ name, pass: false })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}
function eq(a, b, message) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${message}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`)
}
function assert(cond, message) {
  if (!cond) throw new Error(message)
}

const P = '0.01.234.567 I '
const LOAD_3070 = [
  'build: 13002 (5f3a9c1) with MSVC 19.44.35215.0 for Windows AMD64',
  `${P}llama_model_load_from_file_impl: using device CUDA0 (NVIDIA GeForce RTX 3070) (0000:01:00.0) - 7322 MiB free`,
  `${P}load_tensors: offloading output layer to GPU`,
  `${P}load_tensors: offloading 32 repeating layers to GPU`,
  `${P}load_tensors: offloaded 33/33 layers to GPU`,
  `${P}load_tensors:        CUDA0 model buffer size =  5120.00 MiB`,
  `${P}load_tensors:   CPU_Mapped model buffer size =   333.00 MiB`,
  `${P}llama_kv_cache:      CUDA0 KV buffer size =   680.00 MiB`,
  `${P}llama_kv_cache: size =  680.00 MiB ( 65536 cells,   8 layers,  4/1 seqs), K (q8_0):  340.00 MiB, V (q4_0):  340.00 MiB`,
  `${P}resolve_fused_ops: Flash Attention enabled`,
  `${P}sched_reserve:      CUDA0 compute buffer size =   520.00 MiB`,
  `${P}sched_reserve:  CUDA_Host compute buffer size =   136.00 MiB`,
  `${P}sched_reserve: graph (pp bs=512, tg bs=1): nodes = 1544 / 1418, splits = 2 / 2, input objects = 5, input tensors = 7`,
  `${P}srv          init: initializing, n_slots = 4, n_ctx_slot = 65536, kv_unified = 'true'`,
]
const reply = (task, promptTokens, promptTps, genTokens, genTps, ctx) => [
  `${P}slot print_timing: id  0 | task ${task} | prompt eval time =    1200.00 ms / ${String(promptTokens).padStart(5)} tokens (    1.00 ms per token, ${promptTps.toFixed(2).padStart(8)} tokens per second)`,
  `${P}slot print_timing: id  0 | task ${task} |        eval time =    9000.00 ms / ${String(genTokens).padStart(5)} tokens (   50.00 ms per token, ${genTps.toFixed(2).padStart(8)} tokens per second)`,
  `${P}slot print_timing: id  0 | task ${task} |       total time =   10200.00 ms / ${String(promptTokens + genTokens).padStart(5)} tokens`,
  `${P}slot      release: id  0 | task ${task} | stop processing: n_tokens = ${ctx}, truncated = 0`,
]
const FA_FALLBACK = `${P}ggml_cuda_flash_attn_ext_vec: no FlashAttention vector kernel compiled for K/V types q8_0-q4_0, converting K and V to f16 instead (slow). Add "q8_0-q4_0" to GGML_CUDA_FA_QUANTS to compile it.`

// From a real run of the b13002 CPU build at -lv 4 (a tiny generated model,
// 2026-12-14): the lines whose format differs from the source's plain reading.
const REAL_CPU = [
  '0.00.015.370 I cmn  common_param: common_params_print_info: build 13002 (e339c7d31) with GNU 11.4.0 for Linux x86_64',
  '0.00.082.383 I load_tensors: offloaded 3/3 layers to GPU',
  '0.00.082.385 I load_tensors:          AMX model buffer size =     8.38 MiB',
  '0.00.082.385 I load_tensors:   CPU_Mapped model buffer size =     7.81 MiB',
  '0.00.087.771 I llama_init_from_model: enabling flash_attn since it is required for quantized V cache',
  '0.00.087.808 I llama_context: flash_attn            = enabled',
  '0.00.088.527 I llama_kv_cache:        CPU KV buffer size =     0.81 MiB',
  '0.00.088.541 I llama_kv_cache: size =    0.81 MiB (  4096 cells,   2 layers,  4/1 seqs), K (q8_0):    0.53 MiB, V (q4_0):    0.28 MiB',
  '0.00.088.891 I resolve_fused_ops: Flash Attention over K/V rows enabled',
  '0.00.089.371 I sched_reserve:        CPU compute buffer size =     6.33 MiB',
  '0.00.089.384 I sched_reserve: graph: nodes = 71, splits = 1, input objects = 4, input tensors = 9',
  '0.00.091.905 I srv    load_model: initializing, n_slots = 4, n_ctx_slot = 4096, kv_unified = \'true\'',
  '0.01.098.355 I slot print_timing: id  0 | task 0 | prompt eval time =      27.35 ms /   602 tokens (    0.05 ms per token, 22009.36 tokens per second)',
  '0.01.098.390 I slot print_timing: id  0 | task 0 |        eval time =      30.98 ms /    64 tokens (    0.49 ms per token,  2033.31 tokens per second)',
  '0.01.098.533 I slot      release: id  0 | task 0 | stop processing: n_tokens = 665, truncated = 0',
]

const run = (lines, t0 = 1_000_000) => {
  let t = t0
  const d = dx.createRunDiagnostics({ now: () => t })
  for (const l of lines) d.observe(l)
  return { d, at: (x) => { t = x } }
}

console.log('\n-- reading the log --')

test('load lines: build, device, layers, buffers, cache, flash attention, splits, slots', () => {
  const s = run(LOAD_3070).d.snapshot()
  eq(s.build, { number: 13002, commit: '5f3a9c1' }, 'build')
  eq(s.devices, [{ id: 'CUDA0', name: 'NVIDIA GeForce RTX 3070', freeMb: 7322 }], 'devices')
  eq(s.layers, { gpu: 33, total: 33 }, 'layers')
  eq(s.buffers.model, { CUDA0: 5120, CPU_Mapped: 333 }, 'model buffers')
  eq(s.buffers.kv, { CUDA0: 680 }, 'kv buffers')
  eq(s.buffers.compute, { CUDA0: 520, CUDA_Host: 136 }, 'compute buffers')
  eq(s.kv, { mib: 680, cells: 65536, k: 'q8_0', v: 'q4_0' }, 'kv')
  eq(s.flashAttn, 'on', 'flash attention')
  eq(s.splits, { pp: 2, tg: 2 }, 'splits')
  eq(s.slots, { n: 4, ctxPerSlot: 65536 }, 'slots')
  eq(dx.gpuUse(s), { CUDA0: { model: 5120, kv: 680, compute: 520 } }, 'GPU use leaves CPU and host buffers out')
})

test('a hybrid model prints one cache line per cache: sizes add up, the types are kept', () => {
  const s = run([
    `${P}llama_kv_cache: size =  100.00 MiB (  8192 cells,   4 layers,  1/1 seqs), K (q8_0):   50.00 MiB, V (q8_0):   50.00 MiB`,
    `${P}llama_kv_cache_iswa: size =   20.00 MiB (  1024 cells,  12 layers,  1/1 seqs), K (q8_0):   10.00 MiB, V (q8_0):   10.00 MiB`,
  ]).d.snapshot()
  eq(s.kv, { mib: 120, cells: 8192, k: 'q8_0', v: 'q8_0' }, 'kv')
})

test('replies pair by task id: prompt, writing speed and the conversation length', () => {
  const s = run([...LOAD_3070, ...reply(7, 1200, 950, 300, 17, 1500), ...reply(9, 80, 400, 120, 16.5, 1700)]).d.snapshot()
  eq(s.requests.map((r) => [r.promptTokens, r.promptTps, r.genTokens, r.genTps, r.contextTokens, r.truncated]),
    [[1200, 950, 300, 17, 1500, false], [80, 400, 120, 16.5, 1700, false]], 'requests')
})

test('two slots interleaved still pair by task id', () => {
  const a = reply(1, 100, 500, 200, 40, 300)
  const b = reply(2, 900, 800, 50, 20, 950)
  const s = run([a[0], b[0], b[1], a[1], a[3], b[3]]).d.snapshot()
  eq(s.requests.map((r) => [r.genTps, r.contextTokens]), [[40, 300], [20, 950]], 'pairs')
})

test('older builds with no task id: the line belongs to the latest reply', () => {
  const s = run([
    'llama_print_timings: prompt eval time =   300.00 ms /  1200 tokens (    0.25 ms per token,  4000.00 tokens per second)',
    'llama_print_timings:        eval time =  2000.00 ms /   100 runs   (   20.00 ms per token,    50.00 tokens per second)',
  ]).d.snapshot()
  eq(s.requests.map((r) => [r.promptTokens, r.genTokens, r.genTps]), [[1200, 100, 50]], 'requests')
})

test(`only the last ${dx.MAX_REQUESTS} replies are kept`, () => {
  const lines = []
  for (let i = 0; i < dx.MAX_REQUESTS + 5; i++) lines.push(...reply(i, 10, 100, 50, i + 1, 100 + i))
  const s = run(lines).d.snapshot()
  eq(s.requests.length, dx.MAX_REQUESTS, 'kept')
  eq(s.requests[0].genTps, 6, 'oldest kept')
})

test('warnings are counted: slow cache pair, out of memory, fit failed, context too long, over trained', () => {
  const s = run([
    FA_FALLBACK, FA_FALLBACK,
    `${P}ggml_backend_cuda_buffer_type_alloc_buffer: allocating 512.00 MiB on device 0: cudaMalloc failed: out of memory`,
    `${P}alloc_tensor_range: failed to allocate CUDA0 buffer of size 536870912`,
    `${P}common_fit_params: failed to fit params to free device memory: n_gpu_layers already set by user to 99, abort`,
    `${P}srv    send_error: task id = 3, error: request (70000 tokens) exceeds the available context size (65536 tokens), try increasing it`,
    `${P}llama_context: n_ctx_seq (131072) > n_ctx_train (40960) -- possible training context overflow`,
  ]).d.snapshot()
  eq(s.events, { faFallback: 2, alloc: 2, fitFailed: 1, ctxExceeded: 1, ctxTrain: 1 }, 'events')
  eq(s.faFallbackTypes, { k: 'q8_0', v: 'q4_0' }, 'types')
})

test('flash attention turned off by llama.cpp is recorded', () => {
  const s = run([
    `${P}resolve_fused_ops: layer 0 is assigned to device CUDA0 but Flash Attention is assigned to device CPU (usually due to missing support)`,
    `${P}resolve_fused_ops: Flash Attention not supported, set to disabled`,
  ]).d.snapshot()
  eq(s.flashAttn, 'off-unsupported', 'flash attention')
})

test('anything else is ignored and nothing throws', () => {
  const { d } = run([])
  for (const x of ['', null, undefined, 42, {}, 'eval time = soon', 'offloaded x/y layers', `${P}main: server is listening on http://127.0.0.1:19081`]) d.observe(x)
  const s = d.snapshot()
  eq([s.requests.length, s.layers, s.devices.length], [0, null, 0], 'empty')
})

test('a snapshot is a copy', () => {
  const { d } = run(LOAD_3070)
  const s = d.snapshot()
  s.layers.gpu = 0
  eq(d.snapshot().layers.gpu, 33, 'unchanged')
})

test('a real b13002 CPU run: build, flash attention as configured, AMX weights are RAM, no GPU', () => {
  const s = run(REAL_CPU).d.snapshot()
  eq(s.build, { number: 13002, commit: 'e339c7d31' }, 'build')
  eq(s.flashAttn, 'on', 'flash attention from the configured line')
  eq(s.kv, { mib: 0.81, cells: 4096, k: 'q8_0', v: 'q4_0' }, 'kv')
  eq(dx.gpuUse(s), {}, 'no GPU buffers (AMX is repacked CPU weights)')
  eq(s.requests.map((r) => [r.genTokens, r.genTps, r.contextTokens]), [[64, 2033.31, 665]], 'reply')
  eq(dx.findings(s).map((f) => f.code), [], 'a mixed pair on the CPU is not a problem')
  const text = dx.formatDiagnostics(s, { running: true })
  assert(text.includes('GPU: none in use; the CPU runs the model') && !text.includes('Layers on the GPU'), text)
})

test('the default log level (no load lines): the section says the GPU was not reported', () => {
  const s = run(REAL_CPU.filter((l) => /print_timing|stop processing|n_slots/.test(l))).d.snapshot()
  assert(dx.formatDiagnostics(s, { running: true }).includes('GPU: not reported'), 'not reported')
})

test('a context longer than the model was trained for: capped by llama-server is a note, not a problem', () => {
  const capped = run([
    '0.00.084.688 W llama_context: n_ctx_seq (8192) > n_ctx_train (4096) -- possible training context overflow',
    '0.00.088.652 W srv    load_model: the slot context (8192) exceeds the training context of the model (4096) - capping',
  ]).d.snapshot()
  const f = dx.findings(capped)
  eq(f.map((x) => [x.code, x.level]), [['context-capped-to-trained', 'info']], 'findings')
  assert(f[0].text.includes('asks for 8,192') && f[0].text.includes('trained for 4,096'), f[0].text)
})

console.log('\n-- findings --')

const codes = (s, opts) => dx.findings(s, opts).map((f) => f.code)

test('the RTX 3070 case (2026-12-14): the mixed cache pair is named, with the setting that fixes it', () => {
  const lines = [...LOAD_3070, FA_FALLBACK, ...reply(1, 2000, 900, 300, 24, 2300), ...reply(2, 500, 900, 300, 12, 30000)]
  const s = run(lines).d.snapshot()
  const f = dx.findings(s, { platform: 'win32' })
  const pair = f.find((x) => x.code === 'kv-pair-slow')
  assert(pair && pair.level === 'warn', JSON.stringify(f))
  assert(pair.text.includes('K q8_0, V q4_0') && pair.text.includes('Memory saving Light or Maximum'), pair.text)
  const slow = f.find((x) => x.code === 'slows-with-context')
  assert(slow && slow.text.includes('24.0 tokens/s with 2,300') && slow.text.includes('12.0 tokens/s with 30,000'), JSON.stringify(slow))
  assert(!codes(s, { platform: 'win32' }).includes('partial-offload'), 'all layers are on the GPU')
})

test('a healthy run has no findings', () => {
  const s = run([...LOAD_3070.map((l) => l.replace('V (q4_0)', 'V (q8_0)')), ...reply(1, 1000, 1500, 200, 60, 1200), ...reply(2, 200, 1500, 200, 58, 9000)]).d.snapshot()
  eq(codes(s), [], 'findings')
})

test('layers on the CPU are the first thing said about speed', () => {
  const s = run(LOAD_3070.map((l) => l.replace('offloaded 33/33', 'offloaded 20/33'))).d.snapshot()
  const f = dx.findings(s).find((x) => x.code === 'partial-offload')
  assert(f && f.short === '13 of 33 layers run on the CPU' && f.text.includes('20 of 33 layers are on the GPU'), JSON.stringify(f))
  const none = run(LOAD_3070.map((l) => l.replace('offloaded 33/33', 'offloaded 0/33'))).d.snapshot()
  assert(dx.findings(none).find((x) => x.code === 'partial-offload').short === 'no layers are on the GPU', 'none on the GPU')
})

test('a CPU-only run has no GPU findings', () => {
  const s = run([`${P}load_tensors:   CPU_Mapped model buffer size =  5120.00 MiB`, ...reply(1, 100, 50, 100, 5, 200)]).d.snapshot()
  eq(codes(s), [], 'findings')
})

test('a nearly full GPU: the figures, and on Windows with CUDA the shared-memory spill', () => {
  const lines = LOAD_3070.map((l) => l.replace('7322 MiB free', '6400 MiB free'))
  const s = run(lines).d.snapshot()
  const win = dx.findings(s, { platform: 'win32' }).find((x) => x.code === 'gpu-nearly-full')
  assert(win && win.text.includes('6,320 MiB of the 6,400 MiB') && win.text.includes('shared GPU memory'), JSON.stringify(win))
  const lin = dx.findings(s, { platform: 'linux' }).find((x) => x.code === 'gpu-nearly-full')
  assert(lin && !lin.text.includes('shared GPU memory'), 'no Windows note on Linux')
  assert(!codes(run(LOAD_3070).d.snapshot()).includes('gpu-nearly-full'), 'room to spare is not nearly full')
})

// Qwen4-35B-A3B at 131k on an RTX 3060 with a 4096 MiB expert cache, an MTP
// draft and a vision projector (2026-12-14, 17 t/s): the lines that were not
// counted, so the card filled with no warning.
const QWEN4_MOE_CACHE = [
  `${P}llama_model_load_from_file_impl: using device CUDA0 (NVIDIA GeForce RTX 3060) (0000:01:00.0) - 11253 MiB free`,
  `${P}load_tensors:        CUDA0 model buffer size =  2362.70 MiB`,
  `${P}llama_kv_cache:      CUDA0 KV buffer size =  1360.00 MiB`,
  `${P}llama_memory_recurrent:      CUDA0 RS buffer size =   272.53 MiB`,
  `${P}llama_kv_cache:      CUDA0 KV buffer size =   340.00 MiB`,
  `${P}impl:      CUDA0 MoE cache size =  4091.51 MiB for 20928.00 MiB of host experts, 0% of the misses on the CPU`,
  `${P}sched_reserve:      CUDA0 compute buffer size =   615.15 MiB`,
  `${P}sched_reserve:  CUDA_Host compute buffer size =   155.63 MiB`,
  `${P}common_speculative_init_result: creating MTP draft context against the target model 'E:\\Models\\q.gguf'`,
  `${P}llama_kv_cache:      CUDA0 KV buffer size =   256.00 MiB`,
  `${P}llama_kv_cache:      CUDA0 KV buffer size =    64.00 MiB`,
  `${P}sched_reserve:      CUDA0 compute buffer size =   512.10 MiB`,
  `${P}sched_reserve:  CUDA_Host compute buffer size =   155.59 MiB`,
  `${P}load_hparams: model size:         857.60 MiB`,
  `${P}mtmd_backends: using CUDA0 backend`,
  `${P}mtmd_context:      CUDA0 compute buffer size =   248.10 MiB`,
  `${P}mtmd_context:        CPU compute buffer size =    24.93 MiB`,
  `${P}sched_reserve:      CUDA0 compute buffer size =   512.10 MiB`,
  `${P}sched_reserve:      CUDA0 compute buffer size =   615.15 MiB`,
]

test('an expert cache, recurrent state, a draft context and a projector all count against the GPU', () => {
  const s = run(QWEN4_MOE_CACHE).d.snapshot()
  const u = dx.gpuUse(s).CUDA0
  eq(Math.round(u.kv * 100) / 100, 2292.53, 'KV buffers and the recurrent state')
  eq(Math.round(u.compute * 100) / 100, 1127.25, 'the main context\'s largest compute, and the draft\'s')
  eq(Math.round(u.projector * 10) / 10, 1105.7, 'projector weights and compute')
  eq(u.moeCache, 4091.51, 'expert cache')
  const f = dx.findings(s, { platform: 'win32' }).find((x) => x.code === 'gpu-nearly-full')
  assert(f && f.text.includes('10,980 MiB of the 11,253 MiB') && f.text.includes('4,092 MiB of that is the expert cache'), JSON.stringify(f))
  const text = dx.formatDiagnostics(s, { running: true })
  assert(text.includes('vision 1,106') && text.includes('expert cache 4,092'), text)
})

test('flash attention off, out of memory, fit failed, context exceeded, cut-off replies', () => {
  const s = run([
    ...LOAD_3070.map((l) => l.replace(': Flash Attention enabled', ': Flash Attention not supported, set to disabled')),
    `${P}ggml_backend_cuda_buffer_type_alloc_buffer: allocating 512.00 MiB on device 0: cudaMalloc failed: out of memory`,
    `${P}common_fit_params: failed to fit params to free device memory: x`,
    `${P}srv    send_error: task id = 3, error: request (70000 tokens) exceeds the available context size (65536 tokens), try increasing it`,
    `${P}slot print_timing: id  0 | task 4 |        eval time =    9000.00 ms /   300 tokens (   50.00 ms per token,    33.00 tokens per second)`,
    `${P}slot      release: id  0 | task 4 | stop processing: n_tokens = 65535, truncated = 1`,
  ]).d.snapshot()
  const c = codes(s)
  for (const want of ['gpu-out-of-memory', 'fit-failed', 'flash-attention-off', 'context-exceeded', 'replies-truncated']) assert(c.includes(want), `missing ${want}: ${c}`)
  assert(dx.findings(s).find((x) => x.code === 'context-exceeded').text.includes('65,536 tokens per conversation'), 'context named')
})

test('extra graph splits with the whole model on the GPU are a note, not a problem', () => {
  const s = run(LOAD_3070.map((l) => l.replace('splits = 2 / 2', 'splits = 2 / 66'))).d.snapshot()
  const f = dx.findings(s).find((x) => x.code === 'cpu-fallback-ops')
  assert(f && f.level === 'info' && f.text.includes('66 parts'), JSON.stringify(f))
})

test('short replies do not count toward speed, and a small spread is no slowdown', () => {
  const s = run([...reply(1, 100, 900, 3, 2, 100), ...reply(2, 100, 900, 200, 40, 200), ...reply(3, 100, 900, 200, 20, 2000)]).d.snapshot()
  const sp = dx.speedSummary(s)
  eq([sp.replies, sp.genMedian, sp.slowdown], [2, 30, null], 'speed')
})

test('no finding suggests a llama-server flag', () => {
  const s = run([
    ...LOAD_3070.map((l) => l.replace('offloaded 33/33', 'offloaded 20/33').replace('7322 MiB free', '6000 MiB free').replace(': Flash Attention enabled', ': Flash Attention not supported, set to disabled')),
    FA_FALLBACK, `${P}cudaMalloc failed: out of memory`, `${P}common_fit_params: failed to fit params to free device memory: x`,
    `${P}request (1 tokens) exceeds the available context size (1 tokens)`, `${P}n_ctx_seq (2) > n_ctx_train (1) -- possible training context overflow`,
  ]).d.snapshot()
  const all = dx.findings(s, { platform: 'win32' })
  assert(all.length >= 6, `only ${all.length} findings`)
  for (const f of all) assert(!/(^|\s)--?[a-z]/.test(f.text), `a flag in: ${f.text}`)
})

console.log('\n-- the section --')

test('the section: speeds, layers, GPU memory, cache, flash attention, findings', () => {
  const { d } = run([...LOAD_3070, FA_FALLBACK, ...reply(1, 2000, 900, 300, 24, 2300), ...reply(2, 500, 900, 300, 12, 30000)], 1_000_000)
  const text = dx.formatDiagnostics(d.snapshot(), { running: true, now: 1_000_000 + 5 * 60000, platform: 'win32' })
  for (const want of [
    'since the model started 5 min ago',
    'llama.cpp build b13002',
    'Writing speed: 18.0 tokens/s typical over the last 2 replies (from 12.0 to 24.0)',
    'Reading speed (the prompt and conversation so far): 900 tokens/s typical',
    'Layers on the GPU: 33 of 33 (all of it)',
    'CUDA0 (NVIDIA GeForce RTX 3070): 7,322 MiB free when the model started; the model uses 6,320 MiB of it (weights 5,120, context cache 680, working memory 520)',
    'Context cache: 65,536 tokens, K q8_0 / V q4_0, 680 MiB, shared by up to 4 conversations at once (each up to 65,536 tokens)',
    'Flash attention: on',
    'Findings:', 'Problem: This llama.cpp build has no fast GPU code',
  ]) assert(text.includes(want), `missing "${want}":\n${text}`)
  assert(!text.includes('Recent replies'), 'the reply list is for administrators')
  const admin = dx.formatDiagnostics(d.snapshot(), { running: true, detail: true, platform: 'win32' })
  assert(admin.includes('Recent replies, newest last:') && admin.includes('30,000 tokens in the conversation: read 500 new tokens at 900/s, wrote 300 at 12.0/s'), admin)
})

test('no run yet, a run with nothing measured, and a stopped run say so', () => {
  assert(dx.formatDiagnostics(null, { running: false }).includes('no model has run since Nest started'), 'none')
  assert(dx.formatDiagnostics(null, { running: true }).includes('none yet'), 'running, no record')
  const s = run(LOAD_3070).d.snapshot()
  const stopped = dx.formatDiagnostics(s, { running: false })
  assert(stopped.includes('(the last run, which has stopped)') && stopped.includes('no replies long enough to measure yet'), stopped)
})

const passed = results.filter((r) => r.pass).length
console.log(`\n${passed}/${results.length} passed`)
if (passed !== results.length) process.exit(1)
