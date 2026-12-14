// =============================================================================
// Tests for daemon/fit-probe.mjs — llama.cpp's own memory plan for a model
// (llama-fit-params), read for the fit calculator's measured tier.
// =============================================================================
// The breakdown text below is what llama-fit-params b13002 printed on an RTX
// 3060 (2026-12-13), cut to the lines that matter; the planner itself is
// never run here (a fake child process plays it).
//
// Run:  node scripts/test-fit-probe.mjs
// =============================================================================

import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import path from 'path'

// Native paths, so the code's path.dirname/join/resolve behave on every OS the suite runs on.
const LLAMA = path.resolve('/llama')
const CUSTOM = path.resolve('/custom')
const MODELS = path.resolve('/Models')
const EVIL = path.resolve('/evil.gguf')

const fp = await import('../daemon/fit-probe.mjs')
const fc = await import('../daemon/fit-calc.mjs')
const lp = await import('../daemon/launch-profile-tool.mjs')
const ledger = await import('../daemon/approval-ledger.mjs')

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

const MiB = 1024 ** 2

// Real output, b13002 (timestamps and all).
const HEAD = '0.00.844.344 I common_memory_breakdown_print: | memory breakdown [MiB] | total    free     self   model   context   compute    unaccounted |'
const row = (name, total, free, self, model, ctx, compute, un) =>
  `0.00.844.350 I common_memory_breakdown_print: |   - ${name.padEnd(20)} | ${total} = ${free} + (${self} = ${model} + ${ctx} + ${compute}) + ${un} |`
const host = (self, model, ctx, compute) =>
  `0.00.844.351 I common_memory_breakdown_print: |   - Host               |                  ${self} = ${model} + ${ctx} + ${compute}                |`

// Qwen4-35B-A3B UD-Q4_K_XL, -np 4, f16.
const QWEN4_LOW = [HEAD, row('CUDA0 (RTX 3060)', 12287, 11253, 23589, 22724, 352, 512, -22554), host(11280, 11259, 0, 21)]
const QWEN4_HIGH = [HEAD, row('CUDA0 (RTX 3060)', 12287, 11253, 25101, 22724, 1852, 524, -24067), host(11296, 11259, 0, 37)]
const QWEN4_CMOE = [HEAD, row('CUDA0 (RTX 3060)', 12287, 11253, 3212, 2324, 352, 535, -2177), host(31680, 31659, 0, 21)]
// After the first block the planner goes on fitting; those blocks must never be read.
const LATER = [HEAD, row('CUDA0 (RTX 3060)', 12287, 11253, 3212, 2324, 352, 535, -2177), host(31680, 31659, 0, 21)]

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

await test('parse: the first breakdown, device rows then Host, in MiB', () => {
  const b = fp.parseBreakdown([...QWEN4_LOW, ...LATER].join('\n'))
  eq(b, { devices: [{ name: 'CUDA0 (RTX 3060)', totalMiB: 12287, freeMiB: 11253, modelMiB: 22724, contextMiB: 352, computeMiB: 512 }], host: { modelMiB: 11259, contextMiB: 0, computeMiB: 21 } }, 'block')
})

await test('parse: CPU only (-dev none) is a Host row alone', () => {
  const b = fp.parseBreakdown([HEAD, host(8249, 7007, 713, 529)].join('\r\n'))
  eq(b, { devices: [], host: { modelMiB: 7007, contextMiB: 713, computeMiB: 529 } }, 'block')
})

await test('parse: every GPU device is kept, in order', () => {
  const b = fp.parseBreakdown([HEAD, row('CUDA0 (RTX 3060)', 12287, 11000, 9000, 8000, 500, 500, 0), row('CUDA1 (RTX 3060)', 12287, 11000, 7000, 6000, 500, 500, 0), host(900, 800, 0, 100)].join('\n'))
  eq(b.devices.map((d) => [d.name, d.modelMiB]), [['CUDA0 (RTX 3060)', 8000], ['CUDA1 (RTX 3060)', 6000]], 'devices')
})

await test('parse: other lines, the header row and an unfinished block give nothing', () => {
  eq(fp.parseBreakdown('llama_fit_params: printing fitted CLI arguments to stdout...\n-c 4096 -ngl 42'), null, 'no table')
  eq(fp.parseBreakdown([HEAD, QWEN4_LOW[1]].join('\n')), null, 'no Host row yet')
})

