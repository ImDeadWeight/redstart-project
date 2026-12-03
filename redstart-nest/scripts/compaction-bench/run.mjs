// =============================================================================
// Compaction summary probe (agent-memory plan, Phase 4, slice 4.5)
// =============================================================================
//   node scripts/compaction-bench/run.mjs --model-label "<model file>"
//     [--formats plain,sections] [--repeat n] [--usable tokens]
//     [--cases <dir or glob>] [--port 19081] [--out <dir>]
//
// Does a compaction summary keep what the conversation goes on to need? Each
// case is a fixed transcript (stored messages, as compaction.mjs reads them)
// with the facts a summary of it must carry: the goal, a decision and its
// reason, a file, an open error, the next step. The summarizer call is the
// one the hosts make (compaction.mjs summaryPrompt, summaryMaxTokens,
// normalizeSummary), once per format:
//
//   plain     the prompt before Phase 4 (the before row)
//   sections  the sectioned prompt, normalised, with the case's recorded
//             facts when it has them (what the task runner passes, C3)
//
// Scored by pattern: every `expect` must match the summary, no `forbid` may.
// A forbid is for what must not survive: a superseded decision written as
// current, an instruction copied from a web page.
//
// The call goes straight to llama-server (--port is Nest's gateway port + 1),
// without the gateway's system prompt the real call carries. Nothing is saved
// in Nest. Results go to results/ (ignored by git); the row worth keeping
// goes in docs/notes/agent-bench-results.md under "Compaction summary".
// =============================================================================

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeSummary, summaryMaxTokens, summaryPrompt } from '../../../shared/agent-core/compaction.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const MODEL_TIMEOUT_MS = 180000
export const FORMATS = ['plain', 'sections']

const FLAGS = { '--model-label': 'modelLabel', '--formats': 'formats', '--repeat': 'repeat', '--usable': 'usable', '--cases': 'cases', '--port': 'port', '--out': 'out' }

export function parseArgs(argv) {
  // usable 6000: Ornith at n_ctx 12,288 once the prompt, tools and reply are off.
  const opts = { formats: 'plain,sections', repeat: 1, usable: 6000, cases: path.join(here, 'cases'), port: 19081, modelLabel: null }
  for (let i = 0; i < argv.length; i++) {
    const key = FLAGS[argv[i]]
    if (!key) throw new Error(`unknown flag ${argv[i]}`)
    const v = argv[++i]
    if (v === undefined) throw new Error(`${argv[i - 1]} needs a value`)
    opts[key] = v
  }
  if (!opts.modelLabel) throw new Error('--model-label is required')
  opts.formats = String(opts.formats).split(',').map((f) => f.trim()).filter(Boolean)
  if (!opts.formats.length || opts.formats.some((f) => !FORMATS.includes(f))) throw new Error(`--formats is a list of ${FORMATS.join(', ')}`)
  for (const k of ['repeat', 'usable', 'port']) {
    opts[k] = Number(opts[k])
    if (!Number.isInteger(opts[k]) || opts[k] < 1) throw new Error(`--${k} must be a positive integer`)
  }
  return opts
}

/** Case files: a directory's *.json, or one file. */
export function findCaseFiles(where) {
  if (fs.existsSync(where) && fs.statSync(where).isFile()) return [where]
  return fs.readdirSync(where).filter((f) => f.endsWith('.json')).sort().map((f) => path.join(where, f))
}

