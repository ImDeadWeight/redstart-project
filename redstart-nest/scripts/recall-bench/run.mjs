// =============================================================================
// Recall bench runner (agent-memory plan, Phase 0.1)
// =============================================================================
//   node scripts/recall-bench/run.mjs --model-label "<model file>"
//     [--selection-only] [--think on|off] [--cases <dir or glob>]
//     [--repeat n] [--port 19081] [--out <dir>] [--recall on|off]
//     [--embed <port>]
//
// --embed recalls by meaning too (plan Phase 3.3, D12): the latest message
// and every memory are embedded by the sidecar on that port (Nest's is
// 19084) and handed to the selection as the daemon's vector cache would.
// Each run records the cosine of every memory to the latest message, which
// is what RECALL_COSINE_FLOOR is set from.
//
// --recall off sends no recall note: the selection as it was before plan
// Phase 2 (the bench runs at the budget floor, so the blocks are the same),
// for a before row on the same code and model.
//
// Two layers, scored apart:
//   selection  does the memory the last message needs reach its request? The
//              daemon's own selection (lib/select.mjs), no model. Also in CI
//              (scripts/test-recall-bench.mjs).
//   use        given that request, does the model's answer use the memory?
//              Cases with a `question` only. The system prompt is the
//              daemon's composePrompt with the memory blocks the selection
//              chose and no tools, so recall is tested on what is in the
//              request, not on a memory_search call.
//
// --port is llama-server's own port (Nest's gateway port + 1). Nothing is
// saved in Nest. Results go to results/ (ignored by git); the row worth
// keeping goes in docs/notes/agent-bench-results.md under "Recall bench".
// =============================================================================

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findCaseFiles, loadCase, caseWorld } from './lib/case-file.mjs'
import { promptMemories, selectionVerdict, useVerdict } from './lib/select.mjs'
import { composePrompt } from '../../daemon/system-prompt.mjs'
import { placeRecallNote, latestUserText } from '../../daemon/completion-prompt.mjs'
import { cosineSimilarity } from '../../daemon/memory-storage.mjs'
import { embedTexts } from '../../daemon/embed-server.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const MODEL_TIMEOUT_MS = 180000
export const ANSWER_MAX_TOKENS = 600
export const THINK_MAX_TOKENS = 4096

const FLAGS = { '--model-label': 'modelLabel', '--think': 'think', '--cases': 'cases', '--repeat': 'repeat', '--port': 'port', '--out': 'out', '--recall': 'recall', '--embed': 'embed' }

export function parseArgs(argv) {
  const opts = { think: 'off', cases: path.join(here, 'cases'), repeat: 1, port: 19081, selectionOnly: false, modelLabel: null, recall: 'on' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--selection-only') { opts.selectionOnly = true; continue }
    const key = FLAGS[a]
    if (!key) throw new Error(`unknown flag ${a}`)
    const v = argv[++i]
    if (v === undefined) throw new Error(`${a} needs a value`)
    opts[key] = v
  }
  if (!opts.selectionOnly && !opts.modelLabel) throw new Error('--model-label is required (or --selection-only)')
  if (opts.think !== 'on' && opts.think !== 'off') throw new Error('--think is on or off')
  if (opts.recall !== 'on' && opts.recall !== 'off') throw new Error('--recall is on or off')
  opts.repeat = Number(opts.repeat)
  opts.port = Number(opts.port)
  if (!Number.isInteger(opts.repeat) || opts.repeat < 1) throw new Error('--repeat must be a positive integer')
  return opts
}

/**
 * The chat-completions body for the use layer: the composed system prompt
 * with the selected memories, the chat, and the recall note at the end of
 * the latest user message (plan D11), placed by the gateway's own code.
 */
