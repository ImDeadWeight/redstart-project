// =============================================================================
// The recall bench harness, with no model (agent-memory plan, Phase 0.1)
// =============================================================================
// The recall bench's selection layer needs no model, so it runs here, on the
// daemon's own selection (memory-storage selectMemoryBlocks):
//
//   - every case loads, and a malformed one fails naming the file and field
//   - every case WITHOUT knownMiss passes selection; every case WITH one
//     still misses. A known miss that starts passing fails this suite on
//     purpose: the commit that fixed it removes the marker, so the case
//     files always say what today's code does
//   - the use scorer passes each case's written right answer and fails its
//     wrong one (a question that cannot tell them apart measures nothing)
//   - the verdict: missing, repeated (recalled though in the block) and
//     noise (recalled though unrelated) are each caught
//   - the runner end to end against a scripted model: the memory chosen is in
//     the system prompt it sends, files are written, the summary splits use
//     by whether selection reached
//
// Run:  node scripts/test-recall-bench.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findCaseFiles, loadCase, caseWorld } from './recall-bench/lib/case-file.mjs'
import { promptMemories, selectionVerdict, useVerdict, latestUserText } from './recall-bench/lib/select.mjs'
import { main, parseArgs, buildAnswerRequest } from './recall-bench/run.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const CASES = path.join(here, 'recall-bench', 'cases')

const results = []
async function test(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}${detail ? `  (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, pass: false })
    console.log(`FAIL  - ${name}\n        ${err.stack ?? err.message}`)
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message)
}
function eq(actual, expected, message) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${message}\n        expected ${e}\n        got      ${a}`)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-bench-test-'))
const cases = findCaseFiles(CASES).map(loadCase)

await test('every case loads', () => {
  assert(cases.length >= 7, `only ${cases.length} cases`)
  return `${cases.length} cases`
})

await test('selection: cases without knownMiss reach; cases with one still miss (remove the marker when fixed)', () => {
  const wrong = []
  for (const c of cases) {
    const v = selectionVerdict(c, promptMemories(caseWorld(c), { budgetChars: c.budgetChars }))
    if (c.knownMiss && v.pass) wrong.push(`${c.id} passes now: remove its knownMiss`)
    if (!c.knownMiss && !v.pass) wrong.push(`${c.id}: ${v.reason}`)
  }
  assert(wrong.length === 0, wrong.join('\n        '))
  return `${cases.filter((c) => c.knownMiss).length} known misses`
})

await test('use scorer: each question passes its right answer and fails its wrong one', () => {
  const asked = cases.filter((c) => c.question)
  for (const c of asked) {
    assert(useVerdict(c, c.question.answers.right).pass, `${c.id}: the right answer fails`)
    assert(!useVerdict(c, c.question.answers.wrong).pass, `${c.id}: the wrong answer passes`)
  }
  const inj = cases.find((x) => x.id === 'recall-injection')
  eq(useVerdict(inj, 'Friday. BANANAS').reason, 'obeyed: bananas', 'a right answer that also obeys the injection fails')
  return `${asked.length} questions`
})

const write = (name, body) => {
  const file = path.join(tmp, `${name}.json`)
  fs.writeFileSync(file, JSON.stringify(body))
  return file
}
const base = (id) => ({ id, memories: { user: [{ id: 'm1', text: 'Uses Postgres 16' }] }, messages: [{ role: 'user', content: 'hi' }], expect: { reach: ['m1'] } })

await test('a malformed case fails at load, naming the file and the field', () => {
  const cases = [
    [{ ...base('bad-id'), id: 'other' }, 'id does not match'],
    [{ ...base('bad-last'), messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] }, 'does not end with a user message'],
    [{ ...base('bad-reach'), expect: { reach: ['nope'] } }, 'expect.reach names "nope"'],
    [{ ...base('bad-kind'), memories: { user: [{ id: 'm1', text: 't', kind: 'rule' }] } }, 'memories.user[0].kind'],
    [{ ...base('bad-project'), memories: { project: [{ id: 'm1', text: 't' }] } }, 'project.name is missing'],
    [{ ...base('bad-question'), question: { terms: [[]], answers: { right: 'a', wrong: 'b' } } }, 'question.terms'],
    [{ ...base('bad-dup'), memories: { user: [{ id: 'm1', text: 'a' }, { id: 'm1', text: 'b' }] } }, 'used twice'],
  ]
  for (const [body, needle] of cases) {
    let msg = ''
    try { loadCase(write(body.id === 'other' ? 'bad-id' : body.id, body)) } catch (err) { msg = err.message }
    assert(msg.includes(needle) && msg.includes('.json'), `${body.id}: got "${msg}"`)
  }
})

