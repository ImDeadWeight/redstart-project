// =============================================================================
// Tests for daemon/moe-cache.mjs — `--moe-cache-mib auto`: the GPU expert
// cache sized at launch from what the GPU has free.
//
// The figures are from an RTX 3060 (12 GB), Qwen4-35B-A3B at 131k with
// --cpu-moe, an MTP draft and a vision projector (2026-12-14): llama-fit-params
// said 2324 + 1957 + 539 MiB, the run log 11253 MiB free at load. The planner
// is never run here: a fake plays it.
//
// Run:  node scripts/test-moe-cache.mjs
// =============================================================================

import path from 'path'

const mc = await import('../daemon/moe-cache.mjs')
const fc = await import('../daemon/fit-calc.mjs')

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}`)
  } catch (err) {
    results.push({ name, pass: false })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}
function assert(cond, message) { if (!cond) throw new Error(message) }
function eq(a, b, message) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${message}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`)
}

const MODEL = path.resolve('/Models/qwen4.gguf')
const MMPROJ = path.resolve('/Models/mmproj.gguf')
const BIN = path.resolve('/llama/llama-server')
const MMPROJ_BYTES = 899283200

// The launch's arguments as buildArgs(raw) gives them, extra flags last.
const LAUNCH = [
  '-m', MODEL, '-c', '131072', '-b', '512', '-t', '16', '--port', '19081', '--host', '127.0.0.1', '--path', 'ui', '--jinja',
  '--mmproj', MMPROJ, '-ctk', 'q8_0', '-ctv', 'q8_0', '-n', '16384', '-lv', '4',
  '--fit', 'off', '-ngl', '99', '--cpu-moe', '--moe-cache-mib', 'auto', '--moe-cache-cpu-share', '0.0',
  '-ot', 'per_layer_token_embd=CPU', '--spec-type', 'draft-mtp', '--spec-draft-n-max', '2',
]
const BREAKDOWN = (free = 11253) => ({
  devices: [{ name: 'CUDA0 (RTX 3060)', totalMiB: 12287, freeMiB: free, modelMiB: 2324, contextMiB: 1957, computeMiB: 539 }],
  host: { modelMiB: 31659, contextMiB: 0, computeMiB: 54 },
})
const statSync = (p) => {
  if (p === MMPROJ) return { size: MMPROJ_BYTES, isFile: () => true }
  if (p === path.join(path.dirname(BIN), process.platform === 'win32' ? 'llama-fit-params.exe' : 'llama-fit-params')) return { size: 1, isFile: () => true }
  throw new Error('ENOENT')
}

console.log('\n-- the flag --')

await test('auto is found in either spelling; a number is the admin\'s and is left alone', () => {
  assert(mc.wantsAutoMoeCache(LAUNCH), 'spaced')
  assert(mc.wantsAutoMoeCache(['--moe-cache-mib=auto']), 'joined')
  assert(!mc.wantsAutoMoeCache(['--moe-cache-mib', '4096']), 'a number')
  assert(!mc.wantsAutoMoeCache(['-c', '4096']), 'absent')
  eq(mc.applyMoeCache(['--moe-cache-mib', '4096'], 1024), ['--moe-cache-mib', '4096'], 'a number stays')
})

await test('auto becomes the size, or the flag goes when there is none', () => {
  eq(mc.applyMoeCache(['--cpu-moe', '--moe-cache-mib', 'auto', '-x'], 3584), ['--cpu-moe', '--moe-cache-mib', '3584', '-x'], 'spaced')
  eq(mc.applyMoeCache(['--moe-cache-mib=auto', '-x'], 3584), ['--moe-cache-mib=3584', '-x'], 'joined')
  eq(mc.applyMoeCache(['--cpu-moe', '--moe-cache-mib', 'auto', '-x'], null), ['--cpu-moe', '-x'], 'dropped')
  eq(mc.applyMoeCache(['--moe-cache-mib=auto'], null), [], 'joined, dropped')
})

await test('the planner gets the memory flags only, with the default slots and its verbosity', () => {
  eq(mc.plannerArgsFromLaunch(LAUNCH).join(' '),
    `-m ${MODEL} -c 131072 -b 512 -ctk q8_0 -ctv q8_0 --fit off -ngl 99 --cpu-moe -ot per_layer_token_embd=CPU -np 4 -lv 4`, 'args')
  eq(mc.plannerArgsFromLaunch(['-m', 'x', '--parallel=2', '--n-cpu-moe', '30']), ['-m', 'x', '--parallel=2', '--n-cpu-moe', '30', '-lv', '4'], 'own slots kept')
})

await test('what the planner cannot see: an MTP draft, a projector on the GPU, a separate draft model', () => {
  eq(mc.launchExtras(LAUNCH), { mtp: true, separateDraft: false, mmprojPath: MMPROJ }, 'this launch')
  eq(mc.launchExtras(['--mmproj', MMPROJ, '--no-mmproj-offload', '-md', 'd.gguf']), { mtp: false, separateDraft: true, mmprojPath: null }, 'projector on the CPU, a draft model')
})

console.log('\n-- the size --')

const extras = mc.launchExtras(LAUNCH)
const projectorBytes = fc.projectorCostBytes(MMPROJ_BYTES)

