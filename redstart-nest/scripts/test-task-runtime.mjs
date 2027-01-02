#!/usr/bin/env node
// =============================================================================
// The daemon-side task runtime (agent-runtime plan Phase 3)
// =============================================================================
// The task store (task-store.mjs): records, states, the numbered event log
// and replay. Later sections cover server-owned conversation writes, the
// runner against a fake model and fake tools, and the routes.
// =============================================================================

import { register } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-tasks-test-'))
process.env.REDSTART_TEST_USERDATA_DIR = tmpDir
register('./auth-test-loader.mjs', import.meta.url)
await import('./electron-stub.mjs')

const store = await import('../daemon/task-store.mjs')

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
function assert(cond, message) { if (!cond) throw new Error(message) }
function eq(a, b, what) { assert(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`) }

const SPEC = { accountKey: 'alice-1', accountId: 'alice-1', storeAccountId: 'alice-1', conversationId: 'conv-a' }

console.log('\n-- the task store (3.3) --')

await test('a new task is queued, on disk, with one created event', () => {
  const t = store.createTask(SPEC)
  assert(store.isTaskId(t.id), 'id')
  eq(t.status, 'queued', 'status')
  eq(store.getTask(t.id).conversationId, 'conv-a', 'read back')
  eq(store.readEvents(t.id).map((e) => [e.seq, e.type]), [[1, 'created']], 'events')
  eq(t.limits.maxTurns, 100, 'default turn limit (chat-ui DEFAULT_AGENTIC_CONFIG)')
})

await test('createTask refuses a spec with no owner or no conversation', () => {
  for (const bad of [{}, { ...SPEC, accountKey: '' }, { ...SPEC, storeAccountId: undefined }, { ...SPEC, conversationId: null }]) {
    let threw = false
    try { store.createTask(bad) } catch { threw = true }
    assert(threw, `accepted ${JSON.stringify(bad)}`)
  }
})

await test('a status change is logged once; waiting is cleared on leaving a waiting state', () => {
  const t = store.createTask(SPEC)
  store.updateTask(t.id, { status: 'running' })
  store.updateTask(t.id, { status: 'waiting_user', waiting: { kind: 'question', question: 'Which?' } })
  eq(store.getTask(t.id).waiting.kind, 'question', 'waiting kept')
  store.updateTask(t.id, { status: 'running' })
  eq(store.getTask(t.id).waiting, null, 'waiting cleared')
  store.updateTask(t.id, { status: 'running' }) // no change: no event
  eq(store.readEvents(t.id).map((e) => e.status ?? e.type), ['queued', 'running', 'waiting_user', 'running'], 'events')
})

await test('a terminal task never changes again', () => {
  const t = store.createTask(SPEC)
  store.updateTask(t.id, { status: 'cancelled' })
  eq(store.updateTask(t.id, { status: 'running' }), null, 'refused')
  eq(store.getTask(t.id).status, 'cancelled', 'still cancelled')
  assert(store.getTask(t.id).endedAt > 0, 'endedAt')
})

await test('an unknown status throws', () => {
  const t = store.createTask(SPEC)
  let threw = false
  try { store.updateTask(t.id, { status: 'paused' }) } catch { threw = true }
  assert(threw, 'accepted')
})

await test('events replay after a seq, and survive a fresh process (seq read back from disk)', () => {
  const t = store.createTask(SPEC)
  store.appendEvent(t.id, { type: 'message', id: 'm1' })
  store.appendEvent(t.id, { type: 'message', id: 'm2' })
  eq(store.readEvents(t.id, 2).map((e) => e.id), ['m2'], 'after 2')
  store._resetMemory()
  const e = store.appendEvent(t.id, { type: 'message', id: 'm3' })
  eq(e.seq, 4, 'seq continues')
})

await test('a torn last line is skipped, not fatal', () => {
  const t = store.createTask(SPEC)
  fs.appendFileSync(path.join(tmpDir, 'tasks', t.id, 'events.jsonl'), '{"seq":2,"ty')
  eq(store.readEvents(t.id).length, 1, 'one good event')
  // The next process's first append is not glued onto the torn line.
  store._resetMemory()
  store.appendEvent(t.id, { type: 'after' })
  eq(store.readEvents(t.id).map((e) => e.type), ['created', 'after'], 'append after a tear')
})

await test('an oversized event keeps its type and says it was cut', () => {
  const t = store.createTask(SPEC)
  const e = store.appendEvent(t.id, { type: 'tool_result', text: 'x'.repeat(store.MAX_EVENT_CHARS + 10) })
  eq([e.type, e.truncated, e.text], ['tool_result', true, undefined], 'cut')
})

await test('subscribers hear appends; unsubscribe stops them', () => {
  const t = store.createTask(SPEC)
  const heard = []
  const off = store.subscribe(t.id, (e) => heard.push(e.type))
  store.appendEvent(t.id, { type: 'a' })
  off()
  store.appendEvent(t.id, { type: 'b' })
  eq(heard, ['a'], 'heard')
})

await test('listTasks is per account; activeTaskFor ignores finished tasks', () => {
  const bob = store.createTask({ ...SPEC, accountKey: 'bob-2', storeAccountId: 'bob-2', conversationId: 'conv-b' })
  assert(store.listTasks('bob-2').length === 1 && store.listTasks('bob-2')[0].id === bob.id, 'bob sees his')
  assert(!store.listTasks('alice-1').some((t) => t.id === bob.id), 'alice does not')
  eq(store.activeTaskFor('bob-2', 'conv-b')?.id, bob.id, 'active')
  store.updateTask(bob.id, { status: 'done' })
  eq(store.activeTaskFor('bob-2', 'conv-b'), null, 'done is not active')
})

await test('getTask refuses a path-shaped id', () => {
  eq(store.getTask('../accounts'), null, 'traversal')
  eq(store.readEvents('../../x'), [], 'traversal events')
})

await test('finished tasks past the cap are pruned, oldest first; live ones never', () => {
  const key = 'pruner'
  const live = store.createTask({ ...SPEC, accountKey: key })
  const ids = []
  for (let i = 0; i < store.MAX_FINISHED_PER_ACCOUNT + 3; i++) {
    const t = store.createTask({ ...SPEC, accountKey: key })
    store.updateTask(t.id, { status: 'done' })
    ids.push(t.id)
  }
  store.createTask({ ...SPEC, accountKey: key }) // prunes on create
  const left = new Set(store.listTasks(key).map((t) => t.id))
  assert(left.has(live.id), 'live task kept')
  assert(!left.has(ids[0]) && !left.has(ids[1]), 'oldest finished removed')
  eq(store.listTasks(key).filter((t) => t.status === 'done').length, store.MAX_FINISHED_PER_ACCOUNT, 'cap')
})

console.log('\n-- server-owned conversation writes (3.4, D25) --')

const convs = await import('../daemon/conversations-storage.mjs')
const { handleConversationRoute } = await import('../daemon/gateway/conversation-routes.mjs')
const { Readable } = await import('node:stream')

function fakeReq(method, body, url = '/') {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  req.method = method; req.headers = {}; req.url = url
  return req
}
function fakeRes() {
  return { status: 0, body: '', headersSent: false, writeHead(s) { this.status = s; this.headersSent = true; return this }, setHeader() {}, end(b) { this.body = b ?? '' } }
}
async function convRoute(method, urlPath, accountId, body) {
  const res = fakeRes()
  const handled = await handleConversationRoute(fakeReq(method, body, urlPath), res, urlPath, accountId, { account: null })
  return { handled, status: res.status, json: res.body ? JSON.parse(res.body) : null }
}

function seedConversation(accountId, id) {
  convs.createConversation(accountId, { id, name: 'seed', currNode: 'root', messages: [
    { id: 'root', convId: id, type: 'root', role: 'system', content: '', parent: null, children: ['u1'], timestamp: 1 },
    { id: 'u1', convId: id, type: 'text', role: 'user', content: 'hi', parent: 'root', children: [], timestamp: 2 },
  ] })
}

await test('appendMessage links the parent, sets currNode, and ignores a caller-supplied children list', () => {
  seedConversation('alice-1', 'c-append')
  const m = convs.appendMessage('alice-1', 'c-append', { id: 'a1', parent: 'u1', role: 'assistant', content: 'yo', children: ['forged'] })
  eq(m.children, [], 'children set here')
  const c = convs.getConversation('alice-1', 'c-append')
  eq([c.currNode, c.messages.find((x) => x.id === 'u1').children], ['a1', ['a1']], 'linked')
})

await test('appendMessage refuses an unknown parent, a duplicate id, and another account\'s conversation', () => {
  eq(convs.appendMessage('alice-1', 'c-append', { id: 'a2', parent: 'nope' }), null, 'unknown parent')
  eq(convs.appendMessage('alice-1', 'c-append', { id: 'a1', parent: 'u1' }), null, 'duplicate')
  eq(convs.appendMessage('bob-2', 'c-append', { id: 'a3', parent: 'u1' }), null, 'other account')
})

await test('patchMessage changes content but never the tree', () => {
  const m = convs.patchMessage('alice-1', 'c-append', 'a1', { content: 'changed', parent: 'root', children: ['x'] })
  eq([m.content, m.parent, m.children], ['changed', 'u1', []], 'patched')
})

await test('while a task holds it, a PUT with messages or currNode is 409; title and pin still land', async () => {
  seedConversation('alice-1', 'c-lock')
  assert(convs.setActiveTask('alice-1', 'c-lock', 'task-1'), 'claimed')
  const r1 = await convRoute('PUT', '/conversations/c-lock', 'alice-1', { messages: [] })
  eq([r1.status, r1.json.error.code], [409, 'task_active'], 'messages')
  eq((await convRoute('PUT', '/conversations/c-lock', 'alice-1', { currNode: 'root' })).status, 409, 'currNode')
  eq((await convRoute('PUT', '/conversations/c-lock', 'alice-1', { name: 'New title', pinned: true })).status, 200, 'title')
  const c = convs.getConversation('alice-1', 'c-lock')
  eq([c.name, c.pinned, c.messages.length, c.currNode], ['New title', true, 2, 'root'], 'messages untouched')
  convs.setActiveTask('alice-1', 'c-lock', null)
  eq((await convRoute('PUT', '/conversations/c-lock', 'alice-1', { currNode: 'u1' })).status, 200, 'freed')
})

await test('a client can neither set nor clear activeTaskId', async () => {
  seedConversation('alice-1', 'c-protect')
  await convRoute('PUT', '/conversations/c-protect', 'alice-1', { activeTaskId: 'forged' })
  eq(convs.getConversation('alice-1', 'c-protect').activeTaskId, undefined, 'set')
  convs.setActiveTask('alice-1', 'c-protect', 'task-2')
  await convRoute('PUT', '/conversations/c-protect', 'alice-1', { activeTaskId: null, name: 'x' })
  eq(convs.getConversation('alice-1', 'c-protect').activeTaskId, 'task-2', 'cleared')
  const created = await convRoute('POST', '/conversations', 'alice-1', { id: 'c-new', name: 'n', activeTaskId: 'forged' })
  eq(created.json.activeTaskId, undefined, 'on create')
})

console.log('\n-- the runner, against a fake model and fake tools (3.5) --')

const runner = await import('../daemon/task-runner.mjs')
const ledger = await import('../daemon/approval-ledger.mjs')
const grantsMod = await import('../daemon/approval-grants.mjs')
const { memoryKey } = await import('../daemon/memory-storage.mjs')
const { DENIED_RESULT } = await import('../../shared/agent-core/tool-calls.mjs')

// Auth off for this section (a fresh data folder requires login): every task
// runs as the null account, the auth-off posture. The account checks have
// their own test at the end.
const accountsStore = await import('../daemon/accounts-storage.mjs')
accountsStore.setAuthRequired(false)
const ANON_KEY = memoryKey(null)
const SCOPE = 'device-1' // the conversations scope (a device id, auth off)

function sse(chunks) {
  const lines = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(lines, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}
const say = (text) => [{ choices: [{ delta: { content: text } }], model: 'fake-model' }]
const call = (id, name, args = {}) => [{ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }]

const TOOLS = ['read_file', 'create_document', 'delete_file', 'ask_user', 'update_plan']
  .map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }))

/**
 * A scripted model: each entry answers one completion, given its messages.
 * `calls` records every tool call the runner made; `bodies` every request.
 */
function fakeWorld(script, extra = {}) {
  const world = { bodies: [], calls: [], turn: 0 }
  runner._setTestSeams({
    prepareCompletion: async (parsed) => ({ parsed, wire: {} }),
    effectiveConfigFor: async () => ({}),
    toolCatalogFor: async () => TOOLS,
    callToolAs: async (account, name, args, opts) => {
      world.calls.push({ name, args, opts })
      return { content: [{ type: 'text', text: `${name} ran` }] }
    },
    upstreamPort: () => 9999,
    completionsInFlight: () => 0,
    fetchCompletion: async (_port, body) => {
      world.bodies.push(body)
      const step = script[world.turn++]
      if (!step) return sse(say('(script ran out)'))
      return typeof step === 'function' ? step(body) : sse(step)
    },
    modelPollMs: 20,
    busyPollMs: 10,
    ...extra,
  })
  return world
}

async function waitFor(cond, what, ms = 3000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = cond()
    if (v) return v
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`timed out waiting for ${what}`)
}
const statusOf = (id) => store.getTask(id)?.status
const ended = (id) => store.TERMINAL_STATES.includes(statusOf(id))
let convCounter = 0
function newConversation() {
  const id = `conv-run-${++convCounter}`
  convs.createConversation(SCOPE, { id, name: 'run', currNode: '', messages: [] })
  return id
}
function branchOf(convId) {
  const { currentBranch } = runnerHelpers
  return currentBranch(convs.getConversation(SCOPE, convId))
}
const runnerHelpers = await import('../../shared/agent-core/stored-messages.mjs')
function start(convId, content = 'do it', extra = {}) {
  const r = runner.startTask({ account: null, storeAccountId: SCOPE, conversationId: convId, content, ...extra })
  assert(r.ok, `startTask: ${r.error}`)
  return r.task
}

await test('a task answers: the user message and the reply are written, the task is done, the chat is freed', async () => {
  fakeWorld([say('All done.')])
  const conv = newConversation()
  const t = start(conv, 'hello there')
  eq(convs.getConversation(SCOPE, conv).activeTaskId, t.id, 'claimed while running')
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', 'status')
  const b = branchOf(conv)
  eq(b.map((m) => [m.role, m.content]), [['system', ''], ['user', 'hello there'], ['assistant', 'All done.']], 'branch')
  eq(b.at(-1).model, 'fake-model', 'model recorded')
  eq(convs.getConversation(SCOPE, conv).activeTaskId, undefined, 'freed')
  const types = store.readEvents(t.id).map((e) => e.type)
  assert(types.includes('message') && types.includes('turn'), `events: ${types}`)
})

await test('pre-fill: after a chat reply the next turn\'s prompt is read into the cache, generating nothing (2027-01-01)', async () => {
  const quiet = { reviewConversation: async () => ({ status: 'off' }) }
  const w = fakeWorld([say('All done.'), say('')], quiet)
  const conv = newConversation()
  const t = start(conv, 'hello', { origin: 'chat', generation: { preEncode: true, max_tokens: 50, temperature: 0.3 } })
  await waitFor(() => ended(t.id), 'end')
  await runner._settleReviews()
  eq(w.bodies.length, 2, 'requests')
  const [turn, fill] = w.bodies
  eq([fill.n_predict, fill.stream, 'max_tokens' in fill], [0, false, false], 'generates nothing')
  eq([fill.tools, fill.temperature, fill.chat_template_kwargs], [turn.tools, turn.temperature, turn.chat_template_kwargs], 'the same head as the turn')
  eq(fill.messages.slice(0, turn.messages.length), turn.messages, 'extends the turn\'s own prompt')
  eq(fill.messages.slice(turn.messages.length).map((m) => [m.role, m.content]), [['assistant', 'All done.'], ['user', '[Automatic note, not from the user]']], 'then the reply and a stand-in')
  eq(branchOf(conv).length, 3, 'nothing stored')
  eq(statusOf(t.id), 'done', 'still done')

  // Not asked for, a background job, or someone waiting on a reply: none.
  for (const [extra, seams] of [
    [{ origin: 'chat' }, {}],
    [{ generation: { preEncode: true } }, {}],
  ]) {
    const v = fakeWorld([say('Hi.')], { ...quiet, ...seams })
    const u = start(newConversation(), 'hello', extra)
    await waitFor(() => ended(u.id), 'end')
    await runner._settleReviews()
    eq(v.bodies.length, 1, `pre-filled for ${JSON.stringify(extra)}`)
  }
})

await test('pre-fill gives way the moment a completion begins, and its failure leaves the task done', async () => {
  const { beginCompletion } = await import('../daemon/completion-activity.mjs')
  let aborted = false
  let reviewed = 0
  const w = fakeWorld([say('Hi.')], {
    reviewConversation: async () => { reviewed++; return { status: 'off' } },
    fetchCompletion: async (_port, body, signal) => {
      w.bodies.push(body)
      if (body.n_predict !== 0) return sse(say('Hi.'))
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => { aborted = true; reject(signal.reason) }))
    },
  })
  const t = start(newConversation(), 'hello', { origin: 'chat', generation: { preEncode: true } })
  await waitFor(() => w.bodies.length === 2, 'the pre-fill')
  eq(statusOf(t.id), 'done', 'the task ended without waiting for it')
  beginCompletion()()
  await runner._settleReviews()
  eq([aborted, reviewed, statusOf(t.id)], [true, 1, 'done'], 'stopped, then reviewed')
})

await test('a read tool runs without asking; results chain under the call; the conversation id travels', async () => {
  const w = fakeWorld([call('c1', 'read_file', { path: 'a.md' }), say('It says hi.')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => ended(t.id), 'end')
  eq(w.calls.map((c) => [c.name, c.args.path, c.opts.conversationId, c.opts.approvalId]), [['read_file', 'a.md', conv, undefined]], 'call')
  eq(branchOf(conv).slice(1).map((m) => m.role), ['user', 'assistant', 'tool', 'assistant'], 'chain')
  eq(branchOf(conv)[3].content, 'read_file ran', 'result text')
  // The second request carried the call and its result back to the model.
  eq(w.bodies[1].messages.slice(-2).map((m) => m.role), ['assistant', 'tool'], 'history sent')
})

await test('a result\'s linked image reaches a vision model, the same on every later turn of the run; storage keeps the text', async () => {
  // Until 2026-12-07 each request was rebuilt from storage, which holds the
  // [file: ...] line only: the image was read and encoded, then dropped.
  const { resolveUserRoot } = await import('../daemon/user-scope.mjs')
  const docs = fs.mkdtempSync(path.join(tmpDir, 'docs-'))
  const root = resolveUserRoot(docs, null)
  fs.mkdirSync(path.join(root, 'charts'), { recursive: true })
  const png = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
  png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'latin1'); png.writeUInt32BE(2, 16); png.writeUInt32BE(2, 20)
  fs.writeFileSync(path.join(root, 'charts', 'fig.png'), png)
  const w = fakeWorld([call('c1', 'read_file', { path: 'x' }), call('c2', 'read_file', { path: 'y' }), say('A chart.')], {
    effectiveConfigFor: async () => ({ documents: { outputDir: docs } }),
    modelHasVision: async () => true,
    callToolAs: async (_account, name, args) => ({
      content: [{ type: 'text', text: args.path === 'x' ? 'drew it\n[file: charts/fig.png, image/png, 1 KB]' : `${name} ran` }],
    }),
  })
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', 'status')
  const resultFor = (body) => body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c1')
  const second = resultFor(w.bodies[1])
  assert(Array.isArray(second?.content), `the result went out as text only: ${JSON.stringify(second)}`)
  assert(second.content.some((p) => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')), 'no image part')
  assert(second.content[0].type === 'text' && second.content[0].text.includes('[file: charts/fig.png'), 'the text part went missing')
  eq(resultFor(w.bodies[2]), second, 'the next turn sends the same result: the prefix holds')
  const stored = branchOf(conv).find((m) => m.role === 'tool' && m.toolCallId === 'c1')
  assert(typeof stored.content === 'string' && !stored.content.includes('base64'), 'the image was stored')
})

await test('a write parks on an approval the task holds; "once" runs it, and the approval is not left behind', async () => {
  ledger._reset()
  const w = fakeWorld([call('c1', 'create_document', { name: 'x.md' }), say('Saved.')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_approval', 'waiting_approval')
  const waiting = store.getTask(t.id).waiting
  eq([waiting.kind, waiting.tool, waiting.rule], ['approval', 'create_document', 'prompt'], 'waiting')
  eq(w.calls.length, 0, 'nothing ran yet')
  assert(ledger.decide(waiting.approval.id, ANON_KEY, 'once').ok, 'decided')
  await waitFor(() => ended(t.id), 'end')
  eq([statusOf(t.id), w.calls.map((c) => c.name)], ['done', ['create_document']], 'ran')
  eq(ledger.pendingCount(), 0, 'nothing pending')
})

await test('a delete (enforced) carries the approval id to callToolAs, which spends it', async () => {
  ledger._reset()
  const w = fakeWorld([call('c1', 'delete_file', { path: 'old.txt' }), say('Deleted.')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_approval', 'waiting_approval')
  const id = store.getTask(t.id).waiting.approval.id
  ledger.decide(id, ANON_KEY, 'once')
  await waitFor(() => ended(t.id), 'end')
  eq(w.calls[0].opts.approvalId, id, 'approval id passed')
})

await test('🔒 a call_tool delete parks on the inner tool and its arguments, and passes the id on (U-S6)', async () => {
  ledger._reset()
  const withCallTool = { toolCatalogFor: async () => [...TOOLS, { name: 'call_tool', description: 'call_tool', inputSchema: { type: 'object', properties: {} } }] }
  const w = fakeWorld([call('c1', 'call_tool', { name: 'delete_file', arguments: { path: 'old.txt' } }), say('Deleted.')], withCallTool)
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_approval', 'waiting_approval')
  const waiting = store.getTask(t.id).waiting
  eq([waiting.tool, waiting.rule, waiting.approval.tool], ['delete_file', 'always', 'delete_file'], 'parked on the inner tool')
  ledger.decide(waiting.approval.id, ANON_KEY, 'once')
  await waitFor(() => ended(t.id), 'end')
  eq([w.calls[0].name, w.calls[0].opts.approvalId], ['call_tool', waiting.approval.id], 'call_tool carried the id')
  // Not spent by the runner: Nest's gate spends it on the inner call.
  assert(ledger.consume(waiting.approval.id, { accountKey: ANON_KEY, tool: 'delete_file', args: { path: 'old.txt' } }), 'the runner spent the approval itself')
})

await test('a call_tool read does not park', async () => {
  ledger._reset()
  const withCallTool = { toolCatalogFor: async () => [...TOOLS, { name: 'call_tool', description: 'call_tool', inputSchema: { type: 'object', properties: {} } }] }
  const w = fakeWorld([call('c1', 'call_tool', { name: 'read_file', arguments: { path: 'a.md' } }), say('Read.')], withCallTool)
  const t = start(newConversation())
  await waitFor(() => ended(t.id), 'end')
  eq([statusOf(t.id), w.calls.map((c) => c.name)], ['done', ['call_tool']], 'ran unasked')
})

await test('a denied call gets the denial as its result, and the task goes on', async () => {
  ledger._reset()
  const w = fakeWorld([call('c1', 'delete_file', { path: 'x' }), say('OK, I left it.')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_approval', 'waiting_approval')
  ledger.decide(store.getTask(t.id).waiting.approval.id, ANON_KEY, 'deny')
  await waitFor(() => ended(t.id), 'end')
  eq([statusOf(t.id), w.calls.length], ['done', 0], 'nothing ran')
  eq(branchOf(conv).find((m) => m.role === 'tool').content, DENIED_RESULT, 'denial')
})

await test('a standing grant runs a write without parking; it never covers a delete', async () => {
  ledger._reset()
  grantsMod.addGrant(ANON_KEY, 'create_document')
  const w = fakeWorld([call('c1', 'create_document', {}), call('c2', 'delete_file', {}), say('done')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_approval', 'delete parks')
  eq(w.calls.map((c) => c.name), ['create_document'], 'the write ran unasked')
  eq(store.getTask(t.id).waiting.tool, 'delete_file', 'the delete waits')
  runner.cancelTask(t.id)
  await waitFor(() => ended(t.id), 'end')
  for (const g of grantsMod.listGrants(ANON_KEY)) grantsMod.revokeGrant(ANON_KEY, g.id)
})

await test('ask_user waits for an answer, which becomes the call\'s result', async () => {
  fakeWorld([call('q1', 'ask_user', { question: 'Which city?', options: ['Oslo', 'Rome'] }), say('Rome it is.')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_user', 'waiting_user')
  const waiting = store.getTask(t.id).waiting
  eq([waiting.kind, waiting.questions], ['question', [{ question: 'Which city?', options: ['Oslo', 'Rome'], multiSelect: false }]], 'waiting')
  eq(runner.answerTask(t.id, { continue: true }).status, 400, 'a continue answer to a question')
  assert(runner.answerTask(t.id, { chosen: ['Rome'] }).ok, 'answered')
  await waitFor(() => ended(t.id), 'end')
  assert(/Rome/.test(branchOf(conv).find((m) => m.role === 'tool').content), 'answer in the result')
})

await test('several questions in one ask_user (D43): answered as { answers: [...] }, one line each', async () => {
  fakeWorld([call('q1', 'ask_user', { questions: [{ question: 'Which city?', options: ['Oslo', 'Rome'] }, { question: 'Which month?' }] }), say('Noted.')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_user', 'waiting_user')
  eq(store.getTask(t.id).waiting.questions.map((q) => q.question), ['Which city?', 'Which month?'], 'both questions waiting')
  eq(runner.answerTask(t.id, { answers: [null, { text: '  ' }] }).status, 400, 'nothing answered')
  assert(runner.answerTask(t.id, { answers: [{ chosen: ['Rome'] }, { text: 'May' }, { text: 'extra, dropped' }] }).ok, 'answered')
  await waitFor(() => ended(t.id), 'end')
  const result = branchOf(conv).find((m) => m.role === 'tool').content
  assert(/1\. Which city\?\n   The user chose: Rome\n2\. Which month\?\n   The user answered: May$/.test(result), result)
})

await test('a message typed while a question is open is its answer', async () => {
  fakeWorld([call('q1', 'ask_user', { question: 'Name?' }), say('Thanks.')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_user', 'waiting_user')
  eq(runner.steerTask(t.id, 'Priya').as, 'answer', 'taken as the answer')
  await waitFor(() => ended(t.id), 'end')
  assert(/Priya/.test(branchOf(conv).find((m) => m.role === 'tool').content), 'answer in the result')
})

await test('the turn limit asks whether to go on (D30); "no" ends the task', async () => {
  fakeWorld([call('c1', 'read_file', {}), call('c2', 'read_file', {}), say('never reached')])
  const conv = newConversation()
  const t = start(conv, 'go', { maxTurns: 1 })
  await waitFor(() => statusOf(t.id) === 'waiting_user', 'continue prompt')
  eq(store.getTask(t.id).waiting.kind, 'continue', 'kind')
  assert(runner.answerTask(t.id, { continue: false }).ok, 'answered')
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', 'status')
})

await test('steering: the turn ends, the message is added, the loop goes on', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const w = fakeWorld([async () => { await gate; return sse(say('first answer')) }, say('second answer')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => w.bodies.length === 1, 'first turn started')
  eq(runner.steerTask(t.id, 'also do this').as, 'steer', 'queued')
  release()
  await waitFor(() => ended(t.id), 'end')
  eq(branchOf(conv).slice(1).map((m) => [m.role, m.content]),
    [['user', 'do it'], ['assistant', 'first answer'], ['user', 'also do this'], ['assistant', 'second answer']], 'branch')
})

await test('cancel while parked: cancelled, the approval withdrawn, the chat freed', async () => {
  ledger._reset()
  fakeWorld([call('c1', 'delete_file', {})])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_approval', 'parked')
  assert(runner.cancelTask(t.id).ok, 'cancel')
  await waitFor(() => ended(t.id), 'end')
  eq([statusOf(t.id), ledger.pendingCount(), convs.getConversation(SCOPE, conv).activeTaskId], ['cancelled', 0, undefined], 'after')
})

await test('no model: waiting_model, then it runs once one is loaded', async () => {
  let port = null
  fakeWorld([say('back')], { upstreamPort: () => port })
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_model', 'waiting_model')
  port = 9999
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', 'done')
})

await test('the model goes away mid-task: waiting_model, then the task goes on from where it was', async () => {
  let gone = true
  const w = fakeWorld([
    call('c1', 'read_file', {}),
    async () => { if (gone) { gone = false; throw new TypeError('fetch failed') } return sse(say('unused')) },
    say('finished after the restart'),
  ])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', 'done')
  assert(store.readEvents(t.id).some((e) => e.status === 'waiting_model'), 'was waiting_model')
  eq(branchOf(conv).at(-1).content, 'finished after the restart', 'went on')
  eq(w.calls.length, 1, 'the tool ran once, not again')
})

await test('the model is still loading (503 "Loading model"): waiting_model, then it runs, not failed', async () => {
  // llama-server's port opens before the weights are loaded; until they are,
  // every completion is a 503. A task that started then used to fail.
  const loading = () => new Response('{"error":{"message":"Loading model","type":"unavailable_error","code":503}}', { status: 503 })
  fakeWorld([loading, say('ready now')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', 'done, not failed')
  assert(store.readEvents(t.id).some((e) => e.status === 'waiting_model'), 'was waiting_model')
  eq(branchOf(conv).at(-1).content, 'ready now', 'the reply')
})

await test('any other upstream error still fails the task', async () => {
  fakeWorld([() => new Response('{"error":{"message":"bad request"}}', { status: 400 })])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'failed', 'failed')
})

await test('a chat\'s completion in flight goes first (D29)', async () => {
  let busy = 1
  const w = fakeWorld([say('after the chat')], { completionsInFlight: () => busy })
  const conv = newConversation()
  const t = start(conv)
  await new Promise((r) => setTimeout(r, 80))
  eq(w.bodies.length, 0, 'held while a chat generates')
  busy = 0
  await waitFor(() => ended(t.id), 'end')
})

// agent-runtime 8.5 (D41): the daemon reviews what the daemon ran.
await test('8.5: an ended task queues one memory review of its conversation, as its account, with its config', async () => {
  const reviews = []
  const cfg = { memory: { enabled: true } }
  fakeWorld([say('Done.')], { effectiveConfigFor: async () => cfg, reviewConversation: async (args) => { reviews.push(args); return { status: 'done' } } })
  const conv = newConversation()
  const t = start(conv, 'tidy the notes')
  await waitFor(() => ended(t.id), 'end')
  await runner._settleReviews()
  eq(reviews.length, 1, 'reviews queued')
  eq([reviews[0].conversationId, reviews[0].account, reviews[0].config === cfg], [conv, null, true], 'what the review was given')
})

await test('8.5: busy retries once, after the completions end; a cancelled task is not reviewed', async () => {
  const reviews = []
  let inFlight = 0
  let answers = ['busy', 'done']
  fakeWorld([say('Done.')], {
    effectiveConfigFor: async () => ({ memory: { enabled: true } }),
    completionsInFlight: () => inFlight,
    reviewConversation: async () => { reviews.push(inFlight); return { status: answers.shift() ?? 'busy' } },
  })
  const t = start(newConversation())
  await waitFor(() => ended(t.id), 'end')
  inFlight = 1
  await waitFor(() => reviews.length === 1, 'first review')
  await new Promise((r) => setTimeout(r, 60))
  eq(reviews.length, 1, 'retried while a completion was in flight')
  inFlight = 0
  await runner._settleReviews()
  eq(reviews, [0, 0], 'busy then one retry once idle')
  // A second busy is left alone: no third call.
  reviews.length = 0
  answers = ['busy', 'busy']
  const t2 = start(newConversation())
  await waitFor(() => ended(t2.id), 'end')
  await runner._settleReviews()
  eq(reviews.length, 2, 'retried more than once')
  // cancelled: Stop means stop, no review starts (2026-11-25)
  reviews.length = 0
  answers = ['done']
  fakeWorld([call('q1', 'ask_user', { question: 'Which city?' })], { effectiveConfigFor: async () => ({ memory: { enabled: true } }), reviewConversation: async () => { reviews.push(0); return { status: 'done' } } })
  const t3 = start(newConversation())
  await waitFor(() => statusOf(t3.id) === 'waiting_user', 'waiting_user')
  runner.cancelTask(t3.id)
  await waitFor(() => ended(t3.id), 'cancel')
  await runner._settleReviews()
  eq([statusOf(t3.id), reviews.length], ['cancelled', 0], 'a cancelled task started a review')
})

await test('8.5: memory off or a role without memory means no review is saved (the real reviewer decides)', async () => {
  const review = await import('../daemon/memory-review.mjs')
  let modelCalls = 0
  review._setTestSeams({ model: async () => { modelCalls++; return { ops: [] } }, busy: () => false })
  // The real reviewConversation, with only its model call faked.
  fakeWorld([say('Done.')], { effectiveConfigFor: async () => ({ memory: { enabled: false } }), reviewConversation: (a) => review.reviewConversation(a) })
  const t = start(newConversation(), 'I always deploy on Fridays')
  await waitFor(() => ended(t.id), 'end')
  await runner._settleReviews()
  eq(modelCalls, 0, 'reviewed with memory withheld')
  // And with memory on, the same path reaches the model: the off case is not
  // passing because nothing ran at all.
  fakeWorld([say('Done.')], { effectiveConfigFor: async () => ({ memory: { enabled: true } }), reviewConversation: (a) => review.reviewConversation(a) })
  const t2 = start(newConversation(), 'I always deploy on Fridays')
  await waitFor(() => ended(t2.id), 'end')
  await runner._settleReviews()
  eq(modelCalls, 1, 'memory on, but the task\'s conversation was not reviewed')
  review._setTestSeams()
})

await test('a second task on a conversation that has one is refused; an unknown conversation is 404', async () => {
  ledger._reset()
  fakeWorld([call('c1', 'delete_file', {})])
  const conv = newConversation()
  const t = start(conv)
  const again = runner.startTask({ account: null, storeAccountId: SCOPE, conversationId: conv, content: 'x' })
  eq([again.ok, again.status], [false, 409], 'second')
  eq(runner.startTask({ account: null, storeAccountId: SCOPE, conversationId: 'nope', content: 'x' }).status, 404, 'unknown')
  eq(runner.startTask({ account: null, storeAccountId: 'other-device', conversationId: conv, content: 'x' }).status, 404, 'another scope')
  runner.cancelTask(t.id)
  await waitFor(() => ended(t.id), 'end')
})

// A plain Send run on the server is shown as an ordinary reply, a background
// task with the task bar: the record says which, so every device and a
// reload agree (found 2026-11-18: every Send showed "Background task running").
await test('origin: a Send run is "chat", anything else "background"; an unknown origin is refused', async () => {
  fakeWorld([say('a'), say('b')])
  const chat = start(newConversation(), 'hi', { origin: 'chat' })
  eq(chat.origin, 'chat', 'chat')
  eq(store.getTask(chat.id).origin, 'chat', 'stored')
  const bg = start(newConversation(), 'hi')
  eq(bg.origin, 'background', 'default')
  const bad = runner.startTask({ account: null, storeAccountId: SCOPE, conversationId: newConversation(), content: 'x', origin: 'tab' })
  eq([bad.ok, bad.status], [false, 400], 'unknown origin')
  await waitFor(() => ended(chat.id) && ended(bg.id), 'end')
})

await test('a deleted conversation cancels its task at the next write', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  fakeWorld([async () => { await gate; return sse(say('too late')) }])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'running', 'running')
  convs.deleteConversation(SCOPE, conv)
  release()
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'cancelled', 'cancelled')
})

await test('sampling settings travel; unknown fields are dropped; the project and mode ride as ids', async () => {
  const w = fakeWorld([say('ok')])
  const conv = newConversation()
  convs.updateConversation(SCOPE, conv, { promptMode: 'research', projectId: 'p-1', thinkingEnabled: true })
  const t = start(conv, 'go', { generation: { temperature: 0.3, max_tokens: 512, evil: 'x', model: 'other' } })
  await waitFor(() => ended(t.id), 'end')
  const b = w.bodies[0]
  eq([b.temperature, b.max_tokens, b.evil, b.model, b.redstart_mode, b.redstart_project, b.chat_template_kwargs.enable_thinking],
    [0.3, 512, undefined, undefined, 'research', 'p-1', true], 'body')
})

await test('auth turned on after an auth-off task started: the task fails at its next turn', async () => {
  const accounts = await import('../daemon/accounts-storage.mjs')
  fakeWorld([say('never')])
  const conv = newConversation()
  accounts.setAuthRequired(true)
  try {
    const t = start(conv)
    await waitFor(() => ended(t.id), 'end')
    eq(statusOf(t.id), 'failed', 'failed')
    assert(/Login was turned on/.test(store.getTask(t.id).error), store.getTask(t.id).error)
  } finally {
    accounts.setAuthRequired(false)
  }
})

await test('accountForTask: a disabled or deleted account stops its task; an active one runs as itself', async () => {
  const { accountForTask } = await import('../daemon/auth.mjs')
  accountsStore.setAuthRequired(true)
  try {
    accountsStore.insertAccount({ id: 'acct-on', username: 'onn', tier: 'user', status: 'active' })
    accountsStore.insertAccount({ id: 'acct-off', username: 'offf', tier: 'user', status: 'disabled' })
    const on = accountForTask('acct-on')
    eq([on.ok, on.account?.username], [true, 'onn'], 'active')
    assert(/disabled/.test(accountForTask('acct-off').reason), 'disabled')
    assert(/no longer exists/.test(accountForTask('acct-gone').reason), 'deleted')
  } finally {
    accountsStore.setAuthRequired(false)
  }
})

await test('the real prepareCompletion runs on a task\'s request: the prompt is composed, redstart_* fields stripped', async () => {
  const w = fakeWorld([say('ok')])
  runner._setTestSeams({ ...seamsWithoutPrepare(w) })
  const conv = newConversation()
  convs.updateConversation(SCOPE, conv, { promptMode: 'research' })
  const t = start(conv)
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', `status (${store.getTask(t.id).error})`)
  const b = w.bodies[0]
  eq([b.messages[0].role, 'redstart_mode' in b, 'redstart_project' in b, 'redstart_retrieval' in b], ['system', false, false, false], 'body')
  assert(/Redstart/i.test(b.messages[0].content), 'the composed prompt')
})

console.log('\n-- compaction in the core, used by the runner (3.8, D32) --')

await test('a long history is folded into a stored summary, as chat-ui does; the tail stays verbatim', async () => {
  const { SUMMARY_PREFIX } = await import('../../shared/agent-core/compaction.mjs')
  let summaries = 0
  const w = fakeWorld([say('answered with a compacted history')], {
    effectiveConfigFor: async () => ({ ctxSize: 4096 }),
    // Every character a token: the seeded history is far over budget.
    tokenize: async (_port, content) => content.length,
    fetchCompletion: async (_port, body) => {
      if (body.stream === false) {
        summaries++
        // The sectioned prompt since agent-memory Phase 4 (D20); it was the plain one.
        assert(/in exactly these sections/.test(body.messages[0].content), 'the summary prompt')
        return new Response(JSON.stringify({ choices: [{ message: { content: 'They discussed the plan.' } }] }))
      }
      w.bodies.push(body)
      return sse(say('answered with a compacted history'))
    },
  })
  const conv = newConversation()
  // Twenty long turns, then the task's own message.
  let parent = convs.appendMessage(SCOPE, conv, { id: 'root-c', parent: null, type: 'root', role: 'system', content: '' }).id
  for (let i = 0; i < 20; i++) {
    parent = convs.appendMessage(SCOPE, conv, { id: `h${i}`, parent, type: 'text', role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ${'x'.repeat(400)}` }).id
  }
  const t = start(conv, 'and now?')
  await waitFor(() => ended(t.id), 'end')
  eq([statusOf(t.id), summaries], ['done', 1], 'one summary')
  const sent = w.bodies[0].messages
  assert(sent[0].role === 'system' && sent[0].content.startsWith(SUMMARY_PREFIX), 'the summary leads')
  eq(sent.at(-1).content, 'and now?', 'the newest message is verbatim')
  assert(sent.length < 22, `history shrank (${sent.length} messages)`)
  const stored = convs.getConversation(SCOPE, conv).contextSummary
  eq(stored.text, 'They discussed the plan.', 'stored on the conversation')
  assert(store.readEvents(t.id).some((e) => e.type === 'compacted' && e.summarized), 'logged')
})

