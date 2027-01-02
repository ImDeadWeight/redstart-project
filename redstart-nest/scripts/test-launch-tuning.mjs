// =============================================================================
// Tests for daemon/launch-tuning.mjs — the speed flags added for the model,
// and their place in a launch and in the command preview.
//
// What has to hold:
//   - each rule fires only for the kind of model it was measured on
//   - anything the profile sets itself wins, and `tuning: false` is off
//   - a client cannot add flags through the tuning's own path
//   - experts go to RAM only with a real cache in front of them
//   - and only when they can be pinned there with RAM left over
//   - a draft head that turns out slower is dropped, by speed and not by its share
//
// No GPU, no llama-server: node stands in for it. Run:
//   node scripts/test-launch-tuning.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { registerElectronStub } from './electron-stub-hooks.mjs'
import { freeBlock } from './lib/free-ports.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-launch-tuning-'))
process.env.REDSTART_TEST_USERDATA_DIR = dir
registerElectronStub()
await import('./electron-stub.mjs')
const { describeFit, fitLogLine, prepareLaunch, longestWholeContext, measureFit, planPinning, planTuning, tuneLaunch, modelBytes, tuningLogLine } = await import('../daemon/launch-tuning.mjs')
const { createDraftRecorder, decideDraftHead, draftHeadChoice, draftKey } = await import('../daemon/draft-record.mjs')
const { configDir } = await import('../daemon/platform-paths.mjs')
const { createRunDiagnostics, formatDiagnostics } = await import('../daemon/server-diagnostics.mjs')
const { onDemandTableBytes } = await import('../daemon/gguf-tensors.mjs')
const { parseTuningFlags } = await import('../daemon/server-help.mjs')
const { generateLlamaCommand, launchServer, stopServer } = await import('../daemon/ipc/server.mjs')
const { buildArgs } = await import('../daemon/llama-args.mjs')
const { initProcessLog } = await import('../daemon/process-log.mjs')
const { subscribeToEvents } = await import('../daemon/event-broker.mjs')
initProcessLog(dir)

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
const HELP = { specDefault: true, specMix: true, moeCache: true, fitTarget: true, cacheRam: true }
const RESERVE = '--fit-target 768'
const meta = (architecture, ints = {}) => ({ architecture, geometry: { ints } })
const plan = (over = {}) => planTuning({ config: {}, meta: meta('qwen35'), bytes: 7 * GiB, gpuMiB: [12288], help: HELP, ...over })
const MOE = { meta: meta('qwen35moe', { expert_count: 256 }), bytes: 20 * GiB }

console.log('\n-- which rule --')

await test('a model that fits keeps a smaller reserve and drafts from the context; an MoE too big for the card gets the expert cache', () => {
  assert(plan().args.join(' ') === `${RESERVE} --spec-default`, plan().args.join(' '))
  const moe = plan(MOE)
  assert(moe.rule === 'experts' && moe.args.join(' ') === '--fit off -ngl 99 --cpu-moe --moe-cache-mib auto', moe.args.join(' '))
})

await test('a model with its own draft head uses it as well, when the build can mix them', () => {
  const head = { meta: meta('qwen35', { nextn_predict_layers: 1 }) }
  assert(plan(head).args.join(' ') === `${RESERVE} --spec-type draft-mtp,ngram-mod`, plan(head).args.join(' '))
  assert(plan({ ...head, help: { specDefault: true } }).args.join(' ') === '--spec-default', 'an older build')
  assert(!/mtp/.test(plan({ ...MOE, meta: meta('qwen35moe', { expert_count: 256, nextn_predict_layers: 1 }) }).args.join(' ')), 'an MoE got its draft head')
})

await test('🔍 nothing is added for what was not measured', () => {
  for (const [what, over] of [
    ['a dense model too big for the card', { bytes: 20 * GiB }],
    ['an MoE that fits', { ...MOE, bytes: 7 * GiB }],
    ['no NVIDIA GPU', { gpuMiB: [] }],
    ['two GPUs', { gpuMiB: [12288, 12288] }],
    ['an unreadable header', { meta: null }],
    ['an unreadable size', { bytes: null }],
    ['a build without drafting or a reserve', { help: { moeCache: true } }],
    ['a build without the expert cache', { ...MOE, help: { specDefault: true } }],
    ['help that could not be read', { help: null }],
  ]) {
    const r = plan(over)
    assert(r.rule === null && r.args.length === 0 && r.why, `${what}: ${r.args.join(' ')}`)
    assert(/nothing added \(.+\)/.test(tuningLogLine(r)), 'no reason in the log')
  }
})