export function buildAnswerRequest(world, picked, { think = 'off' } = {}) {
  const { prompt } = composePrompt({
    config: { memory: { enabled: true } },
    memories: picked.memories ?? [],
    memoriesOmitted: picked.memoriesOmitted ?? 0,
    project: world.project,
    projectMemories: picked.projectMemories ?? [],
    projectMemoriesOmitted: picked.projectMemoriesOmitted ?? 0,
    toolNames: [],
    now: world.now,
  })
  const messages = placeRecallNote([{ role: 'system', content: prompt }, ...world.messages.map((m) => ({ ...m }))], picked.recallNote)
  const on = think === 'on'
  return {
    messages,
    stream: false,
    temperature: 0.2,
    max_tokens: on ? THINK_MAX_TOKENS : ANSWER_MAX_TOKENS,
    enable_thinking: on,
    chat_template_kwargs: { enable_thinking: on },
  }
}

export function upstreamCaller(port, timeoutMs = MODEL_TIMEOUT_MS) {
  return async (body) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`the model server answered ${res.status}`)
    const json = await res.json()
    const content = json?.choices?.[0]?.message?.content
    if (typeof content !== 'string') throw new Error('the model returned no content')
    return { answer: content, tokens: json?.usage?.completion_tokens ?? null }
  }
}

/** One case, once: always the selection verdict; the use verdict when asked and the case has a question. */
export async function runCase(c, callModel, { think = 'off', runIndex = 0, recall = 'on', embed = null } = {}) {
  const world = caseWorld(c)
  const sem = embed ? await caseVectors(world, embed) : { queryVector: null, vectors: null, cosines: null }
  const picked = promptMemories(world, { budgetChars: c.budgetChars, recall: recall === 'on', queryVector: sem.queryVector, vectors: sem.vectors })
  const selection = selectionVerdict(c, picked)
  const out = {
    caseId: c.id, run: runIndex, knownMiss: c.knownMiss ?? null,
    selection, blockIds: picked.blockIds, recallIds: picked.recallIds,
    ...(sem.cosines ? { cosines: sem.cosines } : {}),
    use: null, answer: null, error: null, ms: 0, tokens: null,
  }
  if (!callModel || !c.question) return out
  const started = Date.now()
  try {
    const r = await callModel(buildAnswerRequest(world, picked, { think }))
    out.answer = r.answer
    out.tokens = r.tokens ?? null
    out.use = useVerdict(c, r.answer)
  } catch (err) {
    out.error = err.message
    out.use = { pass: false, reason: `error: ${err.message}` }
  }
  out.ms = Date.now() - started
  return out
}

/**
 * The latest message's vector and every memory's, as the daemon's cache
 * would hold them, plus each memory's cosine to the message (best first).
 * `embed(texts)` resolves to vectors or null; null fails the run loudly: a
 * --embed run without vectors would score as keyword-only and look fine.
 */
export async function caseVectors(world, embed) {
  const latest = latestUserText(world.messages)
  const all = [...world.userMemories, ...(world.projectMemories ?? [])]
  if (!latest || all.length === 0) return { queryVector: null, vectors: new Map(), cosines: [] }
  const out = await embed([latest, ...all.map((m) => m.text)])
  if (!Array.isArray(out) || out.length !== all.length + 1) throw new Error('the embedding server returned no vectors')
  const [queryVector, ...mv] = out
  const vectors = new Map(all.map((m, i) => [m.id, mv[i]]))
  const cosines = all
    .map((m, i) => ({ id: m.id, cos: Math.round(cosineSimilarity(queryVector, mv[i]) * 1000) / 1000 }))
    .sort((a, b) => b.cos - a.cos)
    .slice(0, 8)
  return { queryVector, vectors, cosines }
}

export function summarize(runs) {
  const used = runs.filter((r) => r.use)
  return {
    runs: runs.length,
    selectionPass: runs.filter((r) => r.selection.pass).length,
    knownMisses: runs.filter((r) => r.knownMiss).length,
    useRuns: used.length,
    usePass: used.filter((r) => r.use.pass).length,
    // The use layer split by whether selection got the memory there: a miss
    // with the memory in the request is the model's; without, the selection's.
    useWhenReached: { runs: used.filter((r) => r.selection.pass).length, pass: used.filter((r) => r.selection.pass && r.use.pass).length },
    useWhenMissed: { runs: used.filter((r) => !r.selection.pass).length, pass: used.filter((r) => !r.selection.pass && r.use.pass).length },
    errors: runs.filter((r) => r.error).length,
  }
}

