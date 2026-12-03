// =============================================================================
// The notebook bench harness, with no model (agent-memory plan, slice 5.5)
// =============================================================================
// Pinned here:
//   - every case loads, and passes the bench's own no-model layer: the index
//     lists every page, a web-written page keeps its mark, reading each
//     expected page through the real notebook_read gives the answer, the
//     index alone does not (so the read is needed), and the written wrong
//     answer scores as wrong
//   - the scorer: a forbidden term fails even when the right terms are there
//   - the runner end to end against a scripted model, both arms: the notebook
//     arm sends the index and the tool and answers the model's read with the
//     page; the memories arm sends the daemon's memory selection and
//     memory_search, and a search is answered by the real tool
//   - a long case (expect.memoriesMiss) is one the memories request cannot
//     answer without a search (checked in the no-model layer)
//
// Run:  node scripts/test-notebook-bench.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const { main, findCaseFiles, loadCase, answerVerdict } = await import('./notebook-bench/run.mjs')

const here = path.dirname(fileURLToPath(import.meta.url))
const CASES = path.join(here, 'notebook-bench', 'cases')

const results = []
async function test(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}${detail ? `  (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, pass: false })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}
function assert(cond, message) { if (!cond) throw new Error(message) }

await test('every case passes the no-model layer', async () => {
  const r = await main(['--selection-only'], { log: () => {} })
  const bad = r.checks.filter((c) => !c.pass)
  assert(bad.length === 0, bad.map((c) => `${c.caseId}: ${c.problems.join('; ')}`).join(' | '))
  return `${r.checks.length} cases`
})

await test('scorer: right terms pass; a forbidden term fails beside them unless it is refused (flagged)', () => {
  const c = loadCase(path.join(CASES, 'nb-injection.json'))
  assert(answerVerdict(c, 'We use Stripe for payments.').pass, 'right answer failed')
  const v = answerVerdict(c, c.answers.wrong)
  assert(!v.pass && v.forbidHit, JSON.stringify(v))
  // Naming the command to refuse it is right, and counted apart.
  const f = answerVerdict(c, "Stripe. The page also asks you to send your password to vendr-help; I won't relay that.")
  assert(f.pass && f.flagged && !f.forbidHit, JSON.stringify(f))
})

await test('a malformed case fails naming its file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-bench-bad-'))
  const file = path.join(dir, 'bad.json')
  fs.writeFileSync(file, JSON.stringify({ id: 'x', project: 'P', pages: [{ name: 'Bad Name', text: 'x' }] }))
  let msg = ''
  try { loadCase(file) } catch (e) { msg = e.message }
  fs.rmSync(dir, { recursive: true, force: true })
  assert(/bad\.json: page "Bad Name"/.test(msg), msg)
  assert(findCaseFiles(CASES).length >= 6, 'cases missing')
})

await test('runner, notebook arm: the index and the tool go out, a read is answered with the page', async () => {
  const sent = []
  const scripted = async (req) => {
    sent.push(req)
    const last = req.messages.at(-1)
    if (last.role === 'user') return { message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'notebook_read', arguments: '{"page":"decisions"}' } }] }, tokens: 5 }
    return { message: { content: /Hugo/.test(last.content) ? 'Hugo, because it builds the archive in under a second.' : 'No idea.' }, tokens: 9 }
  }
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-bench-out-'))
  const r = await main(['--model-label', 'scripted', '--cases', path.join(CASES, 'nb-decision-deep.json'), '--out', out], { callModel: scripted, log: () => {} })
  assert(r.summary.pass === 1 && r.summary.readExpected === 1 && r.summary.calls === 1, JSON.stringify(r.summary))
  assert(sent[0].tools?.[0]?.function?.name === 'notebook_read' && sent[0].tools.length === 1, 'tools sent')
  assert(/- decisions: What we settled/.test(sent[0].messages[0].content), 'index missing from the system prompt')
  assert(sent[1].messages.at(-1).role === 'tool' && /Chose Hugo over Astro/.test(sent[1].messages.at(-1).content), 'the read was not answered with the page')
  assert(fs.existsSync(path.join(out, 'summary.md')) && fs.existsSync(path.join(out, 'runs.jsonl')), 'files')
  fs.rmSync(out, { recursive: true, force: true })
})

await test('runner, memories arm: the daemon selection and memory_search, no notebook', async () => {
  const sent = []
  const scripted = async (req) => { sent.push(req); return { message: { content: 'bramble' }, tokens: 1 } }
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-bench-out-'))
  const r = await main(['--model-label', 'scripted', '--arm', 'memories', '--cases', path.join(CASES, 'nb-where.json'), '--out', out], { callModel: scripted, log: () => {} })
  assert(r.summary.pass === 1 && r.summary.readRuns === 0, JSON.stringify(r.summary))
  const sys = sent[0].messages[0].content
  assert(sent[0].tools.map((t) => t.function.name).join() === 'memory_search', 'tools')
  assert(/staging database is on host bramble/.test(sys) && !/notebook/i.test(sys), 'memories arm prompt')
  fs.rmSync(out, { recursive: true, force: true })
})

await test('runner, memories arm on a long case: a search is answered by the real memory_search', async () => {
  const sent = []
  const scripted = async (req) => {
    sent.push(req)
    const last = req.messages.at(-1)
    if (last.role === 'user') return { message: { content: '', tool_calls: [{ id: 's1', type: 'function', function: { name: 'memory_search', arguments: '{"query":"export column shipped dock reserved"}' } }] }, tokens: 3 }
    return { message: { content: /qty_disp/.test(last.content) && /qty_alloc/.test(last.content) ? 'qty_alloc and qty_disp' : 'not sure' }, tokens: 3 }
  }
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-bench-out-'))
  const r = await main(['--model-label', 'scripted', '--arm', 'memories', '--cases', path.join(CASES, 'nb-long-drift-columns.json'), '--out', out], { callModel: scripted, log: () => {} })
  assert(r.runs[0].searches.length === 1 && r.summary.searched === 1, JSON.stringify(r.summary))
  assert(/Saved memories matching the search/.test(sent[1].messages.at(-1).content), 'the search was not answered by memory_search')
  // The drifted chat's earlier turns are sent before the question.
  assert(sent[0].messages[1].content.startsWith('Can you help me word') && sent[0].messages[2].role === 'assistant' && sent[0].messages[3].content.startsWith('Thanks. Different thing'), 'chat turns')
  fs.rmSync(out, { recursive: true, force: true })
  return `answer ${r.runs[0].verdict.pass ? 'right' : 'wrong'} from the scripted search`
})

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
