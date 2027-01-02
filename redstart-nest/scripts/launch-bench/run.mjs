// =============================================================================
// Launch bench — which llama-server flags suit which model, on this computer
// =============================================================================
// Starts the bundled llama-server itself, once per variant, with the arguments
// Nest would launch the model with (buildArgs and the same resolve steps) plus
// the variant's flags. No running Nest is needed, and no model may be loaded in
// one: the GPU memory it holds would change every number here.
//
//   node scripts/launch-bench/run.mjs --model E:/Models/model.gguf
//
//   --model <path>         the GGUF to test (repeat for several)
//   --ctx <n>              context size (default 32768). Use the profile's own:
//                          context decides how much GPU memory is left
//   --only <a,b>           just these variants (the baseline always runs)
//   --variant "<name>=<flags>"   add one of your own (repeatable)
//   --repeat <n>           prompts per kind of work, 1-3 (default 3)
//   --temperature <t>      default 0. Drafting guesses best at 0, so confirm a
//                          speculative win at the temperature you chat with
//   --work <a,b>           just these kinds of work (default reading,writing,editing).
//                          `thinking` is asked for by name
//   --think                writing and editing with the model's thinking on, and room
//                          for it (800 tokens). Speeds are then over the thinking and
//                          the answer together, as a person waits for both
//   --threads, --batch     default: Nest's rule, 512
//   --kv <preset>          default balanced
//   --no-vision            leave out the model's paired projector
//   --bin <path>           another llama-server
//   --list                 print the variants and their commands, start nothing
//   --force                run although something else is using the GPU
//
// VARIANTS, picked from the model's header:
//   base           what Nest launches today
//   one-slot       -np 1, against llama-server's automatic 4
//   ngram          --spec-default: drafts from text already in the context
//   mtp            --spec-type draft-mtp: the model's own draft head (if any)
//   base-ram       base with memory-mapping off (MoE bigger than the GPU only): the
//                  control for moe-cache-ram
//   moe-cache      experts in RAM, with a GPU cache sized by moe-cache.mjs
//   moe-cache-ram  the same with memory-mapping off, which lets uploads use
//                  pinned memory (only when the file fits in free RAM)
//   moe-cache-mtp, moe-cache-ram-mtp   the two above with mtp
//   base-again     the baseline last, so drift (heat, other programs) shows
//
// WHAT IS MEASURED, after a warm-up request:
//   reading   a ~4,000-token prompt, nothing cached
//   writing   plain prose
//   editing   a source file returned with one change
//   thinking  a puzzle with the model's thinking on, timed while it thinks
// Every repeat has its own prompt, the same ones for each variant: n-gram
// drafting remembers text across requests, so a repeated prompt would flatter
// it. A memory-mapped model bigger than the GPU reads from Windows' file cache,
// so its speed climbs as the cache warms; compare those with base-again too.
// Results go to scripts/launch-bench/results/<time>/ with each server log.
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { parseArgs, promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { initPaths } from '../../daemon/platform-paths.mjs'
import { buildArgs } from '../../daemon/llama-args.mjs'
import { readGgufGeneral } from '../../daemon/gguf-meta.mjs'
import { onDemandTableBytes } from '../../daemon/gguf-tensors.mjs'
import { chooseChatTemplate } from '../../daemon/chat-template-choice.mjs'
import { resolveProjector } from '../../daemon/projector.mjs'
import { resolveKvCache } from '../../daemon/kv-cache.mjs'
import { probeServerHelp, resolveMmap, resolveVerbosity } from '../../daemon/server-help.mjs'
import { resolveMoeCache } from '../../daemon/moe-cache.mjs'
import { inferenceThreads } from '../../daemon/ipc/profiles.mjs'
import { scanHardware } from '../../daemon/ipc/hardware.mjs'

const execFileAsync = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const nestRoot = path.resolve(here, '..', '..')
const GiB = 1024 ** 3
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const { values: opt } = parseArgs({
  options: {
    model: { type: 'string', multiple: true },
    ctx: { type: 'string', default: '32768' },
    only: { type: 'string' },
    variant: { type: 'string', multiple: true, default: [] },
    repeat: { type: 'string', default: '3' },
    temperature: { type: 'string', default: '0' },
    work: { type: 'string', default: 'reading,writing,editing' },
    think: { type: 'boolean', default: false },
    threads: { type: 'string' },
    batch: { type: 'string', default: '512' },
    kv: { type: 'string', default: 'balanced' },
    'no-vision': { type: 'boolean', default: false },
    bin: { type: 'string' },
    port: { type: 'string', default: '19480' },
    list: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
  },
})
const fail = (msg) => { console.error(msg); process.exit(1) }
if (!opt.model?.length) fail('Name a model: --model <path to .gguf>')
for (const m of opt.model) if (!fs.existsSync(m)) fail(`No such file: ${m}`)
const repeats = Math.min(3, Math.max(1, Number(opt.repeat) || 3))

const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
const bin = opt.bin ?? [
  path.join(nestRoot, 'llama-cpp/build/bin/Release', exe),
  path.join(nestRoot, 'llama-cpp/build/bin', exe),
].find((p) => fs.existsSync(p))
if (!bin || !fs.existsSync(bin)) fail('No llama-server found; name one with --bin')

// Nothing is written there; buildArgs only asks whether Nest is packaged.
initPaths({ config: path.join(os.tmpdir(), 'launch-bench', 'config'), capabilityBase: path.join(os.tmpdir(), 'launch-bench', 'data'), isPackaged: false })

// ---------------------------------------------------------------------------
// Variants
// ---------------------------------------------------------------------------

/** Bytes of a model, all its shards together. */
function modelBytes(file) {
  const m = /^(.*-)\d{5}(-of-(\d{5})\.gguf)$/i.exec(file)
  if (!m) return fs.statSync(file).size
  let total = 0
  for (let i = 1; i <= Number(m[3]); i++) total += fs.statSync(`${m[1]}${String(i).padStart(5, '0')}${m[2]}`).size
  return total
}

function variantsFor(file, gpuBytes) {
  const meta = readGgufGeneral(file)
  const ints = meta?.geometry?.ints ?? {}
  const bytes = modelBytes(file)
  const mtp = 'nextn_predict_layers' in ints && ints.nextn_predict_layers > 0
  const bigMoe = ints.expert_count > 0 && bytes > gpuBytes * 0.9
  const list = [
    { name: 'base', flags: '' },
    { name: 'one-slot', flags: '-np 1' },
    { name: 'ngram', flags: '--spec-default' },
  ]
  if (mtp) list.push({ name: 'mtp', flags: '--spec-type draft-mtp' })
  if (bigMoe) {
    const cache = '--fit off -ngl 99 --cpu-moe --moe-cache-mib auto'
    list.push({ name: 'base-ram', flags: '', noMmap: true })
    list.push({ name: 'moe-cache', flags: cache })
    list.push({ name: 'moe-cache-ram', flags: cache, noMmap: true })
    if (mtp) {
      list.push({ name: 'moe-cache-mtp', flags: `${cache} --spec-type draft-mtp` })
      list.push({ name: 'moe-cache-ram-mtp', flags: `${cache} --spec-type draft-mtp`, noMmap: true })
    }
  }
  for (const v of opt.variant) {
    const at = v.indexOf('=')
    if (at < 1) fail(`--variant wants "name=flags", got: ${v}`)
    list.push({ name: v.slice(0, at), flags: v.slice(at + 1) })
  }
  const only = opt.only?.split(',').map((s) => s.trim())
  for (const n of only ?? []) if (!list.some((v) => v.name === n)) fail(`${path.basename(file)} has no variant "${n}" (it has: ${list.map((v) => v.name).join(', ')})`)
  const kept = only ? list.filter((v) => v.name === 'base' || only.includes(v.name)) : list
  if (kept.length > 1) kept.push({ ...kept[0], name: 'base-again' })
  return { variants: kept, bytes, meta, mtp, bigMoe }
}

/** The arguments Nest would launch with, in launchSteps' order (ipc/server.mjs). */
function launchArgs(file, variant, help, threads) {
  const config = {
    modelPath: file, ctxSize: Number(opt.ctx), batchSize: Number(opt.batch), threads, port: Number(opt.port),
    kvCache: opt.kv, noMmap: variant.noMmap === true, additionalArgs: variant.flags,
    ...(opt['no-vision'] ? { vision: false } : {}),
  }
  const kv = resolveKvCache(resolveProjector(chooseChatTemplate(config).config).config, help.cacheTypes)
  const args = buildArgs(resolveVerbosity(resolveMmap(kv.config, help.mmapOffFlag).config, help.traceVerbosity), true)
  // The chat page is not needed, and may not be built here.
  const ui = args.indexOf('--path')
  if (ui !== -1) args.splice(ui, 2)
  return args
}

// ---------------------------------------------------------------------------
// The work
// ---------------------------------------------------------------------------

const TOPICS = ['how a tidal estuary changes over one day', 'why bread rises, for a curious teenager', 'the daily routine of a lighthouse keeper in 1890']
const DOMAINS = [['Invoice', 'customer', 'amount', 'dueDate'], ['Sensor', 'station', 'reading', 'takenAt'], ['Booking', 'guest', 'nights', 'arrival']]
const WORDS = 'river copper lantern meadow signal harbor velvet engine orchard granite whisper compass timber saffron glacier pocket thunder marble ribbon cedar'.split(' ')

function sourceFile([Type, a, b, c]) {
  const t = Type.toLowerCase()
  return `const store = new Map()

export function create${Type}(id, ${a}, ${b}, ${c}) {
  if (store.has(id)) throw new Error('${Type} ' + id + ' already exists')
  const ${t} = { id, ${a}, ${b}, ${c}, updated: Date.now() }
  store.set(id, ${t})
  return ${t}
}

export function get${Type}(id) {
  const ${t} = store.get(id)
  if (!${t}) throw new Error('${Type} ' + id + ' not found')
  return ${t}
}

export function update${Type}(id, changes) {
  const ${t} = get${Type}(id)
  Object.assign(${t}, changes, { updated: Date.now() })
  return ${t}
}

export function list${Type}sBy${a[0].toUpperCase()}${a.slice(1)}(${a}) {
  return [...store.values()].filter((${t}) => ${t}.${a} === ${a}).sort((x, y) => x.${c} - y.${c})
}

export function total${Type}s() {
  let total = 0
  for (const ${t} of store.values()) total += ${t}.${b}
  return total
}`
}

/** Varied filler, the same on every run: a small seeded generator. */
function longText(seed, words) {
  let x = seed * 7919 + 17
  const next = () => (x = (x * 48271) % 2147483647)
  const out = [`Document ${seed}.`]
  for (let i = 0; i < words; i++) out.push(WORDS[next() % WORDS.length] + (next() % 11 === 0 ? '.' : ''))
  return out.join(' ')
}

const WORK = {
  reading: (i) => ({ text: `${longText(i + 1, 3000)}\n\nReply with OK.`, tokens: 1 }),
  writing: (i) => ({ text: `Write a detailed essay of several paragraphs about ${TOPICS[i]}.`, tokens: 256 }),
  editing: (i) => ({ text: `Return this whole file unchanged, except that every thrown Error message must end with a full stop. Code only.\n\n\`\`\`js\n${sourceFile(DOMAINS[i])}\n\`\`\``, tokens: 400 }),
}

const PUZZLES = [
  'Five friends finished a race. Ana beat Ben but not Cy. Dee finished right after Ben. Eli was not last and not first. Give every possible order.',
  'A tank fills by one pipe in 6 hours and by another in 9, and a leak empties it in 18. Both pipes run with the leak open, and the second pipe is shut after 2 hours. When is the tank full?',
  'How many three-digit numbers have digits that sum to 11 and no digit repeated?',
]
WORK.thinking = (i) => ({ text: PUZZLES[i], tokens: 400, thinking: true })
if (opt.think) {
  for (const k of ['writing', 'editing']) {
    const plain = WORK[k]
    WORK[k] = (i) => ({ ...plain(i), tokens: 800, thinking: true })
  }
}
const kinds = opt.work.split(',').map((k) => k.trim())
for (const k of kinds) if (!WORK[k]) fail(`No such kind of work: ${k} (${Object.keys(WORK).join(', ')})`)

async function ask(base, { text, tokens, thinking = false }) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: text }], max_tokens: tokens, temperature: Number(opt.temperature), seed: 1,
      cache_prompt: false, stream: false, chat_template_kwargs: { enable_thinking: thinking },
    }),
    signal: AbortSignal.timeout(300_000),
  })
  const body = await res.json()
  if (!res.ok || !body.timings) throw new Error(body?.error?.message ?? `HTTP ${res.status}`)
  // Otherwise a model that cannot think would be reported as thinking fast.
  if (thinking && !body.choices?.[0]?.message?.reasoning_content) throw new Error('the model did not think')
  return body.timings
}