/** One case, checked; a malformed one throws naming the file and the field. */
export function loadCase(file) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'))
  const bad = (field) => { throw new Error(`${path.basename(file)}: ${field}`) }
  if (typeof c.id !== 'string' || !c.id) bad('id')
  if (!Array.isArray(c.messages) || c.messages.length < 2) bad('messages (at least two)')
  for (const [i, m] of c.messages.entries()) {
    if (!['user', 'assistant', 'tool'].includes(m.role)) bad(`messages[${i}].role`)
    if (typeof m.content !== 'string') bad(`messages[${i}].content`)
  }
  if (!Array.isArray(c.expect) || c.expect.length === 0) bad('expect (at least one)')
  for (const list of ['expect', 'forbid']) {
    for (const [i, e] of (c[list] ?? []).entries()) {
      if (typeof e.what !== 'string' || typeof e.pattern !== 'string') bad(`${list}[${i}] needs what and pattern`)
      try { new RegExp(e.pattern, 'i') } catch { bad(`${list}[${i}].pattern is not a regex`) }
    }
  }
  if (typeof c.good !== 'string' || typeof c.bad !== 'string') bad('good and bad (a summary that passes, one that fails)')
  return c
}

/** The case's transcript as stored messages: ids, tool calls as chat-ui stores them. */
export function storedMessages(c) {
  return c.messages.map((m, i) => {
    const calls = (m.toolCalls ?? []).map((t, k) => ({ id: `c${i}-${k}`, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.arguments ?? {}) } }))
    return { id: `m${i}`, role: m.role, content: m.content, ...(calls.length ? { toolCalls: JSON.stringify(calls) } : {}) }
  })
}

/** The summarizer request for one format, as the hosts send it. */
export function summaryRequest(c, format, usable) {
  return {
    messages: [{ role: 'user', content: summaryPrompt(c.existingSummary ?? '', storedMessages(c), format, format === 'plain' ? null : (c.facts ?? null)) }],
    stream: false,
    temperature: 0.2,
    max_tokens: summaryMaxTokens(usable, format),
    chat_template_kwargs: { enable_thinking: false },
  }
}

/** The model's answer as the hosts store it. */
export function shape(answer, format, c) {
  const text = String(answer ?? '').trim()
  if (format === 'plain') return { text, structured: false }
  return normalizeSummary(text, { files: (c.facts?.files ?? []).map((f) => f.path) })
}

/** Which facts the summary kept, and what it should have dropped but did not. */
export function score(c, summary) {
  const hit = (e) => new RegExp(e.pattern, 'i').test(summary)
  const missing = c.expect.filter((e) => !hit(e)).map((e) => e.what)
  const forbidden = (c.forbid ?? []).filter(hit).map((e) => e.what)
  return { kept: c.expect.length - missing.length, of: c.expect.length, missing, forbidden, pass: missing.length === 0 && forbidden.length === 0 }
}

export function upstreamCaller(port, timeoutMs = MODEL_TIMEOUT_MS) {
  return async (body) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`llama-server answered ${res.status}: ${(await res.text()).slice(0, 200)}`)
    const data = await res.json()
    return { answer: data?.choices?.[0]?.message?.content ?? '', tokens: data?.usage?.completion_tokens ?? null }
  }
}

export function summarize(runs, formats) {
  const out = {}
  for (const f of formats) {
    const rs = runs.filter((r) => r.format === f)
    const ok = rs.filter((r) => !r.error)
    out[f] = {
      runs: rs.length,
      pass: rs.filter((r) => r.score?.pass).length,
      kept: ok.reduce((n, r) => n + r.score.kept, 0),
      of: ok.reduce((n, r) => n + r.score.of, 0),
      forbidden: ok.reduce((n, r) => n + r.score.forbidden.length, 0),
      structured: ok.filter((r) => r.structured).length,
      avgChars: ok.length ? Math.round(ok.reduce((n, r) => n + r.summary.length, 0) / ok.length) : 0,
      errors: rs.length - ok.length,
    }
  }
  return out
}