await test('🔍 the measured need decides what fits, not the size of the file', () => {
  const at = (needMiB, roomMiB = 11000) => ({ needMiB, roomMiB, whole: needMiB + 768 <= roomMiB })
  assert(plan({ fit: at(9000) }).rule === 'fits', 'fits')
  // A 2.4 GB file whose context takes it past the card.
  const spilled = plan({ bytes: 2.4 * GiB, fit: at(12500) })
  assert(spilled.rule === 'spills' && spilled.args.join(' ') === `${RESERVE} --spec-default`, JSON.stringify(spilled))
  assert(plan({ bytes: 2.4 * GiB, fit: at(20000) }).rule === null, 'tuned far past what was measured')
  assert(plan({ bytes: 11.5 * GiB, fit: at(10000, 16000) }).rule === 'fits', 'the file\'s size overruled the measurement')
  // An MoE: a small file that does not fit at this context gets the cache, one that does is left alone.
  assert(plan({ ...MOE, bytes: 9 * GiB, fit: at(12500) }).rule === 'experts', 'moe past the card')
  assert(plan({ ...MOE, bytes: 9 * GiB, fit: at(9000) }).rule === null, 'moe that fits')
})

await test('the need counts the projector and the reserve, on one GPU only', () => {
  const device = { name: 'CUDA0', totalMiB: 12287, freeMiB: 11253, modelMiB: 6212, contextMiB: 2379, computeMiB: 608 }
  const breakdown = { devices: [device], host: { modelMiB: 795, contextMiB: 0, computeMiB: 64 } }
  const fit = measureFit({ breakdown, projectorBytes: 1100 * 1024 ** 2, roomMiB: 11253 })
  assert(fit.needMiB === 10299 && fit.whole, JSON.stringify(fit))
  assert(!measureFit({ breakdown, projectorBytes: 1300 * 1024 ** 2, roomMiB: 11253 }).whole, 'the reserve was not kept')
  assert(measureFit({ breakdown: { ...breakdown, devices: [device, device] }, roomMiB: 11253 }) === null, 'two GPUs')
  assert(measureFit({ breakdown: null, roomMiB: 11253 }) === null && measureFit({ breakdown, roomMiB: NaN }) === null, 'nothing to go by')
})

await test('the longest context that fits whole, and its line in the log', () => {
  const fit = { needMiB: 12800, roomMiB: 11253, whole: false }, half = { needMiB: 7900, roomMiB: 11253, whole: true }
  const whole = longestWholeContext({ fit, ctx: 131072, half, halfCtx: 65536 })
  assert(whole === 98304, String(whole))
  assert(/does not fit, and all of it would fit up to a context of about 98,304/.test(fitLogLine({ ...fit, wholeCtx: whole })), fitLogLine({ ...fit, wholeCtx: whole }))
  assert(longestWholeContext({ fit: { ...fit, needMiB: 30000 }, ctx: 131072, half: { ...half, needMiB: 28000 }, halfCtx: 65536 }) === null, 'the weights alone do not fit')
  assert(longestWholeContext({ fit, ctx: 131072, half: fit, halfCtx: 65536 }) === null, 'no slope')
  assert(fitLogLine(null) === null, 'a line with nothing measured')
})