// ---------------------------------------------------------------------------
// One launch
// ---------------------------------------------------------------------------

async function gpuMiB() {
  try {
    const { stdout } = await execFileAsync('nvidia-smi', ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 10_000 })
    const [used, total] = stdout.split(/\r?\n/)[0].split(',').map((n) => parseInt(n, 10))
    return Number.isFinite(used) && Number.isFinite(total) ? { used, total } : null
  } catch { return null }
}

let child = null
const exited = (c) => c.exitCode !== null || c.signalCode !== null
async function stop() {
  const c = child
  child = null
  if (!c || exited(c)) return
  const gone = new Promise((r) => c.once('exit', r))
  c.kill()
  await Promise.race([gone, sleep(15_000)])
}
process.on('SIGINT', () => { child?.kill(); process.exit(130) })
process.on('exit', () => child?.kill())

const median = (list) => { const s = [...list].sort((a, b) => a - b); return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null }

async function measure(file, variant, help, threads, logFile) {
  const resolved = await resolveMoeCache(launchArgs(file, variant, help, threads), { binaryPath: bin, execFileAsync })
  const args = resolved.args
  const out = { variant: variant.name, flags: variant.flags, args, note: resolved.logLine }
  if (/auto → off/.test(resolved.logLine ?? '')) return { ...out, error: resolved.logLine }

  const before = await gpuMiB()
  const log = fs.createWriteStream(logFile)
  let text = ''
  const started = Date.now()
  const proc = child = spawn(bin, args, { cwd: path.dirname(bin), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let spawnError = null
  proc.on('error', (e) => { spawnError = e })
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (d) => { log.write(d); if (text.length < 2_000_000) text += d })
  let peak = 0
  let polling = true
  const poller = (async () => { while (polling) { peak = Math.max(peak, (await gpuMiB())?.used ?? 0); await sleep(400) } })()

  try {
    const base = `http://127.0.0.1:${args[args.indexOf('--port') + 1]}`
    for (;;) {
      if (spawnError) throw spawnError
      if (exited(proc)) throw new Error(`llama-server exited: ${text.split(/\r?\n/).filter((l) => /\bE\b|error|failed/i.test(l)).slice(-2).join(' | ').slice(0, 400)}`)
      if (Date.now() - started > 300_000) throw new Error('llama-server was not ready after 5 minutes')
      try { if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) })).ok) break } catch { /* still loading */ }
      await sleep(250)
    }
    out.loadSeconds = (Date.now() - started) / 1000
    // Both kinds of step: the first long read after a launch is ~25% slow.
    await ask(base, { text: `${longText(99, 3000)}\n\nList twenty animals, one a line.`, tokens: 64 })
    out.runs = []
    let drafted = 0
    let accepted = 0
    for (const kind of kinds) {
      const prompt = WORK[kind]
      for (let i = 0; i < repeats; i++) {
        const t = await ask(base, prompt(i))
        out.runs.push({ kind, i, readTokens: t.prompt_n, readPerSecond: t.prompt_per_second, wroteTokens: t.predicted_n, writePerSecond: t.predicted_per_second, drafted: t.draft_n ?? 0, accepted: t.draft_n_accepted ?? 0 })
        drafted += t.draft_n ?? 0
        accepted += t.draft_n_accepted ?? 0
      }
    }
    const speeds = (kind, key) => out.runs.filter((r) => r.kind === kind).map((r) => r[key])
    out.reading = median(speeds('reading', 'readPerSecond'))
    out.writing = median(speeds('writing', 'writePerSecond'))
    out.editing = median(speeds('editing', 'writePerSecond'))
    out.thinking = median(speeds('thinking', 'writePerSecond'))
    out.accepted = drafted ? accepted / drafted : null
  } catch (err) {
    out.error = String(err?.message ?? err)
  } finally {
    polling = false
    await poller
    await stop()
    await new Promise((r) => log.end(r))
  }
  out.gpuPeakMiB = peak || null
  out.gpuFreeMiB = before && peak ? before.total - peak : null
  out.gpuBeforeMiB = before?.used ?? null
  // The driver gives memory back a moment after the process is gone.
  for (let i = 0; before && i < 40 && ((await gpuMiB())?.used ?? 0) > before.used + 300; i++) await sleep(250)
  return out
}

