// =============================================================================
// Automatic memory — the consolidation pass, "Tidy up" (agent-memory D18, 3.6)
// =============================================================================
// Pinned here:
//   - what the model is shown: same-kind clusters at a looser threshold, the
//     state memories oldest first, the unused (R5, large scopes only); never
//     a marked memory in a merge group, never one a pending suggestion holds
//   - what survives: merge and retire only, never an add; ids that were
//     shown, each once; a merge of one kind, unmarked, in its sources' words
//     only (R6), numbers and negations included; a retire with a reason
//   - everything is a suggestion, via "tidy", in Automatic mode too
//   - when: after a finished review, a due scope (R7, U4); the button route;
//     memory off refuses; a reply starting aborts it and nothing is recorded
//
// Run:  node scripts/test-memory-consolidate.mjs
// =============================================================================

import { register } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-memory-tidy-test-'))
process.env.REDSTART_TEST_USERDATA_DIR = tmpDir
register('./auth-test-loader.mjs', import.meta.url)
await import('./electron-stub.mjs')

const tidy = await import('../daemon/memory-consolidate.mjs')
const review = await import('../daemon/memory-review.mjs')
const reviewStore = await import('../daemon/memory-review-store.mjs')
const memory = await import('../daemon/memory-storage.mjs')
const convs = await import('../daemon/conversations-storage.mjs')
const projects = await import('../daemon/projects-storage.mjs')
const activity = await import('../daemon/completion-activity.mjs')
const { handleMemoryRoute } = await import('../daemon/gateway/memory-routes.mjs')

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
function eq(actual, expected, message) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${message}\n        expected ${e}\n        got      ${a}`)
}

const CFG = { memory: { enabled: true, promptBudgetChars: 1200 } }
const OFF = { memory: { enabled: false } }
const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2027, 3, 1)

let calls = []
function fakeModel(answer) {
  calls = []
  review._setTestSeams({
    model: async (body) => { calls.push(body); if (answer instanceof Error) throw answer; return typeof answer === 'function' ? answer(body) : answer },
    busy: () => false,
  })
}

const M = (id, text, extra = {}) => ({ id, text, kind: 'fact', createdAt: NOW - 10 * DAY, updatedAt: NOW - 10 * DAY, ...extra })
const ids = (list) => list.map((m) => m.id)

function fakeReq(method, body, url) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  req.method = method; req.headers = {}; req.url = url
  return req
}
function fakeRes() {
  return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(b) { this.body = b ?? '' } }
}
async function route(method, url, account, body, config = CFG) {
  const res = fakeRes()
  const handled = await handleMemoryRoute(fakeReq(method, body, url), res, url.split('?')[0], account, { config })
  return { handled, status: res.status, json: res.body ? JSON.parse(res.body) : null }
}

/** Saves memories for an account, `ageDays` back from NOW, oldest first. */
function seed(account, texts, { projectId = null, kind = 'fact', ageDays = 10 } = {}) {
  return texts.map((t, i) => memory.saveMemory(account, t, { projectId, kind, why: kind === 'guidance' ? 'said so' : undefined, by: 'user', now: NOW - (ageDays - i * 0.01) * DAY }).memory)
}

// ---------------------------------------------------------------------------
console.log('-- when a scope is due (R7, U4) --')

await test('due: under twenty never; never tidied, a week since, or a day past a hundred', () => {
  eq([
    tidy.isDue(19, null, NOW),
    tidy.isDue(20, null, NOW),
    tidy.isDue(20, NOW - 6 * DAY, NOW),
    tidy.isDue(20, NOW - 7 * DAY, NOW),
    tidy.isDue(100, NOW - 0.5 * DAY, NOW),
    tidy.isDue(100, NOW - 1 * DAY, NOW),
  ], [false, true, false, true, false, true], 'the due table')
})

// ---------------------------------------------------------------------------
console.log('\n-- what the model is shown (clustersFor) --')

await test('similar: same-kind groups by words or cached vectors, newest first; a different kind never joins', () => {
  const list = [
    M('a', 'Lives in Leipzig', { updatedAt: NOW - 1 * DAY }),
    M('b', 'Lives in Leipzig, Germany', { updatedAt: NOW - 2 * DAY }),
    M('c', 'Has a dog named Biscuit'),
    M('d', 'Owns a dog called Biscuit'),
    M('e', 'Prefers metric units'),
    M('g', 'Lives in Leipzig', { kind: 'guidance', why: 'x' }),
  ]
  eq(tidy.clustersFor(list, { now: NOW }).similar.map(ids), [['a', 'b']], 'words alone')
  // c and d share too few words (0.33), but their vectors are close (0.903 with bge-small).
  const vectors = new Map([['c', new Float32Array([1, 0])], ['d', new Float32Array([0.903, Math.sqrt(1 - 0.903 ** 2)])], ['e', new Float32Array([0, 1])]])
  eq(tidy.clustersFor(list, { vectors, now: NOW }).similar.map(ids), [['a', 'b'], ['c', 'd']], 'with vectors')
})

await test('never merged: a memory the assistant saved unconfirmed or one from a web turn; never shown: one a pending suggestion holds', () => {
  const list = [M('a', 'Lives in Leipzig'), M('b', 'Lives in Leipzig, Germany', { unconfirmed: true }), M('c', 'Lives in Leipzig city', { fromWebTurn: true })]
  eq(tidy.clustersFor(list, { now: NOW }).similar, [], 'a marked memory was grouped')
  const free = [M('a', 'Lives in Leipzig'), M('b', 'Lives in Leipzig, Germany'), M('c', 'Lives in Leipzig city')]
  eq(tidy.clustersFor(free, { pending: [{ op: 'update', targetId: 'b', replaces: ['c'] }], now: NOW }).similar, [], 'a held memory was shown')
})

await test('state: oldest first when there are two or more, or one past sixty days; one fresh state alone is nothing', () => {
  const s = (id, text, days) => M(id, text, { kind: 'state', asOf: new Date(NOW - days * DAY).toISOString().slice(0, 10) })
  eq(ids(tidy.clustersFor([s('new', 'Export job is next', 2), s('old', 'Import migrated', 40)], { now: NOW }).state), ['old', 'new'], 'two')
  eq(tidy.clustersFor([s('one', 'Import migrated', 2)], { now: NOW }).state, [], 'one fresh')
  eq(ids(tidy.clustersFor([s('stale', 'Import migrated', 61)], { now: NOW }).state), ['stale'], 'one stale')
  // Two states saying one thing are a group, shown once.
  const c = tidy.clustersFor([s('x', 'Import job migrated', 3), s('y', 'The import job is migrated', 9), s('z', 'Thesis draft sent', 5)], { now: NOW })
  eq([c.similar.map(ids), ids(c.state)], [[['x', 'y']], []], 'a state group')
})

await test('unused (R5): only in a scope of fifty or more, counted from 2026-12-01, a recall in sixty days keeps one off', () => {
  const filler = Array.from({ length: 48 }, (_, i) => M(`f${i}`, `Enjoys trail ${i} in spring ${'x'.repeat(i)}`, { createdAt: NOW - DAY, updatedAt: NOW - DAY }))
  // Saved long before recording began: counted from 2026-12-01, which is over 60 days before NOW.
  const ancient = M('old', 'Collects stamps', { createdAt: Date.UTC(2025, 0, 1) })
  const recalled = M('rec', 'Plays chess', { createdAt: Date.UTC(2025, 0, 1), lastRecalledAt: NOW - 5 * DAY })
  eq(tidy.clustersFor([...filler, ancient], { now: NOW }).unused, [], 'a scope of 49 listed unused memories')
  eq(ids(tidy.clustersFor([...filler, ancient, recalled], { now: NOW }).unused), ['old'], 'scope of 50')
  // On 2027-01-15 recording has run 45 days: nothing can be unused yet.
  eq(tidy.clustersFor([...filler, ancient, recalled], { now: Date.UTC(2027, 0, 15) }).unused, [], 'counted from createdAt, not R5')
})

await test('at most sixty shown, unused trimmed first', () => {
  // Words of their own per group (q0alpha, q0beta, ...), so groups never join.
  const groups = Array.from({ length: 25 }, (_, i) => [M(`g${i}a`, `q${i}alpha q${i}beta`), M(`g${i}b`, `q${i}alpha q${i}beta q${i}gamma`)]).flat()
  const states = Array.from({ length: 15 }, (_, i) => M(`s${i}`, `z${i}stage z${i}done`, { kind: 'state' }))
  const c = tidy.clustersFor([...groups, ...states], { now: NOW })
  eq(tidy.shownMemories(c).size, tidy.MAX_TIDY_SHOWN, 'how many shown')
  eq([c.similar.length, c.state.length], [25, 10], 'what was trimmed')
})

// ---------------------------------------------------------------------------
console.log('\n-- the request and what survives --')

const CLUSTERS = {
  similar: [[M('a', 'Lives in Leipzig', { updatedAt: NOW - DAY }), M('b', 'Lives in Leipzig, Germany', { updatedAt: NOW - 2 * DAY })]],
  state: [M('s1', 'Chapter 2 of the thesis is done', { kind: 'state', asOf: '2027-01-01' }), M('s2', 'Chapter 3 of the thesis is started', { kind: 'state', asOf: '2027-03-01' })],
  unused: [M('u', 'Collects stamps')],
}

await test('request: schema-bound, merge and retire only, every shown memory with its id, thinking off by default', () => {
  const body = tidy.buildTidyRequest({ clusters: CLUSTERS, now: NOW })
  eq(body.response_format.json_schema.schema.properties.ops.items.properties.op.enum, ['merge', 'retire'], 'the ops')
  const c = body.messages[1].content
  for (const m of tidy.shownMemories(CLUSTERS).values()) assert(c.includes(`[${m.id}]`) && c.includes(m.text), `missing ${m.id}`)
  assert(c.includes('(state, 90 days old)') && c.indexOf('[s1]') < c.indexOf('[s2]'), 'state ages or order')
  assert(body.enable_thinking === false && tidy.buildTidyRequest({ clusters: CLUSTERS, think: true }).enable_thinking === true, 'thinking')
  assert(tidy.buildTidyRequest({ clusters: CLUSTERS, project: { id: 'p', name: 'Thesis' } }).messages[1].content.includes('project "Thesis"'), 'project named')
})

await test('a merge becomes an update of the newest, the rest replaced; a retire a forget with its reason; both via "tidy"', () => {
  const ops = tidy.filterTidyOps({ ops: [
    { op: 'merge', ids: ['[b]', 'a'], text: 'Lives in Leipzig, Germany', why: 'the same place' },
    { op: 'retire', ids: ['s1'], text: '', why: 'chapter 3 has started' },
  ] }, { clusters: CLUSTERS })
  eq(ops.map((o) => [o.op, o.targetId, o.replaces ?? null, o.via, o.scope]), [['update', 'a', ['b'], 'tidy', 'user'], ['forget', 's1', null, 'tidy', 'user']], 'the ops')
  eq([ops[0].previousText, ops[0].replacedTexts, ops[0].reason, ops[1].text, ops[1].reason], ['Lives in Leipzig', ['Lives in Leipzig, Germany'], 'the same place', 'Chapter 2 of the thesis is done', 'chapter 3 has started'], 'what the chips show')
  // The model's reason is shown, never stored: neither op carries it as why.
  eq([ops[0].why, ops[1].why], [undefined, undefined], 'a reason became a why')
  const p = tidy.filterTidyOps({ ops: [{ op: 'retire', ids: ['u'], text: '', why: 'unused' }] }, { clusters: CLUSTERS, project: { id: 'p1', name: 'X' } })
  eq([p[0].scope, p[0].projectId], ['project', 'p1'], 'project scope')
})

await test('R6: a merge may not bring in a word, a number or a negation its sources lack', () => {
  const run = (text, why = '') => tidy.filterTidyOps({ ops: [{ op: 'merge', ids: ['a', 'b'], text, why }] }, { clusters: CLUSTERS }).length
  eq(run('Lives in Leipzig, Germany'), 1, 'the plain merge')
  eq(run('Lives in Leipzig, Germany, with a cat'), 0, 'a new word')
  eq(run('Lives in Leipzig 04109, Germany'), 0, 'a new number')
  eq(run('Never lives in Leipzig, Germany'), 0, 'a negation')
  eq(run('Lives not in Leipzig, Germany'), 0, 'a short negation')
  eq(run('Lives in Leipzig, Germany', 'the same city, said twice'), 1, 'the reason is free text (shown, not stored)')
  eq(run('Lives in Leipzig, Germany', 'password: hunter2'), 0, 'a secret-looking reason')
  eq(tidy.wordsNotInSources('Lives in Leipzig, Saxony', ['Lives in Leipzig']), ['saxony'], 'the evidence')
})

await test('🔍 a merge copying the sources\' "(why: ...)" into its text keeps the text without it (all three bench models, 2026-12-03)', () => {
  const g = (id, text, why, days) => M(id, text, { kind: 'guidance', why, updatedAt: NOW - days * DAY })
  const clusters = { similar: [[g('g1', 'Show the test command before running it', 'ran the wrong suite twice', 9), g('g2', 'Show the test command before running any suite', 'wants to check it first', 1)]], state: [], unused: [] }
  const [op] = tidy.filterTidyOps({ ops: [{ op: 'merge', ids: ['g2', 'g1'], text: 'Show the test command before running any suite (why: wants to check it first)', why: 'stated twice' }] }, { clusters })
  eq([op?.text, op?.why], ['Show the test command before running any suite', 'wants to check it first; ran the wrong suite twice'], 'the merge')
  eq(tidy.mergedText('Uses (why) notation (whyever)'), 'Uses (why) notation (whyever)', 'only a trailing "(why: ...)" comes off')
})

await test('🔍 where the newest and another differ by one word, the merge keeps the newest\'s (the 4B kept the older dog, 2026-12-03)', () => {
  const two = (a, b) => ({ similar: [[M('old', a, { updatedAt: NOW - 9 * DAY }), M('new', b, { updatedAt: NOW - DAY })]], state: [], unused: [] })
  const run = (c, text) => tidy.filterTidyOps({ ops: [{ op: 'merge', ids: ['old', 'new'], text, why: 'x' }] }, { clusters: c }).length
  const pets = two('Has a dog named Biscuit', 'Has a cat named Biscuit')
  eq([run(pets, 'Has a dog named Biscuit'), run(pets, 'Has a cat named Biscuit'), run(pets, 'Has a dog and a cat named Biscuit')], [0, 1, 1], 'dog / cat')
  const pg = two('Uses Postgres 16 at work', 'Uses Postgres 17 at work')
  eq([run(pg, 'Uses Postgres 16 at work'), run(pg, 'Uses Postgres 17 at work')], [0, 1], '16 / 17')
  // A rewording differs by more than one word: either wording may stay.
  eq(run(two('Has a dog named Biscuit', 'Owns a dog called Biscuit'), 'Has a dog named Biscuit'), 1, 'a rewording')
})

await test('refused: unshown or reused ids, one-id merges, mixed kinds, marked sources, retires without a reason or of two, any add, malformed answers', () => {
  const clusters = { similar: [[M('a', 'Lives in Leipzig'), M('b', 'Lives in Leipzig, Germany'), M('m', 'Lives in Leipzig town', { unconfirmed: true })]], state: [M('s', 'Lives in Leipzig now', { kind: 'state' })], unused: [] }
  const run = (op) => tidy.filterTidyOps({ ops: [op] }, { clusters }).length
  eq(run({ op: 'merge', ids: ['a', 'zz'], text: 'Lives in Leipzig', why: '' }), 0, 'unshown id')
  eq(run({ op: 'merge', ids: ['a'], text: 'Lives in Leipzig', why: '' }), 0, 'one id')
  eq(run({ op: 'merge', ids: ['a', 's'], text: 'Lives in Leipzig', why: '' }), 0, 'mixed kinds')
  eq(run({ op: 'merge', ids: ['a', 'm'], text: 'Lives in Leipzig', why: '' }), 0, 'a marked source')
  eq(run({ op: 'retire', ids: ['m'], text: '', why: 'unconfirmed duplicate' }), 1, 'retiring a marked memory')
  eq(run({ op: 'retire', ids: ['a'], text: '', why: '' }), 0, 'no reason')
  eq(run({ op: 'retire', ids: ['a', 'b'], text: '', why: 'dupes' }), 0, 'two retired at once')
  eq(run({ op: 'add', ids: [], text: 'Lives in Leipzig', why: 'x' }), 0, 'an add')
  eq(tidy.filterTidyOps({ ops: [
    { op: 'merge', ids: ['a', 'b'], text: 'Lives in Leipzig, Germany', why: '' },
    { op: 'retire', ids: ['b'], text: '', why: 'duplicate' },
  ] }, { clusters }).length, 1, 'one memory in two ops')
  for (const bad of [null, 'x', { ops: 'x' }, { ops: [null, 5, { op: 'merge' }] }]) eq(tidy.filterTidyOps(bad, { clusters }), [], `malformed ${JSON.stringify(bad)}`)
})

await test('a merge keeps its sources\' whys, newest first, never the model\'s; a guidance merge with none is dropped', () => {
  const g = (id, text, why, days) => M(id, text, { kind: 'guidance', why, updatedAt: NOW - days * DAY })
  const clusters = { similar: [[g('g1', 'Show the test command before running it', 'ran the wrong suite twice', 1), g('g2', 'Wants the test command shown before it runs', 'it is slow', 5), g('g3', 'Show the test command first', '', 6)]], state: [], unused: [] }
  const [op] = tidy.filterTidyOps({ ops: [{ op: 'merge', ids: ['g2', 'g1'], text: 'Show the test command before running it', why: 'Same wish twice' }] }, { clusters })
  eq([op?.kind, op?.why, op?.reason, op?.targetId], ['guidance', 'ran the wrong suite twice; it is slow', 'Same wish twice', 'g1'], 'the whys')
  const bare = { similar: [[M('h1', 'Show the command first', { kind: 'guidance' }), M('h2', 'Show the command first please', { kind: 'guidance' })]], state: [], unused: [] }
  eq(tidy.filterTidyOps({ ops: [{ op: 'merge', ids: ['h1', 'h2'], text: 'Show the command first', why: 'same' }] }, { clusters: bare }), [], 'guidance with no why')
})

// ---------------------------------------------------------------------------
console.log('\n-- the pass --')

const TIA = { id: 'tia-1', username: 'tia' }

await test('a pass stores suggestions via "tidy", in Automatic mode too, and records when it ran', async () => {
  reviewStore.setSettings(TIA, { mode: 'auto' })
  const [a, b] = seed(TIA, ['Lives in Leipzig', 'Lives in Leipzig, Germany'])
  fakeModel({ ops: [{ op: 'merge', ids: [a.id, b.id], text: 'Lives in Leipzig, Germany', why: 'one place' }] })
  const r = await tidy.tidyScope({ account: TIA, config: CFG, now: NOW })
  eq([r.status, r.suggestions.length, r.suggestions[0]?.via, r.suggestions[0]?.targetId, r.suggestions[0]?.conversationId], ['done', 1, 'tidy', b.id, null], 'the suggestion')
  assert(memory.getMemory(TIA, a.id) && memory.getMemory(TIA, b.id)?.text === 'Lives in Leipzig, Germany', 'Automatic mode applied a tidy op')
  eq(reviewStore.lastTidyAt(TIA, memory.scopeKey(TIA)), NOW, 'lastTidyAt')
  // The held memories are not shown again while the suggestion waits.
  fakeModel({ ops: [] })
  eq((await tidy.tidyScope({ account: TIA, config: CFG, now: NOW })).status, 'nothing', 'a held memory was shown again')
  eq(calls.length, 0, 'a model call with nothing to show')
})

await test('accepting a tidy merge through the route: target rewritten, the other deleted and returned whole for Undo', async () => {
  const [s] = reviewStore.listSuggestions(TIA).filter((x) => x.via === 'tidy')
  const r = await route('POST', `/memories/suggestions/${s.id}/accept`, TIA)
  eq(r.status, 200, 'accept')
  eq([r.json.op, r.json.previousText, r.json.removed.map((m) => m.text)], ['update', 'Lives in Leipzig, Germany', ['Lives in Leipzig']], 'Undo data')
  eq(memory.listMemories(TIA).map((m) => m.text), ['Lives in Leipzig, Germany'], 'the memories after')
  reviewStore.setSettings(TIA, { mode: 'suggest' })
})

await test('off, busy, a failed call, and a reply starting mid-pass: no suggestion, nothing recorded', async () => {
  const UMA = { id: 'uma-2', username: 'uma' }
  seed(UMA, ['Drinks oat milk', 'Drinks oat milk daily'])
  fakeModel({ ops: [] })
  eq((await tidy.tidyScope({ account: UMA, config: OFF, now: NOW })).status, 'off', 'memory off')
  review._setTestSeams({ model: async () => { calls.push(1); return { ops: [] } }, busy: () => true })
  calls = []
  eq([(await tidy.tidyScope({ account: UMA, config: CFG, now: NOW })).status, calls.length], ['busy', 0], 'ran while busy')
  fakeModel(new Error('upstream down'))
  eq((await tidy.tidyScope({ account: UMA, config: CFG, now: NOW })).status, 'failed', 'a failed call')
  let signal = null
  review._setTestSeams({
    model: (body, opts) => new Promise((resolve, reject) => {
      signal = opts?.signal ?? null
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    }),
    busy: () => false,
  })
  const pending = tidy.tidyScope({ account: UMA, config: CFG, now: NOW })
  await new Promise((r) => setTimeout(r, 10))
  const end = activity.beginCompletion()
  const r = await pending
  end()
  eq([r.status, signal?.aborted], ['busy', true], 'a yielded pass')
  eq([reviewStore.lastTidyAt(UMA, memory.scopeKey(UMA)), reviewStore.listSuggestions(UMA).length], [null, 0], 'recorded or suggested')
})

await test('R7: a finished review runs the pass on a due scope (the user\'s and its project\'s), once; not again within the week', async () => {
  const VAL = { id: 'val-3', username: 'val' }
  const project = projects.createProject(VAL, { name: 'Garden' }).project
  seed(VAL, Array.from({ length: 20 }, (_, i) => `Grows tomato variety ${'abcdefghijklmnopqrst'[i].repeat(3)}`))
  seed(VAL, Array.from({ length: 20 }, (_, i) => `Bed ${'abcdefghijklmnopqrst'[i].repeat(4)} is planted`), { projectId: project.id, kind: 'state' })
  const conv = convs.createConversation(VAL.id, {
    id: 'r7-1', name: 'r7', currNode: 'r7-a', projectId: project.id,
    messages: [
      { id: 'r7-root', role: 'system', content: '', parent: null },
      { id: 'r7-u', role: 'user', content: 'The greenhouse needs a new door.', parent: 'r7-root' },
      { id: 'r7-a', role: 'assistant', content: 'ok', parent: 'r7-u' },
    ],
  })
  assert(conv, 'no conversation')
  fakeModel((body) => ({ ops: [] }))
  const r = await review.reviewConversation({ account: VAL, conversationId: 'r7-1', config: CFG, now: NOW })
  eq(r.status, 'done', 'the review')
  await review._afterReview()
  const tidyCalls = calls.filter((b) => b.response_format?.json_schema?.name === 'memory_tidy')
  eq(tidyCalls.length, 2, 'passes run (user scope, project scope)')
  assert(tidyCalls[1].messages[1].content.includes('project "Garden"'), 'the project pass')
  eq([reviewStore.lastTidyAt(VAL, memory.scopeKey(VAL)), reviewStore.lastTidyAt(VAL, memory.scopeKey(VAL, project.id))], [NOW, NOW], 'recorded')
  // A day later, another finished review: not due.
  convs.createConversation(VAL.id, { id: 'r7-2', name: 'r7b', currNode: 'r7b-a', messages: [
    { id: 'r7b-root', role: 'system', content: '', parent: null },
    { id: 'r7b-u', role: 'user', content: 'Water at dawn.', parent: 'r7b-root' },
    { id: 'r7b-a', role: 'assistant', content: 'ok', parent: 'r7b-u' },
  ] })
  fakeModel({ ops: [] })
  await review.reviewConversation({ account: VAL, conversationId: 'r7-2', config: CFG, now: NOW + DAY })
  await review._afterReview()
  eq(calls.filter((b) => b.response_format?.json_schema?.name === 'memory_tidy').length, 0, 'ran again within the week')
})

await test('route: POST /memories/tidy runs a pass now; memory off is 403; an unknown project 404', async () => {
  const WIL = { id: 'wil-4', username: 'wil' }
  const [a, b] = seed(WIL, ['Cycles to work', 'Cycles to work daily'])
  fakeModel({ ops: [{ op: 'merge', ids: [a.id, b.id], text: 'Cycles to work daily', why: 'same' }] })
  const r = await route('POST', '/memories/tidy', WIL)
  eq([r.status, r.json.status, r.json.suggestions?.length], [200, 'done', 1], 'the pass')
  eq((await route('POST', '/memories/tidy', WIL, null, OFF)).status, 403, 'memory off')
  eq((await route('POST', '/memories/tidy?projectId=nope', WIL)).status, 404, 'unknown project')
  eq((await route('GET', '/memories/tidy', WIL)).handled, false, 'GET handled')
})

review._setTestSeams()
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
process.exit(failed.length ? 1 : 0)