await test('measured: the runs become fit-calc\'s Measured (Qwen4, matches the suite\'s recorded fixture)', () => {
  const m = fp.measuredFrom({ low: fp.parseBreakdown(QWEN4_LOW.join('\n')), high: fp.parseBreakdown(QWEN4_HIGH.join('\n')), cpuMoe: fp.parseBreakdown(QWEN4_CMOE.join('\n')), ctxLow: 4096, ctxHigh: 65536 })
  eq(m, {
    gpuDevices: 1, weightsBytes: 22724 * MiB, coldBytes: 11259 * MiB, denseBytes: 2324 * MiB,
    contextBaseBytes: 252 * MiB, contextPerTokenBytes: 25600, gpuComputeBytes: 524 * MiB, hostComputeBytes: 37 * MiB, denseComputeBytes: 535 * MiB,
  }, 'Measured')
  assert(fc.isMeasured(m), 'usable by fit-calc')
})

await test('measured: figures that do not add up are refused', () => {
  const low = fp.parseBreakdown(QWEN4_LOW.join('\n'))
  const high = fp.parseBreakdown(QWEN4_HIGH.join('\n'))
  eq(fp.measuredFrom({ low: high, high: low, ctxLow: 4096, ctxHigh: 65536 }), null, 'context shrank')
  eq(fp.measuredFrom({ low, high: { ...high, devices: [] }, ctxLow: 4096, ctxHigh: 65536 }), null, 'device count changed')
  eq(fp.measuredFrom({ low, high, ctxLow: 4096, ctxHigh: 4096 }), null, 'one size')
  eq(fp.measuredFrom({ low, high, cpuMoe: null, ctxLow: 4096, ctxHigh: 65536 }).denseBytes, null, 'no MoE pass: dense')
})

await test('arguments: the slots and verbosity always, cache types and --cpu-moe when asked', () => {
  eq(fp.plannerArgs({ modelPath: 'E:\\m.gguf', ctx: 4096, kv: null }), ['-m', 'E:\\m.gguf', '-c', '4096', '-np', '4', '-lv', '4'], 'plain')
  eq(fp.plannerArgs({ modelPath: 'm', ctx: 65536, kv: { k: 'q8_0', v: 'q4_0' }, cpuMoe: true }).slice(-5), ['-ctk', 'q8_0', '-ctv', 'q4_0', '--cpu-moe'], 'all')
  eq(fp.launchCacheTypes('balanced', null), { k: 'q8_0', v: 'q8_0' }, 'balanced, binary unknown: upstream')
  eq(fp.launchCacheTypes('balanced', new Set(['q8_0', 'turbo3'])), { k: 'q8_0', v: 'turbo3' }, 'a TurboQuant+ binary')
  eq(fp.launchCacheTypes('off', null), null, 'off: f16, no flags')
})

await test('context sizes: within the trained context, none below 8k', () => {
  eq(fp.contextSizes(null), { low: 4096, high: 65536 }, 'unknown')
  eq(fp.contextSizes(1048576), { low: 4096, high: 65536 }, 'long')
  eq(fp.contextSizes(32768), { low: 4096, high: 32768 }, '32k model')
  eq(fp.contextSizes(8192), { low: 4096, high: 8192 }, '8k model')
  eq(fp.contextSizes(4096), null, 'too short for a slope')
})

// ---------------------------------------------------------------------------
// Running it (a fake child process)
// ---------------------------------------------------------------------------

/** A spawn that plays a planner: each call takes the next script from `plays`. */
function fakeSpawn(plays) {
  const calls = []
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('exit', null)) }
    calls.push({ cmd, args, opts, child })
    const play = plays[calls.length - 1] ?? { exit: 1 }
    setImmediate(() => {
      if (play.lines) {
        // Split across chunk boundaries, as a pipe does.
        const text = play.lines.join('\n') + '\n'
        const mid = Math.floor(text.length / 2)
        child.stderr.write(text.slice(0, mid))
        child.stderr.write(text.slice(mid))
      }
      if (play.exit !== undefined) setImmediate(() => child.emit('exit', play.exit))
    })
    return child
  }
  return { spawn, calls }
}