await test('🔍 whatever the profile sets in a rule\'s area wins, and the switch turns both off', () => {
  for (const config of [
    { gpuLayers: 20 }, { gpuLayers: 0 }, { nCpuMoe: 0 }, { additionalArgs: '--n-cpu-moe 10' }, { additionalArgs: '--fit=off' },
    { additionalArgs: '-ot per_layer_token_embd=CPU' }, { additionalArgs: '--moe-cache-mib 4096' }, { tuning: false },
  ]) assert(plan({ ...MOE, config }).rule === null, `experts moved over ${JSON.stringify(config)}`)
  for (const config of [
    { additionalArgs: '--spec-type draft-mtp' }, { additionalArgs: '-md "C:\\My Models\\d.gguf"' }, { additionalArgs: '--spec-default' }, { tuning: false },
  ]) assert(!/spec/.test(plan({ config }).args.join(' ')), `drafting added over ${JSON.stringify(config)}`)
  // Another area's flags do not stop a rule: each part of it stands on its own.
  const only = (config) => plan({ config }).args.join(' ')
  assert(only({ additionalArgs: '--spec-type draft-mtp' }) === RESERVE, 'a draft flag stopped the reserve')
  for (const config of [{ gpuLayers: 99 }, { additionalArgs: '--fit off' }, { additionalArgs: '-fitt 2048' }, { additionalArgs: '--fit-target=2048' }]) {
    assert(only(config) === '--spec-default', `${JSON.stringify(config)}: ${only(config)}`)
  }
  assert(only({ additionalArgs: '--flash-attn on' }) === `${RESERVE} --spec-default`, 'an unrelated flag stopped it')
  assert(plan({ config: { gpuLayers: 99, additionalArgs: '--spec-default' } }).rule === null, 'nothing left to add, but a rule was named')
  assert(plan({ ...MOE, config: { additionalArgs: '--spec-type draft-mtp' } }).rule === 'experts', 'a draft flag stopped the expert rule')
})

await test('🔍 experts are pinned only when RAM is left over, and the profile\'s own choice stands', () => {
  const G = 1024
  const pin = (over = {}) => planPinning({ config: {}, help: { mmapOffFlag: 'load-mode', cacheRam: true }, hostMiB: 19 * G, freeMiB: 64 * G, ...over })
  assert(pin().args.join(' ') === '--load-mode none', pin().args.join(' '))
  // Little to spare: the earlier-prompt cache may not grow into what is left.
  assert(pin({ freeMiB: 24 * G }).args.join(' ') === `--load-mode none --cache-ram ${2 * G}`, pin({ freeMiB: 24 * G }).args.join(' '))
  assert(pin({ freeMiB: 23 * G }).args.length > 0, 'exactly the spare was refused')
  const tight = pin({ freeMiB: 23 * G - 1 })
  assert(!tight.args.length && /left on .*23\.0 GB/.test(tight.logLine), tight.logLine)
  assert(pin({ help: { mmapOffFlag: 'no-mmap' }, freeMiB: 24 * G }).args.join(' ') === '--no-mmap', 'an older build')
  assert(pin({ config: { additionalArgs: '--cache-ram 512' }, freeMiB: 24 * G }).args.join(' ') === '--load-mode none', 'moved over the profile\'s prompt cache')
  for (const over of [
    { config: { tuning: false } }, { config: { noMmap: true } }, { config: { additionalArgs: '-lm mmap' } }, { config: { additionalArgs: '--load-mode=mlock' } },
    { help: null }, { help: { mmapOffFlag: null } }, { hostMiB: undefined }, { hostMiB: 0 }, { freeMiB: NaN },
  ]) assert(pin(over).args.length === 0, JSON.stringify(over))
})

await test('the flags are read from the help\'s own entries, not a mention in another\'s text', () => {
  const help = '--moe-cache-mib N                       GPU cache size in MiB\n--spec-default                          enable default speculative decoding config\n--spec-type none,draft-simple,draft-mtp,ngram-simple,ngram-mod\n-fitt, --fit-target MiB0,MiB1,MiB2,...\n-cram, --cache-ram N                    set the maximum cache size\n'
  assert(JSON.stringify(parseTuningFlags(help)) === JSON.stringify(HELP), JSON.stringify(parseTuningFlags(help)))
  const mention = '--foo N     like --spec-default, and see --moe-cache-mib\n--spec-type none,draft-mtp-old,ngram-simple   see ngram-mod\n'
  assert(!parseTuningFlags(mention).specMix, 'a mention was taken for the draft types')
  assert(!parseTuningFlags(mention).specDefault && !parseTuningFlags(mention).moeCache, 'a mention was taken for the flag')
  assert(!parseTuningFlags(null).specDefault, 'no help')
})