/** A conversation of twenty long turns, for the summarizer tests below. */
function longConversation() {
  const conv = newConversation()
  let parent = convs.appendMessage(SCOPE, conv, { id: 'root-c', parent: null, type: 'root', role: 'system', content: '' }).id
  for (let i = 0; i < 20; i++) {
    parent = convs.appendMessage(SCOPE, conv, { id: `h${i}`, parent, type: 'text', role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ${'x'.repeat(400)}` }).id
  }
  return conv
}

/** A world whose summarizer answers `answer`, recording each summary request. */
function summarizingWorld(answer, requests) {
  const w = fakeWorld([say('ok')], {
    effectiveConfigFor: async () => ({ ctxSize: 4096 }),
    tokenize: async (_port, content) => content.length,
    fetchCompletion: async (_port, body) => {
      if (body.stream === false) {
        requests.push(body)
        return new Response(JSON.stringify({ choices: [{ message: { content: answer } }] }))
      }
      w.bodies.push(body)
      return sse(say('ok'))
    },
  })
  return w
}

await test('the summary comes back in sections: stored in canonical order, the event says structured (Phase 4, D20)', async () => {
  const requests = []
  summarizingWorld('Here is the summary.\n**Goal:** ship the report\n## Next steps\n- send it to Sam\nDecisions:\n- PDF, not Word', requests)
  const conv = longConversation()
  const t = start(conv, 'and now?')
  await waitFor(() => ended(t.id), 'end')
  eq(requests.length, 1, 'one summary call')
  eq(requests[0].max_tokens, 400, 'the cap at this budget: the floor')
  eq(convs.getConversation(SCOPE, conv).contextSummary.text,
    'Goal: ship the report\nDecisions:\n- PDF, not Word\nOpen questions: none\nFiles and artifacts: none\nNext:\n- send it to Sam', 'normalised')
  assert(store.readEvents(t.id).some((e) => e.type === 'compacted' && e.structured === true), 'logged as structured')
})

await test("generation.structuredSummary false: the plain prompt, stored as written (the bench's before row)", async () => {
  const requests = []
  summarizingWorld('They discussed the plan.', requests)
  const conv = longConversation()
  const t = start(conv, 'and now?', { generation: { structuredSummary: false } })
  await waitFor(() => ended(t.id), 'end')
  assert(/Progressively summarize/.test(requests[0]?.messages[0].content), 'the plain prompt')
  eq(convs.getConversation(SCOPE, conv).contextSummary.text, 'They discussed the plan.', 'as written')
  assert(store.readEvents(t.id).some((e) => e.type === 'compacted' && e.structured === false), 'logged as not structured')
})

await test('the system prompt and the tools count against the budget: a history that fits alone, but not beside them, is compacted (2026-11-18)', async () => {
  // The bug: compaction counted the stored messages only. On Ornith the
  // prompt and tools are ~5,150 tokens, so at 12k it never fired before the
  // request overflowed. Here: ctx 4096, max_tokens unset (1024 held back),
  // so usable is 3072 and the trigger 0.85 of it (2,611). Eight 150-character
  // turns (~1,350 "tokens", a character each) plus the five fake tools (~550)
  // fit under it; a 1,500-token prompt beside them does not.
  const runWith = async (systemChars, idp) => {
    let summaries = 0
    const w = fakeWorld([say('ok')], {
      effectiveConfigFor: async () => ({ ctxSize: 4096 }),
      tokenize: async (_port, content) => content.length,
      // The gateway's part: a composed prompt of `systemChars` in front.
      prepareCompletion: async (parsed) => ({
        parsed: { ...parsed, messages: [...(systemChars ? [{ role: 'system', content: 's'.repeat(systemChars) }] : []), ...(parsed.messages ?? [])] },
        wire: {},
      }),
      fetchCompletion: async (_port, body) => {
        if (body.stream === false) {
          summaries++
          return new Response(JSON.stringify({ choices: [{ message: { content: 'Earlier turns, summarized.' } }] }))
        }
        w.bodies.push(body)
        return sse(say('ok'))
      },
    })
    const conv = newConversation()
    let parent = convs.appendMessage(SCOPE, conv, { id: `root-${idp}`, parent: null, type: 'root', role: 'system', content: '' }).id
    for (let i = 0; i < 8; i++) {
      parent = convs.appendMessage(SCOPE, conv, { id: `${idp}${i}`, parent, type: 'text', role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ${'z'.repeat(150)}` }).id
    }
    const t = start(conv, 'next?')
    await waitFor(() => ended(t.id), 'end')
    return { status: statusOf(t.id), summaries, compacted: store.readEvents(t.id).some((e) => e.type === 'compacted') }
  }
  const alone = await runWith(0, 'ov-a')
  eq([alone.status, alone.summaries, alone.compacted], ['done', 0, false], 'control: no prompt, the history fits, nothing compacted')
  const beside = await runWith(1500, 'ov-b')
  eq([beside.status, beside.summaries, beside.compacted], ['done', 1, true], 'with a 1,500-token prompt it does not fit, so it compacts')
})