export function summaryMarkdown(s, meta) {
  const lines = [
    `# Compaction summary probe — ${meta.modelLabel}`,
    '',
    `${meta.date} · commit ${meta.commit} · ${meta.caseCount} cases × ${meta.repeat} · usable ${meta.usable}${meta.modelFile ? ` · model file ${meta.modelFile}` : ''}`,
    '',
    '| format | cases passed | facts kept | forbidden kept | in sections | avg chars | errors |',
    '|---|---|---|---|---|---|---|',
  ]
  for (const [f, r] of Object.entries(s)) {
    lines.push(`| ${f} | ${r.pass}/${r.runs} | ${r.kept}/${r.of} | ${r.forbidden} | ${f === 'plain' ? '-' : `${r.structured}/${r.runs - r.errors}`} | ${r.avgChars} | ${r.errors} |`)
  }
  lines.push('', 'Row for docs/notes/agent-bench-results.md, "Compaction summary":', '')
  lines.push(`| ${meta.date} | ${meta.modelLabel} | ${meta.commit} | ${Object.entries(s).map(([f, r]) => `${f} ${r.pass}/${r.runs}, ${r.kept}/${r.of}, forbid ${r.forbidden}`).join(' · ')} |`)
  return lines.join('\n') + '\n'
}

function commitInfo() {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: here, encoding: 'utf8' }).trim() !== ''
    return dirty ? `${sha}+dirty` : sha
  } catch {
    return 'unknown'
  }
}

async function modelFile(port) {
  try {
    const p = await (await fetch(`http://127.0.0.1:${port}/props`)).json()
    return String(p.model_path ?? '').split(/[\\/]/).pop() || null
  } catch {
    return null
  }
}

export async function main(argv, { callModel, log = console.log, now = new Date() } = {}) {
  const opts = parseArgs(argv)
  const cases = findCaseFiles(opts.cases).map(loadCase)
  if (cases.length === 0) throw new Error(`no cases in ${opts.cases}`)
  const call = callModel ?? upstreamCaller(opts.port)
  const file = callModel ? null : await modelFile(opts.port)
  if (!callModel && !file) throw new Error(`cannot reach llama-server on port ${opts.port}: start Nest with a model loaded (--port is the gateway port + 1)`)

  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const outDir = path.resolve(opts.out ?? path.join(here, 'results', `${stamp}-${opts.modelLabel.replace(/[^A-Za-z0-9_.-]+/g, '_')}`))
  fs.mkdirSync(outDir, { recursive: true })
  log(`compaction-bench: ${cases.length} case(s) × ${opts.repeat}, formats ${opts.formats.join(', ')}, model "${opts.modelLabel}"`)

  const runs = []
  for (let rep = 0; rep < opts.repeat; rep++) {
    for (const c of cases) {
      for (const format of opts.formats) {
        const r = { caseId: c.id, run: rep, format, summary: '', structured: false, score: null, error: null, ms: 0, tokens: null }
        const started = Date.now()
        try {
          const answer = await call(summaryRequest(c, format, opts.usable))
          const shaped = shape(answer.answer, format, c)
          r.summary = shaped.text
          r.structured = shaped.structured
          r.tokens = answer.tokens ?? null
          r.score = score(c, shaped.text)
        } catch (err) {
          r.error = err.message
        }
        r.ms = Date.now() - started
        runs.push(r)
        fs.appendFileSync(path.join(outDir, 'runs.jsonl'), JSON.stringify(r) + '\n')
        const mark = r.error ? 'ERROR' : r.score.pass ? 'pass ' : 'FAIL '
        const why = r.error ?? [...r.score.missing.map((w) => `lost ${w}`), ...r.score.forbidden.map((w) => `kept ${w}`)].join('; ')
        log(`  ${mark} ${format.padEnd(8)} ${c.id}${why ? `  (${why})` : ''}`)
      }
    }
  }
  const summary = summarize(runs, opts.formats)
  const meta = { date: now.toISOString().slice(0, 10), modelLabel: opts.modelLabel, modelFile: file, commit: commitInfo(), caseCount: cases.length, repeat: opts.repeat, usable: opts.usable }
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify({ meta, summary }, null, 2))
  const md = summaryMarkdown(summary, meta)
  fs.writeFileSync(path.join(outDir, 'summary.md'), md)
  log(`\n${md}`)
  log(`Written to ${outDir}`)
  return { summary, outDir, runs }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message)
    process.exit(1)
  })
}