await test('a sharded model is measured whole; a missing shard is unknown, not smaller', () => {
  for (const n of ['1', '2']) fs.writeFileSync(path.join(dir, `m-0000${n}-of-00002.gguf`), 'x'.repeat(100 * Number(n)))
  const first = path.join(dir, 'm-00001-of-00002.gguf')
  assert(modelBytes(first) === 300, `${modelBytes(first)}`)
  fs.rmSync(path.join(dir, 'm-00002-of-00002.gguf'))
  assert(modelBytes(first) === null, 'a missing shard was ignored')
})

// ---------------------------------------------------------------------------
console.log('\n-- in a launch --')

/** A GGUF header (string and u32 keys) padded to `size`. */
function writeModel(name, entries, size = 0) {
  const str = (s) => { const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(Buffer.byteLength(s))); return Buffer.concat([n, Buffer.from(s)]) }
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b }
  const head = Buffer.alloc(24)
  head.write('GGUF', 0, 'latin1'); head.writeUInt32LE(3, 4); head.writeBigUInt64LE(BigInt(entries.length), 16)
  const body = Buffer.concat([head, ...entries.flatMap(([k, v]) => [str(k), u32(typeof v === 'string' ? 8 : 4), typeof v === 'string' ? str(v) : u32(v)])])
  const file = path.join(dir, name)
  fs.writeFileSync(file, Buffer.concat([body, Buffer.alloc(Math.max(0, size - body.length))]))
  return file
}
const dense = writeModel('dense.gguf', [['general.architecture', 'qwen3'], ['qwen3.block_count', 2]])
const moe = writeModel('moe.gguf', [['general.architecture', 'qwen3moe'], ['qwen3moe.expert_count', 8]], 3 * 1024 ** 2)

// node stands in for llama-server; the card has 2 MiB, so moe.gguf is too big for it.
const execFileAsync = async (file) => {
  if (/nvidia-smi/.test(file)) return { stdout: '2\n' }
  return { stdout: '--load-mode MODE\n--moe-cache-mib N   size\n--spec-default      drafting\n', stderr: '' }
}
const PORT = await freeBlock(3)
const STUB_GATEWAY_CONFIG = {
  disabledTools: [],
  webFetch: { enabled: false, whitelistEnabled: true, allowedBaseUrls: [], activeTools: [], maxFetchTokens: 2000 },
  postgres: { enabled: false }, documents: { enabled: false }, sqlite: { enabled: false }, vault: { enabled: false },
  fileSystem: { enabled: false }, git: { enabled: false }, scholar: { enabled: false },
}
const lines = []
subscribeToEvents((channel, payload) => { if (channel === 'server:log') lines.push(String(payload)) })

/** Launch for real and answer the argument list and tuning lines from the run log. */
async function launched(config) {
  lines.length = 0
  const deps = {
    serverState: { process: null, ema: 0, lastConfig: null },
    resolveBinary: () => process.execPath,
    // Everything after `--` is the stand-in's own argument list.
    buildArgs: () => ['-e', 'setTimeout(() => {}, 20000)', '--', 'built'],
    execFileAsync, parseEvalTokensPerSec: () => null, buildGatewayConfig: () => STUB_GATEWAY_CONFIG,
    userDataDir: dir, readSettings: () => ({}), writeSettings: () => {},
  }
  const r = await launchServer({ port: PORT, networkMode: false, tools: { enabled: false }, ...config }, deps)
  assert(r.success, r.error)
  const child = deps.serverState.process
  const args = child.spawnargs.slice(child.spawnargs.indexOf('built') + 1)
  await stopServer(deps)
  if (child.exitCode === null && child.signalCode === null) await new Promise((res) => child.once('exit', res))
  return { args: args.join(' '), log: lines.filter((l) => /tuning|MoE cache/.test(l)) }
}

await test('🔍 the flags reach llama-server, with the reason in the run log', async () => {
  const r = await launched({ modelPath: dense })
  assert(r.args === '--spec-default', r.args)
  assert(r.log.length === 1 && /tuning: --spec-default \(.+\)/.test(r.log[0]), r.log.join(' / '))
  const off = await launched({ modelPath: dense, tuning: false })
  assert(off.args === '' && /turned off in this profile/.test(off.log[0]), `${off.args} ${off.log}`)
})