await test('run: resolves with the first block and stops the planner', async () => {
  const f = fakeSpawn([{ lines: [...QWEN4_LOW, ...LATER] }])
  const b = await fp.runPlanner(path.join(LLAMA, 'llama-fit-params.exe'), ['-m', 'x'], { spawn: f.spawn })
  eq(b.devices[0].modelMiB, 22724, 'first block')
  assert(f.calls[0].child.killed, 'killed once it had the block')
  eq(f.calls[0].opts.cwd, LLAMA, 'runs in its own folder (its DLLs)')
  assert(f.calls[0].opts.windowsHide === true, 'no console window')
})

await test('run: exiting without a breakdown rejects with its last line', async () => {
  const f = fakeSpawn([{ lines: ['llama_model_load: error loading model: unknown pre-tokenizer type'], exit: 1 }])
  let err = null
  try { await fp.runPlanner('p', [], { spawn: f.spawn }) } catch (e) { err = e }
  assert(err && /exited \(1\).*unknown pre-tokenizer/.test(err.message), String(err?.message))
})

await test('run: a planner that never answers is stopped at the timeout', async () => {
  const f = fakeSpawn([{ lines: ['loading...'] }])
  let err = null
  try { await fp.runPlanner('p', [], { spawn: f.spawn, timeoutMs: 50 }) } catch (e) { err = e }
  assert(err && /within/.test(err.message), String(err?.message))
  assert(f.calls[0].child.killed, 'killed')
})

// ---------------------------------------------------------------------------
// The cache
// ---------------------------------------------------------------------------

const stats = new Map([['P', { size: 1, mtimeMs: 1 }], ['M', { size: 10, mtimeMs: 1 }]])
const statSync = (p) => {
  const s = stats.get(p)
  if (!s) throw new Error('ENOENT')
  return { ...s, isFile: () => true }
}

await test('cache: a MoE runs three passes once; the second ask runs nothing', async () => {
  fp._clearMeasurements()
  const f = fakeSpawn([{ lines: QWEN4_LOW }, { lines: QWEN4_HIGH }, { lines: QWEN4_CMOE }])
  const p = { planner: 'P', modelPath: 'M', kv: null, moe: true, trainedCtx: 1048576 }
  const r1 = await fp.ensureMeasurement(p, { spawn: f.spawn, statSync })
  const r2 = await fp.ensureMeasurement(p, { spawn: f.spawn, statSync })
  eq([r1.ok, r2.ok, f.calls.length], [true, true, 3], 'runs')
  eq(f.calls.map((c) => c.args[3]), ['4096', '65536', '4096'], 'context sizes')
  assert(f.calls[2].args.includes('--cpu-moe') && !f.calls[0].args.includes('--cpu-moe'), 'only the third is --cpu-moe')
  eq(fp.cachedMeasurement(p, { statSync })?.measured?.denseBytes, 2324 * MiB, 'sync read')
})

await test('cache: two asks at once share one measurement', async () => {
  fp._clearMeasurements()
  const f = fakeSpawn([{ lines: QWEN4_LOW }, { lines: QWEN4_HIGH }])
  const p = { planner: 'P', modelPath: 'M', kv: null, moe: false, trainedCtx: null }
  const [a, b] = await Promise.all([fp.ensureMeasurement(p, { spawn: f.spawn, statSync }), fp.ensureMeasurement(p, { spawn: f.spawn, statSync })])
  eq([a.ok, b.ok, f.calls.length], [true, true, 2], 'two runs, not four')
})

await test('cache: a failure is remembered too, so the card and the save agree', async () => {
  fp._clearMeasurements()
  const f = fakeSpawn([{ exit: 1 }, { lines: QWEN4_LOW }, { lines: QWEN4_HIGH }])
  const p = { planner: 'P', modelPath: 'M', kv: null, moe: false, trainedCtx: null }
  const r1 = await fp.ensureMeasurement(p, { spawn: f.spawn, statSync })
  const r2 = await fp.ensureMeasurement(p, { spawn: f.spawn, statSync })
  eq([r1.ok, r2.ok, f.calls.length], [false, false, 1], 'not retried')
})