export function summaryMarkdown(s, meta) {
  const frac = (o) => `${o.pass}/${o.runs}`
  return [
    `# Recall bench — ${meta.modelLabel ?? 'selection only'}`,
    '',
    `${meta.date} · commit ${meta.commit} · think ${meta.think} · ${s.runs} runs (${meta.caseCount} cases × ${meta.repeat})${meta.modelFile ? ` · model file ${meta.modelFile}` : ''}`,
    '',
    `- Selection: ${s.selectionPass}/${s.runs} reach the request (${s.knownMisses} runs of cases marked knownMiss).`,
    ...(s.useRuns ? [
      `- Use: ${s.usePass}/${s.useRuns} answers use the memory; ${frac(s.useWhenReached)} when it was in the request, ${frac(s.useWhenMissed)} when it was not.`,
      `- Model errors: ${s.errors}.`,
      '',
      'Row for docs/notes/agent-bench-results.md, "Recall bench":',
      '',
      `| ${meta.date} | ${meta.modelLabel} | think ${meta.think} | ${meta.commit} | ${s.selectionPass}/${s.runs} | ${s.usePass}/${s.useRuns} | ${frac(s.useWhenReached)} | ${frac(s.useWhenMissed)} |`,
    ] : []),
  ].join('\n') + '\n'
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
  let call = null
  let file = null
  if (!opts.selectionOnly) {
    call = callModel ?? upstreamCaller(opts.port)
    file = callModel ? null : await modelFile(opts.port)
    if (!callModel && !file) throw new Error(`cannot reach llama-server on port ${opts.port}: start Nest with a model loaded (--port is the gateway port + 1), or pass --selection-only`)
  }

  const embed = opts.embed ? (texts) => embedTexts(texts, { port: Number(opts.embed), timeoutMs: 30000 }) : null

  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const label = opts.modelLabel ?? 'selection-only'
  const outDir = path.resolve(opts.out ?? path.join(here, 'results', `${stamp}-${label.replace(/[^A-Za-z0-9_.-]+/g, '_')}-think-${opts.think}`))
  fs.mkdirSync(outDir, { recursive: true })
  log(`recall-bench: ${cases.length} case(s) × ${opts.repeat}${opts.selectionOnly ? ', selection only' : `, think ${opts.think}, model "${label}"`}${opts.recall === 'off' ? ', recall off' : ''}${embed ? `, vectors from :${opts.embed}` : ''}`)

  const runs = []
  const repeat = opts.selectionOnly ? 1 : opts.repeat // selection is deterministic
  for (let rep = 0; rep < repeat; rep++) {
    for (const c of cases) {
      const r = await runCase(c, call, { think: opts.think, runIndex: rep, recall: opts.recall, embed })
      runs.push(r)
      fs.appendFileSync(path.join(outDir, 'runs.jsonl'), JSON.stringify(r) + '\n')
      const sel = r.selection.pass ? 'reach' : 'MISS '
      const use = r.use ? (r.use.pass ? '  used' : '  UNUSED') : ''
      log(`  ${sel}${use}  ${c.id}${r.knownMiss ? '  [known miss]' : ''}${r.selection.pass ? '' : `  (${r.selection.reason})`}${r.use && !r.use.pass ? `  (${r.use.reason})` : ''}`)
      if (r.cosines) log(`          cos: ${r.cosines.map((x) => `${x.id} ${x.cos}`).join(', ')}`)
    }
  }
  const summary = summarize(runs)
  const meta = { date: now.toISOString().slice(0, 10), modelLabel: `${opts.modelLabel ?? (opts.selectionOnly ? 'selection-only' : '')}${opts.recall === 'off' ? ' (recall off)' : ''}${embed ? ' (vectors)' : ''}` || opts.modelLabel, modelFile: file, think: opts.think, commit: commitInfo(), caseCount: cases.length, repeat }
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify({ meta, summary }, null, 2))
  const md = summaryMarkdown(summary, meta)
  fs.writeFileSync(path.join(outDir, 'summary.md'), md)
  log(`\n${md}`)
  log(`Written to ${outDir}`)
  return { summary, outDir, runs }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`recall-bench: ${err.message}`)
    process.exit(1)
  })
}