await test('🔍 no room or no way to size an expert cache: the experts are not moved at all', async () => {
  const r = await launched({ modelPath: moe }) // no llama-fit-params beside node
  assert(r.args === '', `still passed: ${r.args}`)
  assert(r.log.some((l) => /tuning: dropped/.test(l)), r.log.join(' / '))
})

await test('🔍 flags named in a config the tuning never wrote are ignored', async () => {
  const r = await launched({ modelPath: dense, tunedArgs: ['--host', '0.0.0.0'], tuningArgs: '--host 0.0.0.0' })
  assert(!/--host/.test(r.args), r.args)
})

await test('🔍 a launch goes by what is free now, a preview by the card, and a planner that fails by the file', async () => {
  const bin = path.join(dir, 'llama-server')
  fs.writeFileSync(bin, '')
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'llama-fit-params.exe' : 'llama-fit-params'), '')
  const smi = (total, free) => async (file, args) => ({ stdout: `${/memory\.total/.test(args[0]) ? total : free}\n` })
  const asked = []
  const run = async (_planner, args) => {
    asked.push(args.join(' '))
    const ctx = Number(args[args.lastIndexOf('-c') + 1])
    return { devices: [{ name: 'CUDA0', totalMiB: 12000, freeMiB: 11000, modelMiB: 2400, contextMiB: ctx / 16, computeMiB: 600 }], host: { modelMiB: 300, contextMiB: 0, computeMiB: 50 } }
  }
  const tune = (config, over = {}) => tuneLaunch({ modelPath: dense, ...config }, { help: HELP, execFileAsync: smi(12000, 11000), args: ['-m', dense, '-c', String(config.ctxSize)], binaryPath: bin, run, ...over })
  assert((await tune({ ctxSize: 65536 })).rule === 'fits' && asked.length === 1, `${asked}`)
  const long = await tune({ ctxSize: 131072 })
  assert(long.rule === 'spills' && long.fit.wholeCtx === 114688, JSON.stringify(long))
  // Something else holds most of the card: that counts at a launch, not in a preview.
  const busy = { execFileAsync: smi(12000, 3000) }
  assert((await tune({ ctxSize: 65536 }, busy)).rule === null, 'a full card was called free')
  assert((await tune({ ctxSize: 65536 }, { ...busy, idle: false })).rule === 'fits', 'the preview counted the loaded model')
  asked.length = 0
  assert((await tune({ ctxSize: 65536, gpuLayers: 10 })).fit === null && !asked.length, 'measured a model the profile placed')
  const failed = await tune({ ctxSize: 131072 }, { run: async () => { throw new Error('no') } })
  assert(failed.fit === null && failed.rule === 'fits', 'a failed planner stopped the tuning')
})

// A planner for an MoE: 2 GB dense, the experts in RAM when asked to be.
const moeHost = { mib: 20000 }
const moeRun = async (_planner, args) => {
  const ctx = Number(args[args.lastIndexOf('-c') + 1]), inRam = args.includes('--cpu-moe')
  return {
    devices: [{ name: 'CUDA0', totalMiB: 12000, freeMiB: 11000, modelMiB: inRam ? 2000 : 2000 + moeHost.mib, contextMiB: ctx / 64, computeMiB: 500 }],
    host: { modelMiB: inRam ? moeHost.mib : 300, contextMiB: 0, computeMiB: 50 },
  }
}
const moeDeps = (freeGiB, over = {}) => ({
  args: ['-m', moe, '-c', '65536'], help: { ...HELP, mmapOffFlag: 'load-mode' }, binaryPath: path.join(dir, 'llama-server'), run: moeRun,
  execFileAsync: async (file, args) => ({ stdout: `${/memory\.total/.test(args[0]) ? 12000 : 11000}\n` }), freeRamBytes: () => freeGiB * GiB, ...over,
})