await test('cache: a changed model file (or another cache type) is measured again', async () => {
  fp._clearMeasurements()
  const f = fakeSpawn([{ lines: QWEN4_LOW }, { lines: QWEN4_HIGH }, { lines: QWEN4_LOW }, { lines: QWEN4_HIGH }, { lines: QWEN4_LOW }, { lines: QWEN4_HIGH }])
  const p = { planner: 'P', modelPath: 'M', kv: null, moe: false, trainedCtx: null }
  await fp.ensureMeasurement(p, { spawn: f.spawn, statSync })
  stats.set('M', { size: 10, mtimeMs: 2 })
  eq(fp.cachedMeasurement(p, { statSync }), null, 'the old entry is not this file')
  await fp.ensureMeasurement(p, { spawn: f.spawn, statSync })
  await fp.ensureMeasurement({ ...p, kv: { k: 'q8_0', v: 'q4_0' } }, { spawn: f.spawn, statSync })
  eq(f.calls.length, 6, 'measured three times')
  assert(f.calls[4].args.includes('-ctk'), 'with the cache types')
})

await test('cache: an unreadable file or a model trained too short is not run', async () => {
  fp._clearMeasurements()
  const f = fakeSpawn([])
  const r1 = await fp.ensureMeasurement({ planner: 'P', modelPath: 'gone', kv: null, moe: false }, { spawn: f.spawn, statSync })
  const r2 = await fp.ensureMeasurement({ planner: 'P', modelPath: 'M', kv: null, moe: false, trainedCtx: 2048 }, { spawn: f.spawn, statSync })
  eq([r1.ok, r2.ok, f.calls.length], [false, false, 0], 'nothing run')
})

// ---------------------------------------------------------------------------
// The readers, and propose_launch_profile
// ---------------------------------------------------------------------------

await test('readers: no planner beside the binary means no measurement and nothing run', async () => {
  fp._clearMeasurements()
  const f = fakeSpawn([])
  const r = fp.fitReaders({ serverBin: () => path.join(CUSTOM, 'llama-server.exe'), probeHelp: async () => ({ cacheTypes: null }), spawn: f.spawn, statSync })
  await r.measure('M', 'balanced', { contextLength: 32768, geometry: { ints: {} } })
  eq([r.measured('M', 'balanced', {}), f.calls.length], [null, 0], 'arithmetic it is')
})

await test('readers: the planner beside the binary, the launch\'s cache types, MoE from the header', async () => {
  fp._clearMeasurements()
  const planner = path.join(LLAMA, fp.PLANNER_NAME)
  stats.set(planner, { size: 1, mtimeMs: 1 })
  const f = fakeSpawn([{ lines: QWEN4_LOW }, { lines: QWEN4_HIGH }, { lines: QWEN4_CMOE }])
  const r = fp.fitReaders({ serverBin: () => path.join(LLAMA, 'llama-server.exe'), probeHelp: async () => ({ cacheTypes: null }), spawn: f.spawn, statSync })
  const meta = { contextLength: 1048576, geometry: { ints: { expert_count: 256 } } }
  eq(r.measured('M', 'balanced', meta), null, 'not before measure()')
  await r.measure('M', 'balanced', meta)
  eq(f.calls[0].cmd, planner, 'the sibling planner')
  eq(f.calls[0].args.slice(-4), ['-ctk', 'q8_0', '-ctv', 'q8_0'], 'balanced, upstream mapping')
  eq(f.calls.length, 3, 'MoE: three passes')
  eq(r.measured('M', 'balanced', meta)?.weightsBytes, 22724 * MiB, 'then measured')
  eq(r.measured('M', 'aggressive', meta), null, 'another preset is another measurement')
})

// propose_launch_profile, end to end with a fake models folder.
const HW = { memory: { total: 32 }, gpu: { name: 'RTX 3060', vram: 12288, devices: [{ id: 'CUDA0', backend: 'CUDA', name: 'RTX 3060', totalMb: 12288, freeMb: 11000 }] }, cpu: { cores: 8, threads: 16 } }
const QWEN4_META = { architecture: 'qwen4exp', contextLength: 1048576, geometry: { ints: { block_count: 41, embedding_length: 2048, 'attention.head_count': 16, 'attention.head_count_kv': 2, 'attention.key_length': 256, 'attention.value_length': 256, expert_count: 256, expert_used_count: 8, full_attention_interval: 4, nextn_predict_layers: 1, 'ssm.inner_size': 4096, 'ssm.state_size': 128, 'ssm.conv_kernel': 4, 'ssm.group_count': 16 }, arrays: {}, vocabSize: 248320 } }
const NAME = 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'