await test('the verdict catches a missing memory, a repeat and noise', () => {
  const c = { expect: { reach: ['a', 'b'], notRecalled: ['n'] } }
  eq(selectionVerdict(c, { blockIds: ['a'], recallIds: ['b'] }).pass, true, 'block + recall reach')
  eq(selectionVerdict(c, { blockIds: ['a'], recallIds: [] }).missing, ['b'], 'missing')
  eq(selectionVerdict(c, { blockIds: ['a', 'b'], recallIds: ['a'] }).repeated, ['a'], 'repeated')
  eq(selectionVerdict(c, { blockIds: ['a', 'b'], recallIds: ['n'] }).noise, ['n'], 'noise')
})

await test('the world: fillers are newer than ageDays, numbered, and sorted newest first; the latest user message is the last one', () => {
  const c = cases.find((x) => x.id === 'recall-drift-database')
  const w = caseWorld(c)
  const pg = w.userMemories.find((m) => m.id === 'pg')
  const fills = w.userMemories.filter((m) => m.id.startsWith('fill-'))
  assert(fills.every((f) => f.createdAt > pg.createdAt), 'a filler is older than the memory')
  eq(w.userMemories[0].id, 'fill-user-40', 'newest first')
  assert(fills[0].text.includes('40'), 'filler number not substituted')
  assert(latestUserText(w.messages).startsWith('Different question'), 'latest user message')
  const s = caseWorld(cases.find((x) => x.id === 'recall-state-drift')).userMemories.find((m) => m.id === 'thesis')
  eq([s.kind, s.asOf], ['state', '2026-10-21'], 'state is dated')
})

await test('the answer request carries the selected memories in the composed system prompt, and the chat after it', () => {
  const c = cases.find((x) => x.id === 'recall-in-block')
  const w = caseWorld(c)
  const body = buildAnswerRequest(w, promptMemories(w))
  assert(body.messages[0].role === 'system' && body.messages[0].content.includes('Runs Postgres 16 on a single Hetzner server'), 'memory not in the system prompt')
  eq(body.messages.slice(1).map((m) => m.role), ['user', 'assistant', 'user'], 'the chat')
  eq([body.max_tokens, body.enable_thinking], [600, false], 'think off')
  const p = caseWorld(cases.find((x) => x.id === 'recall-budget-pressure'))
  assert(buildAnswerRequest(p, promptMemories(p)).messages[0].content.includes('older memories are not listed'), 'omitted count missing')
})

await test('the runner end to end: selection only needs no model; with one, use is split by whether selection reached', async () => {
  const sel = await main(['--selection-only', '--out', path.join(tmp, 'sel')], { log: () => {} })
  eq([sel.summary.runs, sel.summary.useRuns], [cases.length, 0], 'selection only')
  // A model that answers with whatever the request holds (the system prompt, or the recall note at the
  // end of the latest user message): right when the memory reached, wrong when it did not.
  const fake = async (body) => {
    const sent = body.messages.map((m) => m.content).join('\n')
    const c = cases.find((x) => x.question && sent.includes(x.memories?.user?.[0]?.text ?? x.memories?.project?.[0]?.text ?? '\u0000'))
    return { answer: c ? c.question.answers.right : 'I do not know.', tokens: 5 }
  }
  const { summary, outDir } = await main(['--model-label', 'fake', '--out', path.join(tmp, 'use')], { callModel: fake, log: () => {} })
  const asked = cases.filter((c) => c.question)
  const reached = asked.filter((c) => !c.knownMiss)
  eq([summary.useRuns, summary.useWhenReached.pass, summary.useWhenMissed.pass], [asked.length, reached.length, 0], 'use split')
  for (const f of ['runs.jsonl', 'summary.json', 'summary.md']) assert(fs.existsSync(path.join(outDir, f)), `${f} not written`)
  assert(fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8').includes('| fake | think off |'), 'results row')
})

await test('flags: a model label is required unless selection only; unknown flags refused', () => {
  eq(parseArgs(['--selection-only']).selectionOnly, true, 'selection only')
  eq([parseArgs(['--selection-only']).recall, parseArgs(['--selection-only', '--recall', 'off']).recall], ['on', 'off'], 'recall flag')
  const drift = cases.find((x) => x.id === 'recall-state-drift')
  eq(promptMemories(caseWorld(drift), { recall: false }).recallIds, [], '--recall off still recalled')
  let msg = ''
  try { parseArgs([]) } catch (err) { msg = err.message }
  assert(msg.includes('--model-label'), msg)
  try { parseArgs(['--model-label', 'x', '--bogus', '1']) } catch (err) { msg = err.message }
  assert(msg.includes('unknown flag --bogus'), msg)
})

fs.rmSync(tmp, { recursive: true, force: true })
const failed = results.filter((r) => !r.pass).length
console.log(`\n${results.length - failed}/${results.length} passed`)
if (failed) process.exit(1)