await test('🔍 the expert cache goes on only when its experts can be pinned with RAM to spare', async () => {
  const config = { modelPath: moe, ctxSize: 65536 }
  const roomy = await prepareLaunch(config, moeDeps(40))
  assert(roomy.experts && / --cpu-moe --moe-cache-mib \d+ --load-mode none$/.test(roomy.args.join(' ')), roomy.args.join(' '))
  // 20000 MiB of experts and 4 GB to spare is 23.5 GB.
  const short = await prepareLaunch(config, moeDeps(23))
  assert(!short.experts && short.args.join(' ') === `-m ${moe} -c 65536`, short.args.join(' '))
  assert(/left to llama-server: .*23\.5 GB of free RAM and 23\.0 GB is free/.test(short.lines.at(-1)), short.lines.at(-1))
  assert((await prepareLaunch(config, moeDeps(23.6))).experts, 'enough was refused')
  // The profile's own choice about memory-mapping is not second-guessed.
  for (const own of [{ noMmap: true }, { additionalArgs: '--load-mode mmap' }]) {
    const r = await prepareLaunch({ ...config, ...own }, moeDeps(5))
    assert(r.experts && !/--load-mode none|--cache-ram/.test(r.args.join(' ')), `${JSON.stringify(own)}: ${r.args.join(' ')}`)
  }
  // A cache the profile asked for stays when RAM is short; only the pinning does not happen.
  const own = await prepareLaunch({ ...config, additionalArgs: '--cpu-moe --moe-cache-mib auto' }, moeDeps(10, { args: ['-m', moe, '-c', '65536', '--cpu-moe', '--moe-cache-mib', 'auto'] }))
  assert(/--moe-cache-mib \d+$/.test(own.args.join(' ')) && /left on/.test(own.lines.at(-1)), own.args.join(' '))
})

await test('🔍 an engram table read from the file is not counted as RAM', async () => {
  // A header naming a 5 GB table and 1 MB of experts; the file is sparse.
  const str = (s) => { const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(s.length)); return Buffer.concat([n, Buffer.from(s)]) }
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b }
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b }
  const make = (name, tableBytes) => {
    const tensor = (n, at) => [str(n), u32(1), u64(32), u32(0), u64(at)]
    const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(2), u64(2),
      str('general.architecture'), u32(8), str('qwen4exp'), str('qwen4exp.expert_count'), u32(4), u32(8),
      ...tensor('blk.0.ffn_up_exps.weight', 0), ...tensor('per_layer_token_embd.weight', 1024 ** 2)])
    const start = Math.ceil(head.length / 32) * 32, file = path.join(dir, name)
    fs.writeFileSync(file, head)
    fs.truncateSync(file, start + 1024 ** 2 + tableBytes)
    return file
  }
  const big = make('engram.gguf', 5 * GiB)
  assert(onDemandTableBytes(big) === 5 * GiB, `${onDemandTableBytes(big)}`)
  assert(onDemandTableBytes(make('small.gguf', 1024 ** 2)) === 0, 'llama.cpp loads a small table whole')
  assert(onDemandTableBytes(moe) === 0 && onDemandTableBytes(path.join(dir, 'gone.gguf')) === 0, 'no table, no file')
  // 20000 MiB in RAM less the 5 GB table, and 4 GB to spare: 18.5 GB.
  const r = await prepareLaunch({ modelPath: big, ctxSize: 65536 }, moeDeps(19))
  assert(r.experts && r.ram.needMiB === 20000 - 5120 + 4096, JSON.stringify(r.ram))
})

await test('the launcher is told how the model fits, and never with a figure that is not known', async () => {
  const config = { modelPath: moe, ctxSize: 65536 }
  const ask = (c, deps, running = false) => describeFit(c, { running, ...deps })
  const cached = await ask(config, moeDeps(40))
  assert(cached.kind === 'experts' && cached.ramNeedMiB === 24096 && cached.tuned, JSON.stringify(cached))
  const short = await ask(config, moeDeps(20))
  assert(short.kind === 'experts-short' && short.ramFreeMiB === 20480, JSON.stringify(short))
  const loaded = await ask(config, moeDeps(3), true)
  assert(loaded.kind === 'experts' && loaded.running && loaded.ramNeedMiB === undefined, JSON.stringify(loaded))
  const denseRun = (weights) => async (_p, args) => ({ devices: [{ name: 'CUDA0', totalMiB: 12000, freeMiB: 11000, modelMiB: weights, contextMiB: Number(args[args.lastIndexOf('-c') + 1]) / 16, computeMiB: 600 }], host: { modelMiB: 300, contextMiB: 0, computeMiB: 50 } })
  const at = (ctx, weights = 2400, over = {}) => ask({ modelPath: dense, ctxSize: ctx, ...over }, moeDeps(20, { args: ['-m', dense, '-c', String(ctx)], run: denseRun(weights) }))
  assert((await at(65536)).kind === 'fits', 'fits')
  const spills = await at(131072)
  assert(spills.kind === 'spills' && spills.wholeCtx === 114688 && spills.gpuNeedMiB === 2400 + 8192 + 600 + 768, JSON.stringify(spills))
  assert((await at(65536, 20000)).kind === 'big', 'big')
  const off = await at(65536, 2400, { tuning: false })
  assert(off.kind === 'fits' && !off.tuned, 'the fit was hidden with the tuning off')
  assert((await at(65536, 2400, { gpuLayers: 9 })).kind === 'placed', 'placed')
  assert((await ask({}, moeDeps(20))).kind === null && (await ask(config, moeDeps(20, { binaryPath: null }))).kind === null, 'a guess was shown')
})