function toolReaders(extra) {
  const files = { [path.join(MODELS, NAME)]: 24718000000, [path.join(MODELS, 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf')]: 11521000000 }
  return {
    modelsDir: () => MODELS,
    readProfiles: () => ({ profiles: {}, last: { config: { port: 19080, tools: {} } } }),
    writeProfiles: () => {},
    lastHardware: () => HW,
    scanHardware: async () => HW,
    readMeta: () => QWEN4_META,
    statFile: (p) => { if (!(p in files)) throw new Error('ENOENT'); return { size: files[p], isFile: () => true } },
    // Never the real disk: the fake folder can resolve to a real models folder.
    tensorSplit: () => null,
    ...extra,
  }
}
const ARGS = { name: 'Qwen4 agent', model: NAME, useCase: 'agent', contextTarget: 131072 }

await test('propose: measured numbers give the measured answer (Qwen4 keeps 128k, experts in RAM)', () => {
  const m = fp.measuredFrom({ low: fp.parseBreakdown(QWEN4_LOW.join('\n')), high: fp.parseBreakdown(QWEN4_HIGH.join('\n')), cpuMoe: fp.parseBreakdown(QWEN4_CMOE.join('\n')), ctxLow: 4096, ctxHigh: 65536 })
  const seen = []
  const p = lp.computeProposal(ARGS, toolReaders({ measured: (file, preset, meta) => { seen.push([file, preset, meta === QWEN4_META]); return m } }))
  eq([p.ok, p.fit.confidence, p.fit.verdict, p.profile.ctxSize], [true, 'measured', 'experts-offload', 131072], 'proposal')
  eq(seen[0], [path.join(MODELS, NAME), 'balanced', true], 'asked for the resolved file, preset and header')
  assert(/run from RAM/.test(lp.summarize(p)), lp.summarize(p))
})

await test('propose: with neither a measurement nor a readable tensor list, the arithmetic answers, as before', () => {
  const p = lp.computeProposal(ARGS, toolReaders({ measured: () => null, tensorSplit: () => null }))
  eq(p.fit?.confidence, 'exact', 'arithmetic')
})

await test('propose: the card\'s prepare measures the named model before any summary is made', async () => {
  const calls = []
  lp._setReaders(toolReaders({ measure: async (file, preset) => { calls.push([file, preset]) }, measured: () => null }))
  const admin = { id: 'owner-1', username: 'owner', tier: 'owner' }
  await ledger.prepareApproval(lp.TOOL_NAME, ARGS, admin)
  await ledger.prepareApproval(lp.TOOL_NAME, { ...ARGS, model: EVIL }, admin)
  eq(calls, [[path.join(MODELS, NAME), 'balanced']], 'measured once, for the valid model only')
  lp._setReaders(null)
})

await test('propose: a paired vision projector is costed and named; none is said too', () => {
  const m = fp.measuredFrom({ low: fp.parseBreakdown(QWEN4_LOW.join('\n')), high: fp.parseBreakdown(QWEN4_HIGH.join('\n')), cpuMoe: fp.parseBreakdown(QWEN4_CMOE.join('\n')), ctxLow: 4096, ctxHigh: 65536 })
  const proj = path.join(MODELS, 'unsloth_Qwen4-35B-A3B-GGUF.mmproj-F16.gguf')
  const base = toolReaders({ measured: () => m })
  const r = { ...base, projectorFor: () => proj, statFile: (p) => (p === proj ? { size: 880 * MiB, isFile: () => true } : base.statFile(p)) }
  const p = lp.computeProposal(ARGS, r)
  eq([p.ok, p.projector, p.fit.footprint.projectorBytes], [true, 'unsloth_Qwen4-35B-A3B-GGUF.mmproj-F16.gguf', fc.projectorCostBytes(880 * MiB)], 'costed')
  assert(p.fit.reasons.includes('vision-projector'), p.fit.reasons.join(','))
  const none = lp.computeProposal(ARGS, { ...base, projectorFor: () => null })
  eq([none.projector, none.fit.reasons.includes('vision-projector')], [null, false], 'none')
})

await test('ledger: prepareApproval is true for a tool without prepare, false when prepare throws', async () => {
  eq(await ledger.prepareApproval('no_such_tool', {}, null), true, 'none')
  ledger.setApprovalSummarizer('test_throwing', { summarize: () => null, prepare: async () => { throw new Error('x') } })
  eq(await ledger.prepareApproval('test_throwing', {}, null), false, 'throws')
})

const passed = results.filter((r) => r.pass).length
console.log(`\n${passed}/${results.length} passed`)
if (passed !== results.length) process.exit(1)
