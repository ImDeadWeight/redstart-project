// =============================================================================
// The compaction summary probe's harness, with no model (agent-memory Phase 4)
// =============================================================================
//   - every case loads, and a malformed one fails naming the file and field
//   - each case's written good summary passes and its bad one fails: a case
//     whose patterns cannot tell them apart measures nothing
//   - the request is the hosts' own (compaction.mjs): the plain row gets the
//     old prompt and cap and no recorded facts, the sectioned row both
//   - the runner end to end against a scripted model: files written, the
//     sectioned answer normalised (a dropped recorded file put back), scored
//
// Run:  node scripts/test-compaction-bench.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findCaseFiles, loadCase, main, parseArgs, score, shape, summaryRequest } from './compaction-bench/run.mjs'
import { SUMMARY_MAX_TOKENS } from '../../shared/agent-core/compaction.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const CASES = path.join(here, 'compaction-bench', 'cases')

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push(true)
    console.log(`  ok  - ${name}`)
  } catch (err) {
    results.push(false)
    console.log(`FAIL  - ${name}\n        ${err.stack ?? err}`)
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg) }
function eq(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`) }

const cases = findCaseFiles(CASES).map(loadCase)

await test('every case loads; a malformed one names the file and the field', () => {
  assert(cases.length >= 6, `cases: ${cases.length}`)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbench-'))
  const file = path.join(dir, 'broken.json')
  fs.writeFileSync(file, JSON.stringify({ id: 'x', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }], expect: [{ what: 'w', pattern: '(' }], good: '', bad: '' }))
  let err
  try { loadCase(file) } catch (e) { err = e }
  assert(/broken\.json: expect\[0\]\.pattern is not a regex/.test(err?.message), err?.message)
})

await test("each case's good summary passes and its bad one fails", () => {
  for (const c of cases) {
    const good = score(c, c.good)
    assert(good.pass, `${c.id}: good fails (${[...good.missing, ...good.forbidden].join('; ')})`)
    assert(!score(c, c.bad).pass, `${c.id}: bad passes`)
  }
})

await test('the request: plain is the old prompt, cap and no facts; sections gets the scaled cap and the recorded facts', () => {
  const c = cases.find((x) => x.facts)
  assert(c, 'a case with recorded facts')
  const plain = summaryRequest(c, 'plain', 20000)
  const sections = summaryRequest(c, 'sections', 20000)
  assert(/Progressively summarize/.test(plain.messages[0].content) && !/Recorded by the app/.test(plain.messages[0].content), 'plain')
  eq(plain.max_tokens, SUMMARY_MAX_TOKENS, 'plain cap')
  assert(/in exactly these sections/.test(sections.messages[0].content) && /Recorded by the app/.test(sections.messages[0].content), 'sections')
  eq(sections.max_tokens, 1000, 'sections cap at usable 20000')
  eq([plain.chat_template_kwargs.enable_thinking, plain.stream], [false, false], 'thinking off, not streamed')
  const prog = cases.find((x) => x.existingSummary)
  assert(summaryRequest(prog, 'sections', 6000).messages[0].content.includes(prog.existingSummary), 'the existing summary is updated')
})

await test('shape: sections are normalised and recorded files put back; plain is kept as written', () => {
  const c = cases.find((x) => x.facts)
  const s = shape('Goal: import\nNext:\n- rerun', 'sections', c)
  assert(s.structured && s.text.includes('config/warehouse.yaml'), s.text)
  eq(shape(' as is ', 'plain', c), { text: 'as is', structured: false }, 'plain')
})

await test('parseArgs: label required, formats checked, numbers positive', () => {
  eq(parseArgs(['--model-label', 'm']).formats, ['plain', 'sections'], 'both by default')
  for (const bad of [[], ['--model-label', 'm', '--formats', 'fancy'], ['--model-label', 'm', '--repeat', '0']]) {
    let err
    try { parseArgs(bad) } catch (e) { err = e }
    assert(err, `accepted ${bad.join(' ')}`)
  }
})

await test('the runner end to end against a scripted model', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cbench-out-'))
  const seen = []
  const byCase = Object.fromEntries(cases.map((c) => [c.id, c]))
  const callModel = async (body) => {
    seen.push(body)
    const prompt = body.messages[0].content
    const c = cases.find((x) => prompt.includes(x.messages[0].content))
    // Sections: the case's good summary; plain: its bad one.
    return { answer: /in exactly these sections/.test(prompt) ? c.good : c.bad, tokens: 10 }
  }
  const logs = []
  const { summary, runs } = await main(['--model-label', 'scripted', '--out', out], { callModel, log: (l) => logs.push(l) })
  eq(seen.length, cases.length * 2, 'one call per case and format')
  eq([summary.sections.pass, summary.plain.pass], [cases.length, 0], 'scored')
  assert(summary.plain.forbidden >= 1, 'a forbidden fact counted')
  assert(fs.existsSync(path.join(out, 'runs.jsonl')) && fs.existsSync(path.join(out, 'summary.md')), 'files written')
  assert(runs.every((r) => byCase[r.caseId]), 'every run names its case')
  assert(logs.some((l) => /\| sections \|/.test(l)), 'the table')
})

const failed = results.filter((r) => !r).length
console.log(`\n${results.length - failed}/${results.length} passed`)
if (failed) process.exit(1)