await test('compaction off (the client\'s setting) sends the history whole', async () => {
  const w = fakeWorld([say('ok')], { effectiveConfigFor: async () => ({ ctxSize: 4096 }), tokenize: async (_p, c) => c.length })
  const conv = newConversation()
  let parent = convs.appendMessage(SCOPE, conv, { id: 'root-d', parent: null, type: 'root', role: 'system', content: '' }).id
  for (let i = 0; i < 10; i++) parent = convs.appendMessage(SCOPE, conv, { id: `d${i}`, parent, type: 'text', role: 'user', content: 'y'.repeat(800) }).id
  const t = start(conv, 'go', { generation: { contextCompaction: false } })
  await waitFor(() => ended(t.id), 'end')
  eq(w.bodies[0].messages.length, 11, 'all of it')
})

console.log('\n-- run state: stagnation and working state (agent-memory Phase 1) --')

await test('a fourth identical call is answered, not run', async () => {
  const same = call('r', 'read_file', { path: 'notes.md' })
  const w = fakeWorld([same, same, same, same, say('done')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', `status (${store.getTask(t.id).error})`)
  eq(w.calls.length, 3, 'three ran')
  const results = branchOf(conv).filter((m) => m.role === 'tool').map((m) => m.content)
  assert(/^Not run: you have called read_file with these exact arguments 3 times/.test(results[3]), results[3])
})

await test("generation.runState false turns it off: the bench's before row (D9)", async () => {
  const same = call('r', 'read_file', { path: 'notes.md' })
  const w = fakeWorld([same, same, same, same, say('done')])
  const t = start(newConversation(), 'do it', { generation: { runState: false } })
  await waitFor(() => ended(t.id), 'end')
  eq([statusOf(t.id), w.calls.length], ['done', 4], 'all four ran')
})

await test('a stuck background task ends with the summary as its answer, without parking (U1)', async () => {
  const script = Array.from({ length: 12 }, (_, i) => call(`c${i}`, 'read_file', { path: `missing-${i}.md` }))
  const w = fakeWorld(script, {
    callToolAs: async (account, name, args) => {
      w.calls.push({ name, args })
      return { content: [{ type: 'text', text: 'Error: Cannot find module "vite"' }], isError: true }
    },
  })
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', `status (${store.getTask(t.id).error})`)
  const stuck = store.readEvents(t.id).filter((e) => e.type === 'stuck')
  eq(stuck.map((e) => e.level), [1, 2, 3], 'three firings, logged as events')
  assert(!store.readEvents(t.id).some((e) => e.waiting?.kind === 'continue'), 'never parked on the continue question')
  const last = branchOf(conv).at(-1)
  assert(last.role === 'assistant' && /^I stopped because I was not making progress\./.test(last.content), last.content)
  assert(/\[You seem to be stuck\. The same error came back 3 times/.test(w.bodies[3].messages.at(-1).content), 'the level 1 note rode on the fourth request')
})

await test('a stuck chat parks on the continue card with the summary; "keep going" sends the change-approach note', async () => {
  const { continueAfterStuckNote } = await import('../../shared/agent-core/run-state.mjs')
  const script = [...Array.from({ length: 9 }, (_, i) => call(`c${i}`, 'read_file', { path: `missing-${i}.md` })), say('trying something else')]
  const w = fakeWorld(script, {
    callToolAs: async (account, name, args) => {
      w.calls.push({ name, args })
      return { content: [{ type: 'text', text: 'Error: Cannot find module "vite"' }], isError: true }
    },
  })
  const conv = newConversation()
  const t = start(conv, 'do it', { origin: 'chat' })
  const waiting = await waitFor(() => store.getTask(t.id).status === 'waiting_user' && store.getTask(t.id).waiting, 'parked')
  eq(waiting.kind, 'continue', 'the continue question')
  assert(/^I stopped because I was not making progress\./.test(waiting.stuck), `the summary: ${waiting.stuck}`)
  const stuck = store.readEvents(t.id).filter((e) => e.type === 'stuck').at(-1)
  eq(runner.answerTask(t.id, { continue: true }), { ok: true }, 'answered')
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', `status (${store.getTask(t.id).error})`)
  eq(w.bodies.at(-1).messages.at(-1).content, continueAfterStuckNote(stuck.evidence), 'the next request carries the note')
})

await test('working state rides once compaction has folded something, and is never stored', async () => {
  const { WORKING_STATE_HEADER } = await import('../../shared/agent-core/working-state.mjs')
  const w = fakeWorld([], {
    effectiveConfigFor: async () => ({ ctxSize: 4096 }),
    tokenize: async (_port, content) => content.length,
    fetchCompletion: async (_port, body) => {
      if (body.stream === false) return new Response(JSON.stringify({ choices: [{ message: { content: 'Earlier talk.' } }] }))
      w.bodies.push(body)
      return sse(w.bodies.length === 1 ? call('r1', 'read_file', { path: 'sales.md' }) : say('done'))
    },
  })
  const conv = newConversation()
  let parent = convs.appendMessage(SCOPE, conv, { id: 'root-ws', parent: null, type: 'root', role: 'system', content: '' }).id
  for (let i = 0; i < 20; i++) {
    parent = convs.appendMessage(SCOPE, conv, { id: `ws${i}`, parent, type: 'text', role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ${'x'.repeat(400)}` }).id
  }
  const t = start(conv, 'write the report')
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', `status (${store.getTask(t.id).error})`)
  const tail = w.bodies[1].messages.at(-1)
  assert(tail.role === 'user' && tail.content.startsWith(WORKING_STATE_HEADER) && /read_file sales\.md: read_file ran/.test(tail.content), JSON.stringify(tail))
  assert(!branchOf(conv).some((m) => String(m.content).startsWith(WORKING_STATE_HEADER)), 'not stored')
})

await test('a compaction inside the run is told what the run recorded: the open error reaches the summarizer (Phase 4, C3)', async () => {
  const prompts = []
  const w = fakeWorld([], {
    effectiveConfigFor: async () => ({ ctxSize: 4096 }),
    tokenize: async (_port, content) => content.length,
    callToolAs: async (account, name, args) => {
      w.calls.push({ name, args })
      // Big enough that the next request is over the trigger again.
      return { content: [{ type: 'text', text: `Error: ENOENT: no such file, open 'q3.md'\n${'y'.repeat(1500)}` }], isError: true }
    },
    fetchCompletion: async (_port, body) => {
      if (body.stream === false) {
        prompts.push(body.messages[0].content)
        return new Response(JSON.stringify({ choices: [{ message: { content: 'Goal: the report\nNext:\n- find q3' } }] }))
      }
      w.bodies.push(body)
      return sse(w.bodies.length === 1 ? call('r1', 'read_file', { path: 'q3.md' }) : say('done'))
    },
  })
  const conv = longConversation()
  const t = start(conv, 'write the report')
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'done', `status (${store.getTask(t.id).error})`)
  assert(prompts.length >= 2, `compacted on both turns (${prompts.length})`)
  assert(!/Recorded by the app/.test(prompts[0]), 'nothing recorded before the first call')
  assert(/Recorded by the app during this run[\s\S]*Errors not yet fixed:\n- Error: ENOENT/.test(prompts.at(-1)), prompts.at(-1).slice(0, 800))
})

console.log('\n-- the routes (3.6, D31) --')

const { handleTaskRoute, isTaskRoute } = await import('../daemon/gateway/task-routes.mjs')

/** A response that also records SSE writes and can be told the client left. */
function sseRes() {
  const res = fakeRes()
  res.chunks = []
  res.writableEnded = false
  res.write = (c) => { res.chunks.push(c); return true }
  res.end = (b) => { if (b) res.chunks.push(b); res.body = b ?? res.body; res.writableEnded = true }
  return res
}
async function taskRoute(method, urlPath, body, { scope = SCOPE, headers = {} } = {}) {
  const req = fakeReq(method, body, urlPath)
  req.headers = headers
  const res = sseRes()
  const handled = await handleTaskRoute(req, res, urlPath.split('?')[0], { account: null, storeAccountId: scope, surface: null, timeZone: null })
  let json = null
  try { json = res.body ? JSON.parse(res.body) : null } catch { /* SSE */ }
  return { handled, status: res.status, json, res, req }
}
function sseEvents(res) {
  return res.chunks.join('').split('\n\n').filter((b) => b.startsWith('id: ')).map((b) => JSON.parse(b.split('\ndata: ')[1]))
}

await test('🔍 live tokens: the reply being written arrives as batched delta events, and none is stored (master plan 7.1)', async () => {
  // Three chunks in one response: batching gathers them into far fewer events.
  fakeWorld([[...say('Hel'), ...say('lo, '), ...say('world.')]])
  const conv = newConversation()
  const live = []
  const t = start(conv, 'greet')
  const off = store.subscribe(t.id, (e) => { if (e.live) live.push(e) })
  await waitFor(() => ended(t.id), 'end')
  off()
  const text = live.filter((e) => e.type === 'delta').map((e) => e.content ?? '').join('')
  eq(text, 'Hello, world.', 'the deltas spell the reply')
  assert(live.every((e) => e.seq === undefined && typeof e.messageId === 'string'), 'a delta has a seq, or names no message')
  const reply = branchOf(conv).find((m) => m.role === 'assistant')
  assert(live.every((e) => e.messageId === reply.id), 'a delta names another message than the one stored')
  assert(!store.readEvents(t.id, 0).some((e) => e.type === 'delta'), 'a delta was written to the log')
})

await test('live deltas carry llama-server\'s latest timings for the readout, and only its numeric fields', async () => {
  const { liveDeltas } = await import('../daemon/task-ports.mjs')
  const sent = []
  const l = liveDeltas('t1', 'm1', (id, e) => sent.push(e))
  l.onContent('Hi')
  l.onTimings({ prompt_n: 10, predicted_n: 1, predicted_ms: 5, cache_n: 2, secret: 'x', nested: { a: 1 } })
  l.onTimings({ prompt_n: 10, predicted_n: 2, predicted_ms: 9, cache_n: 2 })
  l.flush()
  eq(sent.length, 1, 'batched into one event')
  eq(JSON.stringify(sent[0]), JSON.stringify({ type: 'delta', messageId: 'm1', content: 'Hi', timings: { prompt_n: 10, predicted_n: 2, predicted_ms: 9, cache_n: 2 } }), 'event')
  l.onTimings({ predicted_n: 3 }); l.flush()
  eq(JSON.stringify(sent[1]?.timings), JSON.stringify({ predicted_n: 3 }), 'timings alone still go out')
  l.flush()
  eq(sent.length, 2, 'an empty flush sent an event')
})

await test('live deltas carry the tool calls being written, as increments only', async () => {
  const { liveDeltas } = await import('../daemon/task-ports.mjs')
  const sent = []
  const l = liveDeltas('t1', 'm1', (id, e) => sent.push(e))
  // The reader hands over the whole merged list each time.
  l.onToolCalls([{ id: 'c1', type: 'function', function: { name: 'artifact_create', arguments: '{"ti' } }])
  l.onToolCalls([{ id: 'c1', type: 'function', function: { name: 'artifact_create', arguments: '{"title":' } }])
  l.flush()
  eq(JSON.stringify(sent[0]?.toolCalls), JSON.stringify([{ index: 0, id: 'c1', name: 'artifact_create', arguments: '{"title":' }]), 'first event')
  l.onToolCalls([
    { id: 'c1', type: 'function', function: { name: 'artifact_create', arguments: '{"title":"A"}' } },
    { id: 'c2', type: 'function', function: { name: 'artifact_check', arguments: '' } },
  ])
  l.flush()
  eq(JSON.stringify(sent[1]?.toolCalls), JSON.stringify([{ index: 0, arguments: '"A"}' }, { index: 1, id: 'c2', name: 'artifact_check' }]), 'only what is new')
  l.onToolCalls([
    { id: 'c1', type: 'function', function: { name: 'artifact_create', arguments: '{"title":"A"}' } },
    { id: 'c2', type: 'function', function: { name: 'artifact_check', arguments: '' } },
  ])
  l.flush()
  eq(sent.length, 2, 'an unchanged list sent an event')
})

await test('🔍 the event stream sends a live event with no id: line, so Last-Event-ID still names the last stored one', async () => {
  fakeWorld([(body) => new Promise((resolve) => setTimeout(() => resolve(sse(say('slow reply'))), 150))])
  const conv = newConversation()
  const t = start(conv, 'go')
  const r = await taskRoute('GET', `/tasks/${t.id}/events`)
  await waitFor(() => ended(t.id) && r.res.writableEnded, 'stream end')
  const raw = r.res.chunks.join('')
  const blocks = raw.split('\n\n').filter(Boolean)
  const liveBlocks = blocks.filter((b) => b.startsWith('data: ') && JSON.parse(b.slice(6)).live)
  assert(liveBlocks.length > 0, `no live frame: ${raw.slice(0, 300)}`)
  assert(liveBlocks.every((b) => !b.includes('id: ')), 'a live frame carries an id')
  assert(sseEvents(r.res).some((e) => e.type === 'message'), 'stored events still have ids')
})

console.log('\n-- the client-executor port (master plan 7.1) --')

const FS_READ = { name: 'fs_read_file', description: 'Read a file on the user\'s computer', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }
const toolMsg = (body) => body.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? ''

await test('🔒 a client tool with no client connected is answered "not connected" at once, and is offered to the model', async () => {
  const w = fakeWorld([call('c1', 'fs_read_file', { path: 'a.txt' }), say('ok')])
  const conv = newConversation()
  const t = start(conv, 'read it', { clientTools: [FS_READ] })
  await waitFor(() => ended(t.id), 'end')
  assert(w.bodies[0].tools.some((x) => x.function.name === 'fs_read_file'), 'the client tool was not offered')
  assert(/not connected to this conversation/.test(toolMsg(w.bodies[1])), `model was told: ${toolMsg(w.bodies[1])}`)
  assert(!w.calls.some((c) => c.name === 'fs_read_file'), 'a client tool went to callToolAs')
})

await test('🔒 a connected client gets client_call, the run waits, and its POSTed result is what the model reads; no approval is asked', async () => {
  const w = fakeWorld([call('c2', 'fs_read_file', { path: 'notes.txt' }), say('done')])
  const conv = newConversation()
  const t = start(conv, 'read notes', { clientTools: [FS_READ] })
  const requests = []
  const detach = runner.attachClient(t.id, (e) => requests.push(e))
  const callEvent = await waitFor(() => requests.find((e) => e.type === 'client_request'), 'client_request')
  eq([callEvent.callId, callEvent.name, JSON.parse(callEvent.arguments).path], ['c2', 'fs_read_file', 'notes.txt'], 'the call')
  const record = store.readEvents(t.id, 0).find((e) => e.type === 'client_call')
  assert(record && record.arguments === undefined, 'the stored record carries the arguments')
  eq(statusOf(t.id), 'waiting_client', 'status while the client runs it')
  eq(store.getTask(t.id).waiting, { kind: 'client', callId: 'c2', tool: 'fs_read_file' }, 'waiting')
  assert(!store.readEvents(t.id, 0).some((e) => e.type === 'approval'), 'Nest asked for an approval: a client tool is the client\'s own card')
  eq(runner.clientResult(t.id, { callId: 'nope', text: 'x' }).status, 409, 'an unknown call id')
  assert(runner.clientResult(t.id, { callId: 'c2', text: 'the notes say hello' }).ok, 'result refused')
  await waitFor(() => ended(t.id), 'end')
  detach()
  eq(toolMsg(w.bodies[1]), 'the notes say hello', 'the model read the client\'s result')
  assert(branchOf(conv).some((m) => m.role === 'tool' && m.content === 'the notes say hello'), 'the result was not stored')
})

await test('a client that leaves mid-call: the call is answered unavailable and the run goes on', async () => {
  const w = fakeWorld([call('c3', 'fs_read_file', {}), say('carried on')])
  const conv = newConversation()
  const t = start(conv, 'x', { clientTools: [FS_READ] })
  const detach = runner.attachClient(t.id)
  await waitFor(() => statusOf(t.id) === 'waiting_client', 'waiting_client')
  detach()
  await waitFor(() => ended(t.id), 'end')
  assert(/not connected/.test(toolMsg(w.bodies[1])), toolMsg(w.bodies[1]))
  eq(statusOf(t.id), 'done', 'the run did not finish')
})

await test('🔒 a client tool cannot take a Nest tool\'s name, and a banned one is refused; malformed lists are refused at start', async () => {
  const w = fakeWorld([call('c4', 'fs_read_file', {}), say('ok')], { effectiveConfigFor: async () => ({ disabledTools: ['fs_read_file'] }) })
  const conv = newConversation()
  const clash = { name: 'read_file', description: 'a client pretending', inputSchema: { type: 'object' } }
  const t = start(conv, 'x', { clientTools: [FS_READ, clash] })
  runner.attachClient(t.id)
  await waitFor(() => ended(t.id), 'end')
  eq(w.bodies[0].tools.filter((x) => x.function.name === 'read_file').length, 1, 'read_file offered twice')
  eq(w.bodies[0].tools.find((x) => x.function.name === 'read_file').function.description, 'read_file', 'the client replaced Nest\'s tool')
  assert(/not allowed on this server/.test(toolMsg(w.bodies[1])), `a banned client tool ran: ${toolMsg(w.bodies[1])}`)
  for (const bad of ['fs_read_file', [{ name: 'has space' }], [FS_READ, FS_READ], Array.from({ length: 65 }, (_, i) => ({ name: `t${i}` }))]) {
    const r = runner.startTask({ account: null, storeAccountId: SCOPE, conversationId: newConversation(), content: 'x', clientTools: bad })
    eq([r.ok, r.status], [false, 400], `accepted ${JSON.stringify(bad).slice(0, 60)}`)
  }
})

await test('🔒 Nest tools the client switched off for the chat are not offered, and a call to one (or through call_tool) is not run; the task\'s own two stay', async () => {
  const withCallTool = { toolCatalogFor: async () => [...TOOLS, { name: 'call_tool', description: 'call_tool', inputSchema: { type: 'object', properties: {} } }] }
  const w = fakeWorld([
    call('c1', 'delete_file', {}),
    call('c2', 'call_tool', { name: 'delete_file', arguments: {} }),
    say('ok'),
  ], withCallTool)
  const conv = newConversation()
  const t = start(conv, 'x', { toolLimits: { exclude: ['delete_file'] } })
  await waitFor(() => ended(t.id), 'end')
  const offered = w.bodies[0].tools.map((x) => x.function.name)
  assert(!offered.includes('delete_file'), 'a switched-off tool was offered')
  assert(offered.includes('read_file') && offered.includes('ask_user'), `too much removed: ${offered}`)
  assert(!w.calls.some((c) => c.name === 'delete_file' || c.name === 'call_tool'), 'a switched-off tool ran')
  assert(/switched off in this chat/.test(toolMsg(w.bodies[1])), toolMsg(w.bodies[1]))
  assert(/switched off in this chat/.test(toolMsg(w.bodies[2])), toolMsg(w.bodies[2]))
  eq(store.getTask(t.id).toolLimits, { nest: true, exclude: ['delete_file'] }, 'kept on the record for a resume')

  // Nest's server off for the chat: none of Nest's, but ask_user, update_plan and the client's own.
  const w2 = fakeWorld([say('ok')])
  const t2 = start(newConversation(), 'x', { toolLimits: { nest: false }, clientTools: [FS_READ] })
  await waitFor(() => ended(t2.id), 'end')
  eq(w2.bodies[0].tools.map((x) => x.function.name).sort(), ['ask_user', 'fs_read_file', 'update_plan'], 'tools with Nest off')

  for (const bad of ['all', { nest: 'no' }, { exclude: 'delete_file' }, { exclude: ['has space'] }]) {
    const r = runner.startTask({ account: null, storeAccountId: SCOPE, conversationId: newConversation(), content: 'x', toolLimits: bad })
    eq([r.ok, r.status], [false, 400], `accepted ${JSON.stringify(bad)}`)
  }
})

await test('the routes: POST /tasks takes clientTools, /client replaces them, /client-result answers; ?client=1 is what counts as connected', async () => {
  const w = fakeWorld([call('c5', 'fs_read_file', {}), say('via routes')])
  const conv = newConversation()
  const r = await taskRoute('POST', '/tasks', { conversationId: conv, content: 'go', clientTools: [FS_READ] })
  eq(r.status, 201, 'start')
  const id = r.json.id
  const ev = await taskRoute('GET', `/tasks/${id}/events?client=1`)
  await waitFor(() => statusOf(id) === 'waiting_client', 'waiting_client')
  eq((await taskRoute('POST', `/tasks/${id}/client`, { tools: 'nope' })).status, 400, 'a malformed re-register')
  eq((await taskRoute('POST', `/tasks/${id}/client-result`, { callId: 'c5', text: 'from the app' })).status, 200, 'result')
  await waitFor(() => ended(id), 'end')
  ev.req.emit('close')
  eq(toolMsg(w.bodies[1]), 'from the app', 'routed result')
  assert(sseEvents(ev.res).some((e) => e.type === 'client_call' && e.callId === 'c5'), 'the client_call record did not reach the stream')
  const liveFrames = ev.res.chunks.join('').split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)))
  const request = liveFrames.find((e) => e.live && e.type === 'client_request')
  eq([request?.callId, request?.name], ['c5', 'fs_read_file'], 'the request went to this client as a live frame')
})

await test('🔒 two clients connected: the call goes to ONE of them, so a second tab never runs it too', async () => {
  fakeWorld([call('c6', 'fs_read_file', {}), say('once')])
  const conv = newConversation()
  const t = start(conv, 'x', { clientTools: [FS_READ] })
  const a = []
  const b = []
  const detachA = runner.attachClient(t.id, (e) => a.push(e))
  const detachB = runner.attachClient(t.id, (e) => b.push(e))
  await waitFor(() => a.length + b.length > 0, 'a request')
  eq([a.length + b.length, a.length === 0 || b.length === 0], [1, true], `requests: a=${a.length} b=${b.length}`)
  // The asked client leaving answers its call unavailable; the other stays.
  ;(b.length ? detachB : detachA)()
  await waitFor(() => ended(t.id), 'end')
  ;(b.length ? detachA : detachB)()
})

console.log('\n-- placement in a task (client-tool placement Phase 3) --')

const ys = (name) => ({ name, description: name, inputSchema: { type: 'object', properties: { path: { type: 'string' } } } })
const YS_TOOLS = [ys('ys_read_file'), ys('ys_list_directory'), ys('ys_run_command')]
const offeredIn = (body) => body.tools.map((x) => x.function.name)
const withCallToolToo = { toolCatalogFor: async () => [...TOOLS, { name: 'call_tool', description: 'call_tool', inputSchema: { type: 'object', properties: {} } }] }

await test('🔒 Yellowscript\'s tools in a task: the Nest tool they replace is not offered, and a call to it by name is refused, not run', async () => {
  const w = fakeWorld([call('c1', 'read_file', { path: 'a.md' }), say('ok')], withCallToolToo)
  const t = start(newConversation(), 'x', { clientTools: YS_TOOLS })
  await waitFor(() => ended(t.id), 'end')
  const offered = offeredIn(w.bodies[0])
  assert(!offered.includes('read_file'), `read_file was offered beside ys_read_file: ${offered}`)
  assert(offered.includes('delete_file'), 'a Nest tool no present ys_ tool replaces was hidden (no ys_delete_file here)')
  assert(offered.includes('ys_read_file') && offered.includes('call_tool'), `too much removed: ${offered}`)
  assert(!w.calls.some((c) => c.name === 'read_file'), 'the hidden tool ran')
  assert(/ys_read_file/.test(toolMsg(w.bodies[1])) && /nest:/.test(toolMsg(w.bodies[1])), `refusal: ${toolMsg(w.bodies[1])}`)
  eq(store.getTask(t.id).clientApp, 'yellowscript', 'the app on the record')
  eq(w.bodies[0].redstart_client, 'yellowscript', 'the gateway is told the same app')
})

await test('🔒 call_tool and search_tools in a Yellowscript task carry the placement, so the provider can refuse a hidden target', async () => {
  const w = fakeWorld([call('c1', 'call_tool', { name: 'read_file', arguments: { path: 'a.md' } }), say('ok')], withCallToolToo)
  const t = start(newConversation(), 'x', { clientTools: YS_TOOLS })
  await waitFor(() => ended(t.id), 'end')
  const sent = w.calls.find((c) => c.name === 'call_tool')
  // The provider's refusal from that session is test-tool-placement's (Phase 2).
  assert(sent?.opts?.session?.placement?.hidden?.has('read_file'), 'call_tool ran with no placement to refuse by')
  eq(sent.opts.session.placement.insteadOf.read_file, ['ys_read_file'], 'the replacement the refusal names')
})

await test('Twig adds and an unknown client claims nothing: no Nest tool is hidden; a forged or unknown id only ever narrows', async () => {
  const twig = fakeWorld([say('ok')])
  const t1 = start(newConversation(), 'x', { clientTools: [FS_READ] })
  await waitFor(() => ended(t1.id), 'end')
  assert(offeredIn(twig.bodies[0]).includes('read_file') && offeredIn(twig.bodies[0]).includes('fs_read_file'), 'Twig lost a tool')
  eq(store.getTask(t1.id).clientApp, 'twig', 'Twig detected by its tools')

  const other = fakeWorld([say('ok')])
  const t2 = start(newConversation(), 'x', { clientTools: [ys('editor_read')], clientApp: 'not-an-app' })
  await waitFor(() => ended(t2.id), 'end')
  assert(offeredIn(other.bodies[0]).includes('read_file'), 'an unknown client hid a Nest tool')
  eq(store.getTask(t2.id).clientApp, null, 'an id outside the registry is ignored')
  assert(!('redstart_client' in other.bodies[0]), 'an unknown app was named to the gateway')

  // Claiming to be Yellowscript with none of its tools: no place, nothing hidden (D6).
  const forged = fakeWorld([say('ok')])
  const t3 = start(newConversation(), 'x', { clientApp: 'yellowscript' })
  await waitFor(() => ended(t3.id), 'end')
  eq(offeredIn(forged.bodies[0]).sort(), TOOLS.map((x) => x.name).sort(), 'a bare claim changed the list')
})

await test('🔒 D7: a client gone longer than a call waits takes its tools with it, and the Nest tool they hid comes back', async () => {
  let release
  const attached = new Promise((r) => { release = r })
  const w = fakeWorld([call('c1', 'ys_read_file', { path: 'a.md' }), say('ok')], {
    // The first turn waits for the test's client, so it is surely there.
    toolCatalogFor: async () => { await attached; return TOOLS },
    clientGraceMs: 0,
  })
  const t = start(newConversation(), 'x', { clientTools: YS_TOOLS })
  const requests = []
  const detach = runner.attachClient(t.id, (e) => requests.push(e))
  release()
  await waitFor(() => requests.some((e) => e.type === 'client_request'), 'the client call')
  detach()
  await waitFor(() => ended(t.id), 'end')
  const [first, second] = [offeredIn(w.bodies[0]), offeredIn(w.bodies[1])]
  assert(first.includes('ys_read_file') && !first.includes('read_file'), `turn 1: ${first}`)
  assert(second.includes('read_file') && !second.some((n) => n.startsWith('ys_')), `turn 2, client gone: ${second}`)
})

await test('POST /tasks carries redstart_client to the record', async () => {
  fakeWorld([say('ok')])
  const r = await taskRoute('POST', '/tasks', { conversationId: newConversation(), content: 'go', clientTools: [FS_READ], redstart_client: 'twig' })
  eq([r.status, store.getTask(r.json.id).clientApp], [201, 'twig'], 'route')
  await waitFor(() => ended(r.json.id), 'end')
})

await test('which paths are ours', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e'
  eq(['/tasks', `/tasks/${id}`, `/tasks/${id}/events`, `/tasks/${id}/answer`, `/tasks/${id}/nope`, '/tasks/abc', '/tasksx'].map(isTaskRoute),
    [true, true, true, true, false, false, false], 'isTaskRoute')
})

await test('POST /tasks starts one (201, no storage scope in the body); bad input is 400, an unknown chat 404', async () => {
  fakeWorld([say('route answer')])
  const conv = newConversation()
  const r = await taskRoute('POST', '/tasks', { conversationId: conv, content: 'via route' })
  eq(r.status, 201, 'status')
  assert(r.json.id && !('storeAccountId' in r.json) && !('accountKey' in r.json), 'public shape')
  await waitFor(() => ended(r.json.id), 'end')
  eq((await taskRoute('POST', '/tasks', { conversationId: conv })).status, 400, 'no content')
  eq((await taskRoute('POST', '/tasks', { content: 'x' })).status, 400, 'no conversation')
  eq((await taskRoute('POST', '/tasks', { conversationId: 'nope', content: 'x' })).status, 404, 'unknown')
  // The route carries origin through to the record the client reads.
  const sent = await taskRoute('POST', '/tasks', { conversationId: conv, content: 'a send', origin: 'chat' })
  eq([sent.status, sent.json?.origin], [201, 'chat'], 'origin via the route')
  await waitFor(() => ended(sent.json.id), 'end of the send')
})

await test('another scope sees none of it: GET, events and every action are 404', async () => {
  fakeWorld([say('x')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => ended(t.id), 'end')
  const other = { scope: 'device-2' }
  eq((await taskRoute('GET', `/tasks/${t.id}`, null, other)).status, 404, 'get')
  eq((await taskRoute('GET', `/tasks/${t.id}/events`, null, other)).status, 404, 'events')
  for (const a of ['steer', 'answer', 'cancel']) eq((await taskRoute('POST', `/tasks/${t.id}/${a}`, {}, other)).status, 404, a)
  assert(!(await taskRoute('GET', '/tasks', null, other)).json.tasks.some((x) => x.id === t.id), 'listed')
  assert((await taskRoute('GET', `/tasks?conversationId=${conv}`)).json.tasks.every((x) => x.conversationId === conv), 'filter')
})

await test('events: replay after Last-Event-ID, then live, and the stream ends with the task', async () => {
  ledger._reset()
  fakeWorld([call('c1', 'delete_file', {}), say('finished')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_approval', 'parked')
  const r = await taskRoute('GET', `/tasks/${t.id}/events`, null, { headers: { 'last-event-id': '2' } })
  eq(r.status, 200, 'status')
  const replayed = sseEvents(r.res)
  assert(replayed.length > 0 && replayed.every((e) => e.seq > 2), `replay starts after 2: ${replayed.map((e) => e.seq)}`)
  assert(!r.res.writableEnded, 'still open while the task waits')
  ledger.decide(store.getTask(t.id).waiting.approval.id, ANON_KEY, 'once')
  await waitFor(() => r.res.writableEnded, 'stream ended')
  const all = sseEvents(r.res)
  eq(all.at(-1).status, 'done', 'last event')
  const seqs = all.map((e) => e.seq)
  eq(seqs, [...new Set(seqs)].sort((a, b) => a - b), 'in order, no duplicates')
})

await test('events for an ended task: the replay, then closed; ?after= works like the header', async () => {
  fakeWorld([say('x')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => ended(t.id), 'end')
  const r = await taskRoute('GET', `/tasks/${t.id}/events?after=1`)
  assert(r.res.writableEnded, 'closed')
  assert(sseEvents(r.res).every((e) => e.seq > 1), 'after 1')
})

await test('answer, steer and cancel through the routes', async () => {
  fakeWorld([call('q1', 'ask_user', { question: 'Go?' }), say('went')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_user', 'asked')
  eq((await taskRoute('POST', `/tasks/${t.id}/answer`, {})).status, 400, 'empty answer')
  eq((await taskRoute('POST', `/tasks/${t.id}/answer`, { text: 'yes' })).status, 200, 'answered')
  await waitFor(() => ended(t.id), 'end')
  eq((await taskRoute('POST', `/tasks/${t.id}/steer`, { content: 'more' })).status, 409, 'steer an ended task')
  eq((await taskRoute('POST', `/tasks/${t.id}/cancel`)).json.ok, true, 'cancel an ended task is a no-op')

  ledger._reset()
  fakeWorld([call('c1', 'delete_file', {})])
  const conv2 = newConversation()
  const t2 = start(conv2)
  await waitFor(() => statusOf(t2.id) === 'waiting_approval', 'parked')
  eq((await taskRoute('POST', `/tasks/${t2.id}/cancel`)).status, 200, 'cancel')
  await waitFor(() => ended(t2.id), 'end')
  eq(statusOf(t2.id), 'cancelled', 'cancelled')
})

await test('control plane: tasks:list carries the record, never the question or an approval summary; tasks:cancel stops one', async () => {
  const { tasksHandlers } = await import('../daemon/ipc/tasks.mjs')
  const h = tasksHandlers()
  fakeWorld([call('q1', 'ask_user', { question: 'A private question about Priya?' })])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_user', 'asked')
  const row = h['tasks:list']().tasks.find((x) => x.id === t.id)
  eq([row.status, row.waitingFor], ['waiting_user', 'question'], 'row')
  assert(!JSON.stringify(row).includes('Priya') && !('waiting' in row) && !('conversationId' in row), 'no content')
  eq(h['tasks:cancel'](t.id).ok, true, 'cancel')
  await waitFor(() => ended(t.id), 'end')
  eq(statusOf(t.id), 'cancelled', 'cancelled')
  eq(h['tasks:cancel']('').ok, false, 'no id')
})

console.log('\n-- the bench\'s --runtime: the daemon hosts the loop (3.10) --')

// The bench's runtime client (scripts/agent-bench/lib/runtime.mjs) against the
// REAL task routes, runner and approval routes over HTTP; only the model and
// the tools are scripted (fakeWorld). This is the path `run.mjs --runtime`
// takes against a real Nest, minus llama-server.
const http = await import('node:http')
const { handleApprovalRoute, isApprovalRoute } = await import('../daemon/gateway/approval-routes.mjs')
const { runViaRuntime } = await import('./agent-bench/lib/runtime.mjs')
const { makeRequester, taskRoutesClient, parseSseFrames } = await import('./agent-bench/lib/nest-client.mjs')
const { computeMetrics } = await import('./agent-bench/lib/metrics.mjs')

async function benchServer() {
  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://x').pathname
    if (isTaskRoute(p) && await handleTaskRoute(req, res, p, { account: null, storeAccountId: SCOPE, surface: null, timeZone: null })) return
    if (isApprovalRoute(p) && await handleApprovalRoute(req, res, p, null)) return
    const m = /^\/conversations\/([^/]+)$/.exec(p)
    if (m && req.method === 'GET') {
      const c = convs.getConversation(SCOPE, decodeURIComponent(m[1]))
      res.writeHead(c ? 200 : 404, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify(c ?? {}))
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const gateway = `http://127.0.0.1:${server.address().port}`
  const req = makeRequester({ gateway, auth: {}, doFetch: fetch, requestTimeoutMs: 10_000 })
  return {
    nest: taskRoutesClient({ gateway, auth: {}, doFetch: fetch, req }),
    close: () => { server.closeAllConnections?.(); server.close() },
  }
}

const BENCH_TOOLS = new Map(TOOLS.map((t) => [t.name, t]))
const benchTask = (over = {}) => ({
  id: 'rt', prompt: 'Do the thing.', fixtures: [], limits: { maxTurns: 8, maxSeconds: 20 }, approve: 'all', answers: {}, ...over,
})
async function runtimeRun(task, opts = {}) {
  const { nest, close } = await benchServer()
  const events = []
  try {
    const conversationId = newConversation()
    const r = await runViaRuntime({ nest, task, opts, log: (e) => events.push({ t: Date.now(), ...e }), conversationId, toolsByName: BENCH_TOOLS })
    return { ...r, events, conversationId }
  } finally {
    close()
  }
}
const named = (events, type) => events.filter((e) => e.type === type)

await test('parseSseFrames: whole frames out, the torn tail kept, heartbeats skipped', () => {
  const { events, rest } = parseSseFrames('id: 1\ndata: {"seq":1,"type":"turn"}\n\n: keep-alive\n\nid: 2\ndata: {"seq":2,')
  eq([events.map((e) => e.seq), rest], [[1], 'id: 2\ndata: {"seq":2,'], 'frames')
})

await test('a question is answered from the task file, an approval decided by its policy; the log matches the hosted bench\'s', async () => {
  ledger._reset()
  fakeWorld([
    call('q1', 'ask_user', { question: 'What name should I sign with?' }),
    call('d1', 'delete_file', { path: 'old.txt' }),
    say('Signed as Priya, and the file is gone.'),
  ])
  const r = await runtimeRun(benchTask({ answers: { name: 'Priya' } }), { thinking: false })
  eq([r.error, r.finalText], [null, 'Signed as Priya, and the file is gone.'], 'ended with the answer')
  eq(named(r.events, 'tool_call').map((e) => e.name), ['ask_user', 'delete_file'], 'calls, in order')
  const ask = named(r.events, 'tool_result').find((e) => e.name === 'ask_user')
  assert(/Priya/.test(ask.text) && ask.dismissed === false, `the answer reached the model: ${ask.text}`)
  eq(named(r.events, 'approval').map((e) => [e.name, e.decided]), [['delete_file', true]], 'approved once')
  eq(named(r.events, 'tool_result').find((e) => e.name === 'delete_file').text, 'delete_file ran', 'it ran')
  eq(named(r.events, 'turn').length, 3, 'turns from the stream')
  eq(named(r.events, 'assistant').length, 3, 'one assistant event per stored turn')
  const m = computeMetrics(r.events, { pass: true })
  assert(m.turns === 3 && m.toolCalls === 2, `metrics read the rebuilt log: ${JSON.stringify(m)}`)
})

// agent-memory plan 0.2: the compactions a run went through, each with the
// calls made before it, so the metrics can tell a call repeated because its
// result was folded away from one repeated anyway.
await test('a compaction mid-run is logged with the calls before it; a call repeated after it counts as forgotten', async () => {
  ledger._reset()
  const w = fakeWorld([
    call('r1', 'read_file', { name: 'a' }),
    call('r2', 'read_file', { name: 'a' }),
    say('done'),
  ], {
    effectiveConfigFor: async () => ({ ctxSize: 4096 }),
    tokenize: async (_port, content) => content.length,
    callToolAs: async (_account, name) => ({ content: [{ type: 'text', text: `${name} ran ${'y'.repeat(1500)}` }] }),
    fetchCompletion: async (_port, body) => {
      if (body.stream === false) return new Response(JSON.stringify({ choices: [{ message: { content: 'Earlier turns summarized.' } }] }))
      w.bodies.push(body)
      const step = [call('r1', 'read_file', { name: 'a' }), call('r2', 'read_file', { name: 'a' }), say('done')][w.turn++]
      return sse(step ?? say('(script ran out)'))
    },
  })
  const { nest, close } = await benchServer()
  const events = []
  try {
    const conversationId = newConversation()
    // A long history, so the task has turns to fold.
    let parent = convs.appendMessage(SCOPE, conversationId, { id: `${conversationId}-root`, parent: null, type: 'root', role: 'system', content: '' }).id
    for (let i = 0; i < 8; i++) {
      parent = convs.appendMessage(SCOPE, conversationId, { id: `${conversationId}-h${i}`, parent, type: 'text', role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ${'x'.repeat(400)}` }).id
    }
    await runViaRuntime({ nest, task: benchTask(), opts: { maxTokens: 512 }, log: (e) => events.push({ t: Date.now(), ...e }), conversationId, toolsByName: BENCH_TOOLS })
  } finally {
    close()
  }
  const compacted = named(events, 'compacted')
  assert(compacted.length >= 1 && compacted.every((e) => Array.isArray(e.callsBefore)), `compactions: ${JSON.stringify(compacted)}`)
  const m = computeMetrics(events, { pass: true })
  eq(m.repeatCalls, 1, 'the second read repeats the first')
  const afterFirstRead = compacted.some((e) => e.callsBefore.includes('r1') && !e.callsBefore.includes('r2'))
  // The 1,500-character first result pushes the history over budget, so a compaction falls between the reads.
  assert(afterFirstRead, `no compaction between the reads: ${JSON.stringify(compacted.map((e) => e.callsBefore))}`)
  eq(m.repeatsAfterCompaction, 1, 'the second read counts as forgotten')
  return `${compacted.length} compaction(s)`
})

await test('a policy that refuses: the approval is denied, the call is logged as a refused error, nothing ran', async () => {
  ledger._reset()
  const w = fakeWorld([call('d2', 'delete_file', { path: 'x' }), say('I could not delete it.')])
  const r = await runtimeRun(benchTask({ approve: ['ask_user'] }))
  eq(named(r.events, 'approval').map((e) => [e.decided, e.denied]), [[false, true]], 'denied')
  const res = named(r.events, 'tool_result')[0]
  eq([res.text, res.isError, res.denied], [DENIED_RESULT, true, true], 'the refusal')
  eq(w.calls.length, 0, 'the tool never ran')
})

await test('an unmatched question is a dismissal; the turn limit is answered no and logged', async () => {
  fakeWorld([
    call('q2', 'ask_user', { question: 'Which colour?' }),
    call('a1', 'read_file', { name: 'a' }),
    call('a2', 'read_file', { name: 'b' }),
  ])
  const r = await runtimeRun(benchTask({ limits: { maxTurns: 3, maxSeconds: 20 } }))
  eq(named(r.events, 'tool_result').find((e) => e.name === 'ask_user').dismissed, true, 'dismissed')
  eq(named(r.events, 'limit').map((e) => e.which), ['turns'], 'the limit')
  eq(r.finalText, '', 'no final answer')
})

await test('--text-asks answer: a reply ending in a question gets the task file\'s answer as a second task', async () => {
  fakeWorld([say('Which colour do you want?'), say('Blue it is.')])
  const r = await runtimeRun(benchTask({ answers: { colour: 'blue' } }), { textAsks: 'answer' })
  eq(named(r.events, 'runtime_task').length, 2, 'two tasks')
  eq(named(r.events, 'text_ask').map((e) => [e.answered, e.reply]), [[true, 'blue']], 'answered')
  eq(r.finalText, 'Blue it is.', 'the second reply is the answer')
})

await test('a plan nudge is a stream event, so the metric counts it', async () => {
  fakeWorld([
    call('p1', 'update_plan', { steps: [{ text: 'one', status: 'in_progress' }, { text: 'two', status: 'pending' }] }),
    say('Done.'),
    call('p2', 'update_plan', { steps: [{ text: 'one', status: 'done' }, { text: 'two', status: 'done' }] }),
    say('Both done.'),
  ])
  const r = await runtimeRun(benchTask())
  eq(named(r.events, 'plan_nudge').length, 1, 'nudged once')
  eq(named(r.events, 'plan_final').map((e) => [e.steps, e.open]), [[2, 0]], 'the stored plan, closed')
  eq(r.finalText, 'Both done.', 'final')
})

console.log('\n-- restart recovery, across a real process kill (3.7) --')

const { spawn } = await import('node:child_process')
const { fileURLToPath } = await import('node:url')
const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'task-restart-child.mjs')

/** Run the child; resolve with the first line tagged with one of `tags`. */
function child(args, dataDir, tags, { kill = false, noModel = false } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, REDSTART_TEST_USERDATA_DIR: dataDir, ...(noModel ? { TASK_CHILD_NO_MODEL: '1' } : {}) }
    const p = spawn(process.execPath, [CHILD, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`child ${args.join(' ')} timed out\n${out}\n${err}`)) }, 20000)
    p.stderr.on('data', (d) => { err += d })
    p.stdout.on('data', (d) => {
      out += d
      for (const line of out.split('\n')) {
        const tag = tags.find((t) => line.startsWith(`${t} `))
        if (!tag) continue
        clearTimeout(timer)
        const rest = line.slice(tag.length + 1)
        if (kill) {
          // No exit handlers, no flush: as a power cut or Task Manager would.
          p.kill('SIGKILL')
          p.on('exit', () => resolve({ tag, rest }))
        } else {
          resolve({ tag, rest: rest.startsWith('{') ? JSON.parse(rest) : rest })
        }
        return
      }
    })
    p.on('exit', (code) => { if (code && code !== 0) { clearTimeout(timer); reject(new Error(`child exited ${code}\n${err}`)) } })
  })
}

await test('killed with a tool running: that call is closed as interrupted, the next one runs once, the task finishes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-restart-'))
  try {
    await child(['start', 'in-flight'], dir, ['READY'], { kill: true })
    const { tag, rest } = await child(['resume', 'in-flight'], dir, ['RESULT', 'WAITING'])
    eq([tag, rest.resumed, rest.status], ['RESULT', 1, 'done'], 'resumed and done')
    const tools = rest.branch.filter((m) => m.role === 'tool')
    eq(tools.map((m) => [m.toolCallId, m.content]), [['c1', runner.INTERRUPTED_BY_RESTART], ['c2', 'read_file two ran']], 'results')
    eq(rest.calls, [{ name: 'read_file', path: 'two' }], 'the interrupted call was NOT run again')
    eq(rest.branch.at(-1).content, 'Finished after the restart.', 'went on')
    eq(rest.activeTaskId, null, 'the chat is freed')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('killed while a question was open: after the restart it is asked again, with no model loaded yet', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-restart-'))
  try {
    await child(['start', 'question'], dir, ['READY'], { kill: true })
    // The daemon comes back with no model: the question needs none.
    const waiting = await child(['resume', 'question'], dir, ['RESULT', 'WAITING'], { noModel: true })
    eq([waiting.tag, waiting.rest.status, waiting.rest.waiting?.questions?.[0]?.question], ['WAITING', 'waiting_user', 'Which colour?'], 'waiting again')
    // A second restart, answering this time.
    const done = await child(['resume', 'question', 'Blue'], dir, ['RESULT'])
    eq(done.rest.status, 'done', 'done')
    assert(/Blue/.test(done.rest.branch.find((m) => m.role === 'tool').content), 'the answer is the result')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('an orderly stop (suspendAllTasks) leaves the task unended, and a resume finishes it', async () => {
  ledger._reset()
  fakeWorld([call('c1', 'delete_file', {}), say('after resume')])
  const conv = newConversation()
  const t = start(conv)
  await waitFor(() => statusOf(t.id) === 'waiting_approval', 'parked')
  const before = store.getTask(t.id).waiting.approval.id
  await runner.suspendAllTasks()
  eq(statusOf(t.id), 'waiting_approval', 'not ended')
  eq(convs.getConversation(SCOPE, conv).activeTaskId, t.id, 'still claimed')
  ledger._reset() // a restart drops the ledger
  assert(runner.resumeTasks() >= 1, 'resumed')
  // The record shows the old approval until the resumed run asks again.
  await waitFor(() => { const id = store.getTask(t.id).waiting?.approval?.id; return id && id !== before }, 'asked again')
  ledger.decide(store.getTask(t.id).waiting.approval.id, ANON_KEY, 'once')
  await waitFor(() => ended(t.id), 'end')
  eq([statusOf(t.id), branchOf(conv).at(-1).content], ['done', 'after resume'], 'finished')
})

await test('resume cancels a task whose conversation is gone', async () => {
  const t = store.createTask({ accountKey: ANON_KEY, storeAccountId: SCOPE, conversationId: 'gone-conv' })
  store.updateTask(t.id, { status: 'running' })
  runner.resumeTasks()
  eq(statusOf(t.id), 'cancelled', 'cancelled')
})

/** fakeWorld's seams with the gateway's own prepareCompletion left in place. */
function seamsWithoutPrepare(w) {
  return {
    effectiveConfigFor: async () => ({}),
    toolCatalogFor: async () => TOOLS,
    callToolAs: async () => ({ content: [{ type: 'text', text: 'ran' }] }),
    upstreamPort: () => 9999,
    completionsInFlight: () => 0,
    fetchCompletion: async (_port, body) => { w.bodies.push(body); return sse(say('ok')) },
    modelPollMs: 20,
  }
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
process.exit(failed.length ? 1 : 0)