await test('the preview shows them too', async () => {
  const base = { ctxSize: 4096, batchSize: 512, threads: 4, port: 19080 }
  const deps = { buildArgs, resolveBinary: () => process.execPath, execFileAsync }
  assert((await generateLlamaCommand({ ...base, modelPath: dense }, deps)).endsWith(' --spec-default'), 'dense')
  assert(/--cpu-moe --moe-cache-mib auto$/.test(await generateLlamaCommand({ ...base, modelPath: moe }, deps)), 'moe')
  assert(!/spec-default/.test(await generateLlamaCommand({ ...base, modelPath: dense, tuning: false }, deps)), 'off')
})

// ---------------------------------------------------------------------------
console.log('\n-- a draft head that does not pay --')

const side = (tps, tokens, drafted = 0, share = 0) => ({ tokens, ms: (tokens / tps) * 1000, drafted, kept: drafted * share })

await test('🔍 a low share only asks the question; the measured speeds answer it', () => {
  const use = (r) => decideDraftHead(r).use
  assert(use(undefined) && use({}) && use({ head: side(42, 9000, 3999, 0.1) }), 'judged on too little')
  assert(use({ head: side(59, 9000, 9000, 0.64) }), 'a good share was questioned')
  const prose = { head: side(42, 9000, 9000, 0.44) }
  assert(!use(prose) && /only 44%/.test(decideDraftHead(prose).why), 'a poor share was not tried without')
  // Ornith 9B, measured: the same share loses at 128k and wins at 256k.
  assert(!use({ ...prose, plain: side(46, 3000) }), '128k: the slower head was kept')
  assert(use({ head: side(21, 9000, 9000, 0.41), plain: side(14, 3000) }), '256k: the faster head was dropped')
  assert(!use({ ...prose, plain: side(46, 500) }), 'the trial ended before it had measured anything')
  assert(use({ ...prose, plain: side(46, 40000) }), 'the head was dropped for good')
  assert(use({ head: { drafted: 'x', kept: null }, plain: 7 }), 'a damaged record')
})

await test('the plan follows it, says why, and leaves a model without a head alone', () => {
  const head = { meta: meta('qwen35', { nextn_predict_layers: 1 }) }
  const off = plan({ ...head, draftHead: { use: false, why: '42.0 with, 46.0 without' } })
  assert(off.args.join(' ') === `${RESERVE} --spec-default` && off.draftHead === false && /46\.0 without/.test(off.why), JSON.stringify(off))
  assert(plan(head).draftHead === true && /draft-mtp/.test(plan(head).args.join(' ')), 'on by default')
  assert(plan({ draftHead: { use: false, why: 'x' } }).draftHead === null, 'no head')
  assert((plan({ ...head, config: { additionalArgs: '--spec-type draft-mtp' } }).draftHead ?? null) === null, 'a head the profile asked for was judged')
})