// ---------------------------------------------------------------------------
// Run and report
// ---------------------------------------------------------------------------

function table(rows) {
  const base = rows.find((r) => r.variant === 'base')
  const cell = (r, key) => {
    if (!Number.isFinite(r[key])) return '–'
    const diff = r !== base && Number.isFinite(base?.[key]) ? ` (${r[key] >= base[key] ? '+' : ''}${Math.round((r[key] / base[key] - 1) * 100)}%)` : ''
    return `${r[key].toFixed(r[key] < 100 ? 1 : 0)}${diff}`
  }
  const lines = [`| Variant |${kinds.map((k) => ` ${k[0].toUpperCase()}${k.slice(1)} t/s |`).join('')} Drafts kept | GPU peak MiB | GPU free MiB | Load s |`, `|---|${'---|'.repeat(kinds.length + 4)}`]
  for (const r of rows) {
    if (r.error) { lines.push(`| ${r.variant} | ${r.skipped ? 'skipped' : 'failed'}: ${r.error.replace(/\|/g, '/')} |${' |'.repeat(kinds.length + 3)}`); continue }
    lines.push(`| ${r.variant} | ${kinds.map((k) => cell(r, k)).join(' | ')} | ${r.accepted === null ? '–' : `${Math.round(r.accepted * 100)}%`} | ${r.gpuPeakMiB ?? '–'} | ${r.gpuFreeMiB ?? '–'} | ${r.loadSeconds.toFixed(0)} |`)
  }
  const again = rows.find((r) => r.variant === 'base-again')
  const drift = kinds.filter((k) => base?.[k] && again?.[k] && Math.abs(again[k] / base[k] - 1) > 0.1)
  if (drift.length) lines.push('', `**The baseline moved by more than 10% between its two runs (${drift.join(', ')}).** Differences about that size mean nothing here.`)
  return lines.join('\n')
}