await test('the 3060 run: what is left after the model, the draft, the projector and headroom', () => {
  const r = mc.sizeMoeCache({ breakdown: BREAKDOWN(), extras, projectorBytes })
  // 11253 - 4820 x 1.05 - (539 + 1957 x 0.25) - 1158 - 369 = 3636 → 3584 in 64 MiB steps
  eq(r.mib, 3584, 'MiB')
  assert(r.detail.includes('11,253 MiB free'), r.detail)
})

await test('a smaller cache type leaves more for the experts', () => {
  const b = BREAKDOWN()
  b.devices[0].contextMiB = 1617
  eq(mc.sizeMoeCache({ breakdown: b, extras, projectorBytes }).mib, 4032, 'q8_0/q4_0')
})

await test('nvidia-smi\'s lower free figure wins on one NVIDIA card (WDDM overcommit)', () => {
  // 8,927 "free" from CUDA with 143 from nvidia-smi, the same minute.
  const r = mc.sizeMoeCache({ breakdown: BREAKDOWN(8927), extras, projectorBytes, smiFreeMiB: [143] })
  eq(r.mib, null, 'no room')
  assert(/not enough GPU memory left/.test(r.reason), r.reason)
  eq(mc.sizeMoeCache({ breakdown: BREAKDOWN(), extras, projectorBytes, smiFreeMiB: [20000] }).mib, 3584, 'a higher figure does not raise it')
  eq(mc.sizeMoeCache({ breakdown: BREAKDOWN(), extras, projectorBytes, smiFreeMiB: [100, 100] }).mib, 3584, 'two cards in nvidia-smi: not matched to one')
})

await test('two GPUs: each device\'s room over its share of the model, the smallest wins', () => {
  const b = {
    devices: [
      { name: 'CUDA0 (A)', totalMiB: 12287, freeMiB: 11000, modelMiB: 1000, contextMiB: 1000, computeMiB: 500 },
      { name: 'CUDA1 (B)', totalMiB: 8192, freeMiB: 7000, modelMiB: 1000, contextMiB: 1000, computeMiB: 500 },
    ],
    host: { modelMiB: 30000 },
  }
  const none = { mtp: false, separateDraft: false, mmprojPath: null }
  // per device: free - 2500 x 1.05 - headroom; CUDA1 = 7000 - 2625 - 256 = 4119, over a half share = 8238
  eq(mc.sizeMoeCache({ breakdown: b, extras: none }).mib, 8192, 'MiB')
})

await test('no GPU, a separate draft model, or no room: off, with the reason', () => {
  eq(mc.sizeMoeCache({ breakdown: { devices: [], host: { modelMiB: 1 } }, extras }).reason, 'llama.cpp lists no GPU', 'no GPU')
  assert(/separate draft model/.test(mc.sizeMoeCache({ breakdown: BREAKDOWN(), extras: { ...extras, separateDraft: true } }).reason), 'draft')
  eq(mc.sizeMoeCache({ breakdown: BREAKDOWN(7400), extras, projectorBytes }).mib, null, 'under the minimum')
})

await test('never more than the experts in RAM could fill', () => {
  const b = BREAKDOWN(48000)
  b.devices[0].totalMiB = 49152
  b.host.modelMiB = 2000
  eq(mc.sizeMoeCache({ breakdown: b, extras }).mib, 1984, 'capped at the host weights')
})

console.log('\n-- at launch --')

await test('resolved: the planner runs with the launch\'s memory flags and the number goes in', async () => {
  const calls = []
  const run = async (planner, args) => { calls.push(args); return BREAKDOWN() }
  const execFileAsync = async () => ({ stdout: '11253\n' })
  const r = await mc.resolveMoeCache(LAUNCH, { binaryPath: BIN, execFileAsync, run, statSync })
  eq(calls.length, 1, 'one planner run')
  assert(!calls[0].includes('--spec-type') && !calls[0].includes('--moe-cache-mib'), calls[0].join(' '))
  eq(r.args[r.args.indexOf('--moe-cache-mib') + 1], '3584', 'sized')
  assert(r.logLine.startsWith('[redstart] MoE cache: auto → 3584 MiB'), r.logLine)
})

await test('nothing asked: nothing run, the arguments unchanged', async () => {
  let ran = false
  const args = ['-m', MODEL, '--moe-cache-mib', '4096']
  const r = await mc.resolveMoeCache(args, { binaryPath: BIN, run: async () => { ran = true }, statSync })
  assert(!ran && r.args === args && r.logLine === null, 'untouched')
})

await test('no planner, or a planner that fails: the cache is off and the log says why', async () => {
  const none = await mc.resolveMoeCache(LAUNCH, { binaryPath: BIN, statSync: () => { throw new Error('ENOENT') } })
  assert(!none.args.includes('--moe-cache-mib') && /no llama-fit-params/.test(none.logLine), none.logLine)
  const failed = await mc.resolveMoeCache(LAUNCH, { binaryPath: BIN, statSync, run: async () => { throw new Error('exited (1)') } })
  assert(!failed.args.includes('--moe-cache-mib') && /exited \(1\)/.test(failed.logLine), failed.logLine)
})

const passed = results.filter((r) => r.pass).length
console.log(`\n${passed}/${results.length} passed`)
if (passed !== results.length) process.exit(1)