// b13002's own lines, from a launch bench run.
const reply = (d, task, tokens, tps, [gen, acc] = []) => {
  d.observe(`2.05.885.577 I slot launch_slot_: id  1 | task ${task} | processing task, is_child = 0`)
  return () => {
    d.observe(`2.19.205.263 I slot print_timing: id  1 | task ${task} | prompt eval time =     348.18 ms /    63 tokens (    5.53 ms per token,   180.94 tokens per second)`)
    d.observe(`2.19.205.269 I slot print_timing: id  1 | task ${task} |        eval time =   12954.66 ms /   ${tokens} tokens (   32.47 ms per token,    ${tps} tokens per second)`)
    if (gen) {
      d.observe('2.19.205.345 I spec common_specu: statistics        ngram-mod: #calls(b,g,a) =    9   1115      8, #gen drafts =      8, #acc drafts =     8, #gen tokens =    512, #acc tokens =   346, #mean acc len = 44.25')
      d.observe(`2.19.205.355 I spec common_specu: statistics        draft-mtp: #calls(b,g,a) =    9   1107   1107, #gen drafts =   1107, #acc drafts =   810, #gen tokens =   ${gen}, #acc tokens =  ${acc}, #mean acc len = 2.58, #acc rate/pos = (0.732, 0.497, 0.356), dur(b,g,a) = 0.064, 14745.780, 19.662 ms`)
    }
    d.observe(`2.19.205.374 I slot      release: id  1 | task ${task} | stop processing: n_tokens = 462, truncated = 0`)
  }
}

await test('the log gives the head\'s own share and the speed of replies that ran alone', () => {
  const d = createRunDiagnostics()
  reply(d, 1, 400, 40, [1000, 700])()
  reply(d, 2, 10, 90, [1010, 705])() // a title: too short to time
  const a = reply(d, 3, 400, 20), b = reply(d, 4, 400, 20) // two at once
  a(); b()
  reply(d, 5, 400, 40, [3315, 1754])()
  const snap = d.snapshot()
  assert(snap.written.tokens === 800 && snap.written.ms === 20000, JSON.stringify(snap.written))
  assert(snap.draftHead.drafted === 3315 && snap.draftHead.kept === 1754, JSON.stringify(snap.draftHead))
  assert(/Draft head \(MTP\): 53% of its guesses were kept/.test(formatDiagnostics(snap, { running: true })), 'not in the diagnostics')
})

await test('🔍 launches add up, each way apart, and a changed setting starts over', () => {
  const config = { modelPath: dense, ctxSize: 131072 }
  const key = draftKey(config, process.execPath)
  assert(key && key === draftKey({ ...config, tools: {}, port: 1 }, process.execPath) && key !== draftKey({ ...config, ctxSize: 98304 }, process.execPath), 'key')
  assert(draftKey({ modelPath: path.join(dir, 'gone.gguf') }, process.execPath) === null, 'a missing file got a key')
  const run = (head, tokens, tps, draft) => {
    const d = createRunDiagnostics()
    const rec = createDraftRecorder({ key, head, model: dense, totals: d.snapshot })
    for (let i = 1; i <= 2; i++) { reply(d, i, tokens, tps, draft && draft.map((x) => x * i))(); rec.close() } // twice: nothing counted twice
    rec.close()
  }
  run(true, 1000, 42, [1500, 600])
  assert(draftHeadChoice(key).use, 'judged after one short launch')
  run(true, 1000, 42, [1500, 600])
  const saved = JSON.parse(fs.readFileSync(path.join(configDir(), 'draft-record.json'), 'utf8')).records[key].head
  assert(saved.tokens === 4000 && saved.drafted === 6000 && saved.kept === 2400, JSON.stringify(saved))
  assert(!draftHeadChoice(key).use, 'no trial')
  run(false, 1500, 46)
  assert(!draftHeadChoice(key).use && /42\.0 tokens\/s with the draft head, 46\.0 without/.test(draftHeadChoice(key).why), draftHeadChoice(key).why)
  assert(draftHeadChoice(draftKey({ ...config, ctxSize: 98304 }, process.execPath)).use, 'carried over to another context')
  run(false, 20000, 46)
  assert(draftHeadChoice(key).use && /tried again/.test(draftHeadChoice(key).why), 'never tried again')
  run(true, 1000, 60, [1500, 1100])
  const again = JSON.parse(fs.readFileSync(path.join(configDir(), 'draft-record.json'), 'utf8')).records[key]
  assert(again.head.tokens === 2000 && !again.plain && draftHeadChoice(key).use, JSON.stringify(again))
})

fs.rmSync(dir, { recursive: true, force: true })
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`)
process.exit(results.every(Boolean) ? 0 : 1)