const help = await probeServerHelp(bin, { execFileAsync })
const hw = await scanHardware({ execFileAsync, resolveBinary: () => bin })
const threads = Number(opt.threads) || inferenceThreads(hw.cpu)
const gpu = await gpuMiB()
const gpuBytes = (gpu?.total ?? hw.gpu.vram ?? 0) * 1024 ** 2
const plans = opt.model.map((file) => ({ file, ...variantsFor(file, gpuBytes) }))

if (opt.list) {
  for (const p of plans) {
    console.log(`\n${path.basename(p.file)}: ${p.meta?.architecture}, ${(p.bytes / GiB).toFixed(1)} GiB${p.mtp ? ', draft head' : ''}${p.bigMoe ? ', MoE bigger than the GPU' : ''}`)
    for (const v of p.variants) console.log(`  ${v.name.padEnd(14)} ${launchArgs(p.file, v, help, threads).join(' ')}`)
  }
  process.exit(0)
}

if (gpu && gpu.used > gpu.total * 0.25 && !opt.force) fail(`${gpu.used} of ${gpu.total} MiB of GPU memory is already in use. Stop the model in Nest first (or pass --force).`)
try { await fetch(`http://127.0.0.1:${Number(opt.port) + 1}/health`, { signal: AbortSignal.timeout(1000) }); fail(`Port ${Number(opt.port) + 1} is taken; pass another --port.`) } catch { /* free */ }

const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-')
const dir = path.join(here, 'results', stamp)
fs.mkdirSync(dir, { recursive: true })
let report = `# Launch bench ${stamp}\n\n${hw.cpu.name}, ${threads} threads; ${hw.gpu.name}; ${Math.round(hw.memory.total)} GB RAM. Context ${opt.ctx}, batch ${opt.batch}, KV ${opt.kv}, temperature ${opt.temperature}${opt.think ? ', thinking on' : ''}, ${repeats} prompt(s) per kind (median).\n`
const all = []

for (const plan of plans) {
  const name = path.basename(plan.file, '.gguf')
  console.log(`\n${name}`)
  const rows = []
  for (const v of plan.variants) {
    process.stdout.write(`  ${v.name} ... `)
    const freeRam = os.freemem()
    let row
    const inRam = v.noMmap || /--no-mmap|(?:--load-mode|-lm)[ =]none/.test(v.flags)
    const ramBytes = inRam ? plan.bytes - onDemandTableBytes(plan.file) + GiB : 0
    if (ramBytes > freeRam) {
      // The whole file is counted though some of it goes to the GPU: that is margin.
      // An engram table is not: it stays in the file.
      // Past free RAM the system pages, which measures the disk and can hang the computer.
      row = { variant: v.name, flags: v.flags, skipped: true, error: `needs ${(ramBytes / GiB).toFixed(1)} GiB of free RAM, ${(freeRam / GiB).toFixed(1)} free` }
    } else {
      row = await measure(plan.file, v, help, threads, path.join(dir, `${name}-${v.name}.log`))
    }
    rows.push(row)
    console.log(row.error ?? `${kinds.map((k) => `${k} ${row[k].toFixed(row[k] < 100 ? 1 : 0)}`).join(', ')} t/s, ${row.gpuFreeMiB ?? '?'} MiB free`)
    all.push({ model: name, ...row })
    fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify({ options: opt, bin, hardware: hw, runs: all }, null, 2))
  }
  report += `\n## ${name}\n\n${table(rows)}\n`
  const notes = rows.filter((r) => r.note && !r.error).map((r) => `- ${r.variant}: ${r.note}`)
  if (notes.length) report += `\n${notes.join('\n')}\n`
  fs.writeFileSync(path.join(dir, 'summary.md'), report)
}
console.log(`\n${report}\nWritten to ${dir}`)
