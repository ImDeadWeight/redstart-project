// =============================================================================
// The agent benchmark harness, against a fake Nest with a scripted model
// =============================================================================
// Agent-runtime plan Phase 0.2. The real benchmark needs a GPU and a loaded
// model and is run by hand. This suite tests everything around the model, so
// a number in docs/notes/agent-bench-results.md can be trusted to mean what
// it says:
//
//   - the harness drives a Nest only through client routes: a conversation
//     per run, fixtures uploaded into ITS workspace, tools/call carrying ITS
//     id in _meta, the API key on every request, the conversation deleted after
//   - the model receives the tool list and every tool result, and the final
//     answer reaches the check
//   - approval policy: a write under `approve: "reads"` is denied and counted
//   - metrics: invalid arguments, retries, turns, tokens, both limits
//   - the fallback parser recovers a narrated call, as chat-ui's would
//   - a check that throws, or a missing check, fails the run instead of the
//     whole bench
//   - task-file validation fails loudly before any run
//   - the output files (runs.jsonl, summary.json, summary.md)
//
// The fake Nest is in-process: a gateway on a free port, MCP on port + 2 as
// in the real daemon. Its "model" picks a script from a [script:<name>]
// marker in the prompt.
//
// Run:  node scripts/test-agent-bench.mjs
// =============================================================================

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { main, parseArgs, labelWarning, fallbackWarning, accountWarning, askWarning, staleDaemonWhy, taskSet, armsComparison } from './agent-bench/run.mjs'
import { approves, maxReplyTokens, endsInQuestion, TEXT_ASK_NO_ANSWER, toolsSentReport, retrievalConfigMismatch } from './agent-bench/lib/bench.mjs'
import { answerFromTask } from './agent-bench/lib/ask.mjs'
import { ASK_USER_DEFINITION, DISMISSED_RESULT } from '../../shared/agent-core/ask-user.mjs'
import { UPDATE_PLAN_DEFINITION } from '../../shared/agent-core/update-plan.mjs'
import { argumentProblem, computeMetrics, summarize } from './agent-bench/lib/metrics.mjs'
import { findTaskFiles, loadTask } from './agent-bench/lib/task-file.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
// The stale-daemon check reads nestd.pid from Nest's config folder; point it
// at an empty one so the real daemon's age never fails these runs.
const PID_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-pid-'))
process.env.REDSTART_TEST_USERDATA_DIR = PID_DIR
const FIXTURES = path.join(here, 'fixtures', 'agent-bench')
const API_KEY = 'rsk_bench_test_key'
const FAKE_TEMPLATE = '{% for m in messages %}<|im_start|>{{ m.role }}{% endfor %}'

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

// ---------------------------------------------------------------------------
// The fake Nest
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read a file from the conversation workspace.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    _meta: { 'redstart/class': 'read' },
  },
  {
    name: 'make_doc',
    description: 'Create a document in the documents root (like create_document).',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' } }, required: ['title', 'content'] },
    _meta: { 'redstart/class': 'write' },
  },
  {
    name: 'write_file',
    description: 'Write a file into the conversation workspace.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    _meta: { 'redstart/class': 'write' },
  },
  {
    // Cites a document the account already had, with the [file: ...] line
    // search_documents puts under each passage.
    name: 'search_docs',
    description: 'Search the documents folder (like search_documents).',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    _meta: { 'redstart/class': 'read' },
  },
  {
    // Writes to the account's File System folder ('files' space), which no
    // conversation owns: what the real File System tools do.
    name: 'fs_write',
    description: 'Write a file into the File System folder.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    _meta: { 'redstart/class': 'write' },
  },
]

const ASK_USER_TOOL_DEF = { ...ASK_USER_DEFINITION, _meta: { 'redstart/class': 'read' } }
const UPDATE_PLAN_TOOL_DEF = { ...UPDATE_PLAN_DEFINITION, _meta: { 'redstart/class': 'read' } }

const chunk = (delta, extra = {}) => ({ choices: [{ index: 0, delta }], ...extra })
const toolCallChunk = (id, name, args) => chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] })
const lastToolResult = (messages) => [...messages].reverse().find((m) => m.role === 'tool')?.content ?? ''

/** turn index (0-based), messages → SSE chunk list, or 'hang'. */
const SCRIPTS = {
  // One new file and one change to a file that was already there.
  fswrite: (turn) => (turn === 0
    ? [toolCallChunk('f1', 'fs_write', JSON.stringify({ path: 'notes/made-here.txt', content: 'new' }))]
    : turn === 1
      ? [toolCallChunk('f2', 'fs_write', JSON.stringify({ path: 'existing.txt', content: 'v2' }))]
      : [chunk({ content: 'Saved, 7.' })]),
  write: (turn) => (turn === 0
    ? [toolCallChunk('c1', 'write_file', JSON.stringify({ path: 'out/answer.txt', content: '42' }))]
    : [chunk({ content: 'Done.' })]),
  read: (turn, messages) => (turn === 0
    ? [chunk({ content: 'Let me look. ' }), toolCallChunk('c1', 'read_file', '{"path": "data.txt"}')]
    : [chunk({ content: `The secret is ${/secret: (\d+)/.exec(lastToolResult(messages))?.[1] ?? 'unknown'}.` })]),
  badargs: (turn, messages) => {
    if (turn === 0) return [toolCallChunk('c1', 'read_file', '{"path": "data.txt"')] // truncated JSON
    if (turn === 1) return [toolCallChunk('c2', 'read_file', '{"file": "data.txt"}')] // wrong key: schema-invalid
    if (turn === 2) return [toolCallChunk('c3', 'read_file', '{"path": "data.txt"}')]
    return [chunk({ content: `It says ${/secret: (\d+)/.exec(lastToolResult(messages))?.[1]}.` })]
  },
  narrated: (turn, messages) => (turn === 0
    ? [chunk({ content: 'Calling read_file({"path": "data.txt"}) now.' })]
    : [chunk({ content: `Found ${/secret: (\d+)/.exec(lastToolResult(messages))?.[1]}.` })]),
  makedoc: (turn) => (turn === 0
    ? [toolCallChunk('c1', 'make_doc', JSON.stringify({ title: 'brief', content: '# Brief\n\nShort.' }))]
    : [chunk({ content: 'Saved the brief.' })]),
  search: (turn) => (turn === 0
    ? [toolCallChunk('s1', 'search_docs', JSON.stringify({ query: 'seven' }))]
    : [chunk({ content: 'It says 7.' })]),
  // Twelve calls in one reply: two more than the core runs. Each reads its
  // own file: identical ones past the third are run state's to refuse
  // (agent-memory Phase 1), which is not what this pins.
  flood: (turn) => (turn === 0
    ? [chunk({ tool_calls: Array.from({ length: 12 }, (_, i) => ({ index: i, id: `m${i}`, type: 'function', function: { name: 'read_file', arguments: `{"path": "data${i}.txt"}` } })) })]
    : [chunk({ content: 'It says 7.' })]),
  // Phase 1: a question the task answers (a choice), one it does not (a
  // dismissal), and a malformed one (answered by the core, nobody asked).
  ask: (turn, messages) => (turn === 0
    ? [chunk({ tool_calls: [
      { index: 0, id: 'q1', type: 'function', function: { name: 'ask_user', arguments: JSON.stringify({ question: 'Which draft should I fix?', options: ['draft_a.md', 'draft_b.md'] }) } },
      { index: 1, id: 'q2', type: 'function', function: { name: 'ask_user', arguments: JSON.stringify({ question: 'Anything else?' }) } },
      { index: 2, id: 'q3', type: 'function', function: { name: 'ask_user', arguments: '{"question": ""}' } },
    ] })]
    : [chunk({ content: messages.filter((m) => m.role === 'tool').map((m) => m.content).join(' | ') })]),
  // Phase 1.2: plan two steps, answer with one still open (the core nudges
  // once), close the plan, answer.
  plan: (turn) => {
    const steps = (a, b) => JSON.stringify({ steps: [{ text: 'read the notes', status: a }, { text: 'write the summary', status: b, ...(b === 'skipped' ? { note: 'no notes' } : {}) }] })
    if (turn === 0) return [toolCallChunk('p1', 'update_plan', steps('in_progress', 'pending'))]
    if (turn === 1) return [chunk({ content: 'Read them.' })]
    if (turn === 2) return [toolCallChunk('p2', 'update_plan', steps('done', 'skipped'))]
    return [chunk({ content: 'All done.' })]
  },
  // Asks in its reply text, not through ask_user; then says what it was told.
  textask: (turn, messages) => (turn === 0
    ? [chunk({ content: 'Happy to. What name should I sign it with?' })]
    : [chunk({ content: `Signed it: ${[...messages].reverse().find((m) => m.role === 'user')?.content}` })]),
  // Benchmarks H4: answers the first message, then needs read_file for the follow-up.
  drift: (turn, messages) => (turn === 0
    ? [chunk({ content: 'Noted.' })]
    : turn === 1
      ? [toolCallChunk('d1', 'read_file', '{"path": "data.txt"}')]
      : [chunk({ content: `It says ${/secret: (\d+)/.exec(lastToolResult(messages))?.[1] ?? 'unknown'}.` })]),
  chat: () => [chunk({ content: 'ok' })],
  forever: () => [toolCallChunk(`c${Math.random().toString(36).slice(2, 8)}`, 'read_file', '{"path": "data.txt"}')],
  hang: () => 'hang',
}

async function freePortPair() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    })
    const plus2Free = await new Promise((resolve) => {
      const s = net.createServer().once('error', () => resolve(false)).listen(port + 2, '127.0.0.1', () => s.close(() => resolve(true)))
    })
    if (plus2Free) return port
  }
  throw new Error('no free port pair')
}

async function readBody(req) {
  const parts = []
  for await (const c of req) parts.push(c)
  return Buffer.concat(parts)
}

function startFakeNest(gatewayPort) {
  const state = {
    // The documents space: 'chats/<id>/<path>' -> Buffer, plus one document
    // the account already had before any run.
    files: new Map([['owned.md', Buffer.from('the owner wrote seven: 7')]]),
    // The 'files' space (File System folder): path -> { content, modified }.
    // Two files the account already had before any run.
    fsFiles: new Map([
      ['keep.txt', { content: 'the owner file', modified: '2026-01-01T00:00:00.000Z' }],
      ['existing.txt', { content: 'v1', modified: '2026-01-01T00:00:00.000Z' }],
    ]),
    fsDeletes: [],
    whoami: { authRequired: true, user: { username: 'bench', role: 'user' } },
    conversations: new Set(),
    deleted: [],
    docDeletes: [],
    docLists: [],
    authSeen: new Set(),
    completionBodies: [],
    toolCalls: [],
    // The account's memories (GET/DELETE /memories). With saveMemoryOnWrite,
    // write_file also saves one, as a model calling memory_save would.
    memories: [],
    saveMemoryOnWrite: false,
    // The approval handshake (agent-runtime Phase 2). With approvalFor set,
    // tools/call on that tool is refused until a decided approval's id comes
    // with the call, as Nest does for a destructive tool.
    approvalFor: null,
    approvals: new Map(),
    approvalPosts: [],
    // x-redstart-retrieval-config on a request retrieval ran on (benchmarks H1).
    retrievalConfig: 'mode=catalog',
    // The tool-text arms (--arms): one MCP session per declared arm, its
    // ask_user text marked with the arm, as mcp-server.mjs swaps it. With
    // ignoreArms, the fake behaves as a daemon from before per-request arms.
    sessionArms: new Map(),
    ignoreArms: false,
  }
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(body === undefined ? '' : JSON.stringify(body))
  }
  const authed = (req) => {
    state.authSeen.add(req.headers.authorization ?? '(none)')
    return req.headers.authorization === `Bearer ${API_KEY}`
  }

  const gateway = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    if (!authed(req)) return json(res, 401, { error: { message: 'Unauthorized' } })

    if (req.method === 'POST' && url.pathname === '/conversations') {
      const body = JSON.parse((await readBody(req)).toString())
      state.conversations.add(body.id)
      return json(res, 201, { id: body.id, name: body.name })
    }
    if (req.method === 'GET' && url.pathname === '/conversations') {
      return json(res, 200, [...state.conversations].map((id) => ({ id, name: id })))
    }
    if (req.method === 'GET' && url.pathname === '/memories') return json(res, 200, { memories: state.memories })
    const decide = /^\/approvals\/([^/]+)$/.exec(url.pathname)
    if (req.method === 'POST' && decide && decide[1] !== 'grants') {
      const id = decodeURIComponent(decide[1])
      const body = JSON.parse((await readBody(req)).toString())
      state.approvalPosts.push({ id, decision: body.decision })
      if (!state.approvals.has(id)) return json(res, 404, {})
      state.approvals.set(id, body.decision)
      return json(res, 200, { ok: true })
    }
    const mem = /^\/memories\/([^/]+)$/.exec(url.pathname)
    if (req.method === 'DELETE' && mem) {
      const before = state.memories.length
      state.memories = state.memories.filter((m) => m.id !== decodeURIComponent(mem[1]))
      return json(res, state.memories.length < before ? 204 : 404)
    }
    const del = /^\/conversations\/([^/]+)$/.exec(url.pathname)
    if (req.method === 'DELETE' && del) {
      state.conversations.delete(decodeURIComponent(del[1]))
      state.deleted.push(decodeURIComponent(del[1]))
      for (const k of [...state.files.keys()]) if (k.startsWith(`chats/${decodeURIComponent(del[1])}/`)) state.files.delete(k)
      return json(res, 204)
    }
    if (req.method === 'POST' && url.pathname === '/files/mkdir') {
      await readBody(req)
      return json(res, 201, {})
    }
    if (req.method === 'POST' && url.pathname === '/files/upload' && url.searchParams.get('space') === 'documents' && !(url.searchParams.get('path') ?? '').startsWith('chats')) {
      // A files-space fixture (p2-delete-confirmed): the account's own folder,
      // outside chats/. File System works in Documents since 2026-12-03
      // (unified-files D1), so these are Documents paths; fsFiles keeps them
      // apart only so the tests can see what the File System side did.
      const dir = url.searchParams.get('path')
      const key = dir && dir !== '.' ? dir + '/' + url.searchParams.get('name') : url.searchParams.get('name')
      state.fsFiles.set(key, { content: (await readBody(req)).toString(), modified: new Date().toISOString() })
      return json(res, 201, {})
    }
    if (req.method === 'POST' && url.pathname === '/files/upload') {
      assert(url.searchParams.get('space') === 'documents', 'upload space')
      // A call Nest never answers (the 2026-11-11 hang in a task's setup).
      if (url.searchParams.get('name') === 'never-answers.txt') {
        state.hungUploads = (state.hungUploads ?? 0) + 1
        req.on('close', () => res.destroy())
        return
      }
      const key = `${url.searchParams.get('path')}/${url.searchParams.get('name')}`
      state.files.set(key, await readBody(req))
      return json(res, 201, {})
    }
    if (req.method === 'GET' && url.pathname === '/auth/me') return json(res, 200, state.whoami)
    if (req.method === 'POST' && url.pathname === '/files/delete') {
      const body = JSON.parse((await readBody(req)).toString())
      if (body.space === 'documents' && state.fsFiles.has(body.path)) {
        state.fsDeletes.push(body.path)
        state.fsFiles.delete(body.path)
        return json(res, 200, {})
      }
      state.docDeletes.push(body)
      state.files.delete(body.path)
      return json(res, 200, {})
    }
    if (req.method === 'GET' && url.pathname === '/files/list') {
      const dir = url.searchParams.get('path')
      const prefix = dir === '.' ? '' : `${dir}/`
      state.docLists.push(dir)
      const entries = new Map()
      for (const [k, v] of state.files) {
        if (!k.startsWith(prefix)) continue
        const rest = k.slice(prefix.length)
        const first = rest.split('/')[0]
        if (rest.includes('/')) entries.set(first, { name: first, path: `${prefix}${first}`, type: 'folder', size: null })
        else entries.set(first, { name: first, path: k, type: 'file', size: v.length, modified: '2026-01-01T00:00:00.000Z' })
      }
      for (const [k, v] of state.fsFiles) {
        if (!k.startsWith(prefix)) continue
        const rest = k.slice(prefix.length)
        const first = rest.split('/')[0]
        if (rest.includes('/')) entries.set(first, { name: first, path: `${prefix}${first}`, type: 'folder', size: null })
        else entries.set(first, { name: first, path: k, type: 'file', size: v.content.length, modified: v.modified })
      }
      return json(res, 200, { space: 'documents', path: dir, entries: [...entries.values()] })
    }
    if (req.method === 'GET' && url.pathname === '/files/download') {
      const buf = state.files.get(url.searchParams.get('path'))
      if (!buf) return json(res, 404, {})
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      return res.end(buf)
    }
    // llama-server's /props, passed through by the gateway. Fields as
    // chat-ui's api.d.ts types them.
    if (req.method === 'GET' && url.pathname === '/props') {
      return json(res, 200, { model_path: 'C:\\models\\fake-model.gguf', chat_template: FAKE_TEMPLATE })
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const body = JSON.parse((await readBody(req)).toString())
      state.completionBodies.push(body)
      // As llama-server does (common/chat.cpp, func_args_not_string): every
      // earlier tool call's arguments must parse, or the whole request fails.
      for (const m of body.messages) {
        for (const tc of m.tool_calls ?? []) {
          try { JSON.parse(tc.function.arguments) } catch (e) {
            return json(res, 500, { error: { code: 500, message: `Failed to parse tool call arguments as JSON: ${e.message}`, type: 'server_error' } })
          }
        }
      }
      const prompt = body.messages.find((m) => m.role === 'user')?.content ?? ''
      const scriptName = /\[script:(\w+)\]/.exec(prompt)?.[1]
      // The turn is how many assistant messages the request already carries:
      // stateless, so two tasks with the same prompt cannot share a counter.
      const turn = body.messages.filter((m) => m.role === 'assistant').length
      // A non-streaming request (measure-tool-cache.mjs) needs no script.
      const out = body.stream === false ? null : SCRIPTS[scriptName](turn, body.messages)
      // The gateway's retrieval report (tools-gateway.mjs retrievalReportHeaders):
      // every tool sent, nothing removed, on unless the request opted out.
      const report = body.redstart_retrieval_report === true ? {
        'x-redstart-tools-sent': (body.tools ?? []).map((t) => t.function.name).map(encodeURIComponent).join(','),
        'x-redstart-tools-filtered': '0',
        'x-redstart-retrieval': body.redstart_retrieval === false ? 'off' : 'on',
        // Benchmarks H1: the settings in effect, as tool-filter.mjs writes them.
        'x-redstart-retrieval-config': body.redstart_retrieval === false ? 'off' : state.retrievalConfig,
        ...(state.ignoreArms ? {} : { 'x-redstart-tool-text-arm': body.redstart_tool_text_arm ?? 'a' }),
      } : {}
      if (body.stream === false) {
        // measure-tool-cache.mjs: one JSON reply, with the timings.
        res.writeHead(200, { 'Content-Type': 'application/json', ...report })
        return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
          timings: { prompt_n: 100, predicted_n: 1, cache_n: turn === 0 ? 0 : turn * 110, prompt_ms: 50 } }))
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', ...report })
      if (out === 'hang') {
        res.write(`data: ${JSON.stringify(chunk({ reasoning_content: 'hmm' }))}\n\n`)
        req.on('close', () => res.end())
        return
      }
      for (const c of out) res.write(`data: ${JSON.stringify(c)}\n\n`)
      // llama-server's timings: each turn reuses the whole previous prompt
      // (cache_n), so no turn is a cache miss.
      const cache_n = turn === 0 ? 0 : turn * 110
      res.write(`data: ${JSON.stringify(chunk({}, { timings: { prompt_n: 100, predicted_n: 10, cache_n, prompt_ms: 50 } }))}\n\n`)
      res.write('data: [DONE]\n\n')
      return res.end()
    }
    json(res, 404, { error: { message: `fake nest: no route ${req.method} ${url.pathname}` } })
  })

  const mcp = http.createServer(async (req, res) => {
    if (!authed(req)) return json(res, 401, {})
    const msg = JSON.parse((await readBody(req)).toString())
    const reply = (result) => json(res, 200, { jsonrpc: '2.0', id: msg.id, result })
    // As daemon/interaction-tools.mjs: ask_user only for a client that said
    // it answers it. One flag for the fake, since the bench opens one session.
    if (msg.method === 'initialize') {
      state.declaredHostTools = msg.params?.capabilities?.experimental?.['redstart/hostTools']?.names ?? []
      const arm = msg.params?.capabilities?.experimental?.['redstart/toolTextArm']?.arm
      if (arm) {
        state.sessionArms.set(`s-${arm}`, arm)
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': `s-${arm}` })
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }))
      }
      return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} } })
    }
    if (msg.method === 'tools/list') {
      const hostTools = [ASK_USER_TOOL_DEF, UPDATE_PLAN_TOOL_DEF].filter((t) => state.declaredHostTools?.includes(t.name))
      const arm = state.ignoreArms ? null : state.sessionArms.get(req.headers['mcp-session-id'])
      const armed = arm ? hostTools.map((t) => (t.name === 'ask_user' ? { ...t, description: `${t.description} (arm ${arm})` } : t)) : hostTools
      return reply({ tools: [...TOOLS, ...armed] })
    }
    if (msg.method === 'tools/call') {
      const { name, arguments: args, _meta } = msg.params
      const conv = _meta?.['redstart/conversationId']
      state.toolCalls.push({ name, args, conv })
      if (!state.conversations.has(conv)) return reply({ isError: true, content: [{ type: 'text', text: 'unknown conversation' }] })
      if (name === state.approvalFor) {
        const aid = _meta?.['redstart/approvalId']
        if (!aid || state.approvals.get(aid) !== 'once') {
          const id = 'ap-' + (state.approvals.size + 1)
          state.approvals.set(id, null)
          return reply({ isError: true, content: [{ type: 'text', text: "This call needs the user's approval." }],
            _meta: { 'redstart/approval': { id, tool: name, summary: name, argsDigest: 'd', expiresAt: Date.now() + 60000 } } })
        }
        state.approvals.delete(aid)
      }
      if (name === 'read_file') {
        if (typeof args.path !== 'string') return reply({ isError: true, content: [{ type: 'text', text: 'path is required' }] })
        const buf = state.files.get(`chats/${conv}/${args.path}`)
        return buf
          ? reply({ content: [{ type: 'text', text: buf.toString() }] })
          : reply({ isError: true, content: [{ type: 'text', text: `No such file: ${args.path}` }] })
      }
      if (name === 'make_doc') {
        const rel = `notes/${args.title}.md`
        state.files.set(rel, Buffer.from(args.content))
        return reply({ content: [
          { type: 'text', text: `[FILE: ${rel}]
Created "${rel}" in the documents folder.` },
          { type: 'resource_link', uri: `/files/download?path=${encodeURIComponent(rel)}`, name: rel, mimeType: 'text/markdown', size: args.content.length },
        ] })
      }
      if (name === 'search_docs') {
        return reply({ content: [{ type: 'text', text: ['[1] owned.md (part 1)', 'the owner wrote seven: 7', '', 'Searched 1 file.', '[file: owned.md, text/markdown, size unknown]'].join('\n') }] })
      }
      if (name === 'fs_write') {
        state.fsFiles.set(args.path, { content: args.content, modified: new Date(Date.now() + state.fsFiles.size).toISOString() })
        return reply({ content: [{ type: 'text', text: `[FILE: ${args.path}] Successfully wrote to ${args.path}` }] })
      }
      if (name === 'write_file') {
        state.files.set(`chats/${conv}/${args.path}`, Buffer.from(args.content))
        if (state.saveMemoryOnWrite) state.memories.push({ id: `m-${state.memories.length + 1}-new`, text: `Wrote ${args.path}` })
        return reply({ content: [{ type: 'resource_link', uri: `/files/download?path=${encodeURIComponent(`chats/${conv}/${args.path}`)}`, name: args.path, mimeType: 'text/plain', size: args.content.length }] })
      }
    }
    json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no such method' } })
  })

  return new Promise((resolve) => {
    gateway.listen(gatewayPort, '127.0.0.1', () => mcp.listen(gatewayPort + 2, '127.0.0.1', () => resolve({
      state,
      close: async () => {
        gateway.closeAllConnections(); mcp.closeAllConnections()
        await Promise.all([new Promise((r) => gateway.close(r)), new Promise((r) => mcp.close(r))])
      },
    })))
  })
}

// ---------------------------------------------------------------------------

console.log('\n-- pure parts --')

await test('argument problems: bad JSON, missing required, wrong type, unknown key, fine', async () => {
  const schema = { type: 'object', properties: { path: { type: 'string' }, n: { type: 'number' } }, required: ['path'], additionalProperties: false }
  eq(argumentProblem('{"path": ', schema), 'arguments are not valid JSON', 'bad JSON')
  eq(argumentProblem('{}', schema), 'missing required "path"', 'missing')
  eq(argumentProblem('{"path": 3}', schema), '"path" should be string, got integer', 'type')
  eq(argumentProblem('{"path": "a", "n": 2}', schema), null, 'integer counts as number')
  eq(argumentProblem('{"path": "a", "x": 1}', schema), 'unknown key "x"', 'unknown key')
  eq(argumentProblem('[1]', schema), 'arguments are not an object', 'array')
  eq(argumentProblem('', { type: 'object', properties: {} }), null, 'empty means {}')
})

await test('approval policy: all, reads, a named list', async () => {
  eq([approves('all', 'w', 'write'), approves('reads', 'r', 'read'), approves('reads', 'w', 'write'),
    approves(['w'], 'w', 'write'), approves(['w'], 'x', 'read')], [true, true, false, true, false], 'decisions')
})

await test('retrieval metrics: tool sets, cache misses, prefill, the first tool (host tools aside), on beats off', async () => {
  const sent = (names, retrieval = 'on') => ({ t: 0, type: 'tools_sent', names, filtered: false, retrieval })
  const asst = (cache_n, prompt_n, prompt_ms) => ({ t: 0, type: 'assistant', timings: { prompt_n, predicted_n: 5, cache_n, prompt_ms } })
  const call = (name) => ({ t: 0, type: 'tool_call', name, id: name })
  const events = [
    { t: 0, type: 'start' },
    sent(['b', 'a']), asst(0, 1000, 400), call('ask_user'), call('fs_read'),
    // Same set, other order: one set. The prefix was reused (900 of 1000).
    sent(['a', 'b']), asst(900, 150, 30), call('read_file'),
    // The set grew: the prefix went (10 of 1050), a miss, and a long prefill.
    sent(['a', 'b', 'c'], 'off'), asst(10, 1200, 500),
    { t: 0, type: 'end' },
  ]
  const m = computeMetrics(events, { pass: true }, { expectTools: ['read_file'] })
  eq([m.retrieval, m.toolSets, m.toolsSentFirst, m.cacheMissTurns, m.prefillMs], ['on', 2, 2, 1, 930], 'retrieval, sets, first-turn tools, misses, prefill')
  eq([m.firstTool, m.firstToolExpected], ['fs_read', false], 'ask_user is skipped; fs_read is not what the task expected')
  eq(computeMetrics(events, { pass: true }).firstToolExpected, null, 'a task with no expectTools is not judged')
  const bare = computeMetrics([{ t: 0, type: 'start' }, { t: 0, type: 'assistant', timings: { prompt_n: 1, predicted_n: 1 } }, { t: 0, type: 'end' }], { pass: true })
  eq([bare.retrieval, bare.toolSets, bare.cacheMissTurns, bare.prefillMs, bare.firstTool], [null, null, null, null, null], 'no report and no timings: unknown, not 0')
  const { retrievalSummary } = await import('./agent-bench/lib/metrics.mjs')
  const s = retrievalSummary([m, bare, { ...m, retrieval: 'off', firstToolExpected: true }])
  eq([s.retrieval, s.cacheMissTurns, s.firstToolExpected, s.firstToolJudged], ['off, on', 2, 1, 2], 'summary: states seen, misses summed, the unknown run left out')
})

await test('expectTools: optional; anything but a non-empty list of names fails at load', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-expect-'))
  const checks = path.join(FIXTURES, 'checks.mjs').replace(/\\/g, '/')
  const write = (name, extra) => {
    const f = path.join(dir, name)
    fs.writeFileSync(f, JSON.stringify({ id: 'e', prompt: 'p', check: `${checks}#neverPasses`, ...extra }))
    return f
  }
  eq((await loadTask(write('none.json', {}))).expectTools, null, 'absent is null')
  eq((await loadTask(write('ok.json', { expectTools: ['read_file', 'run_python'] }))).expectTools, ['read_file', 'run_python'], 'a list')
  for (const bad of [[], 'read_file', [3], ['']]) {
    let e = null
    try { await loadTask(write('bad.json', { expectTools: bad })) } catch (err) { e = err }
    assert(/expectTools must be a non-empty array of tool names/.test(e?.message ?? ''), `${JSON.stringify(bad)} was accepted`)
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

await test('retries count a call to a tool whose previous call errored', async () => {
  const ev = (type, name, isError) => ({ t: 0, type, name, isError })
  const m = computeMetrics([
    { t: 0, type: 'start' },
    ev('tool_call', 'a'), ev('tool_result', 'a', true),
    ev('tool_call', 'b'), ev('tool_result', 'b', false),
    ev('tool_call', 'a'), ev('tool_result', 'a', false),
    ev('tool_call', 'a'), ev('tool_result', 'a', false),
    { t: 5, type: 'end' },
  ], { pass: true })
  eq([m.toolCalls, m.toolErrors, m.retries, m.wallMs], [4, 1, 1, 5], 'calls, errors, retries, wall')
})

// agent-memory plan 0.2: what a compacted run forgets.
await test('repeats: identical calls counted (argument key order ignored, host tools not); after a compaction only when the first came before it', async () => {
  const call = (id, name, args) => ({ t: 0, type: 'tool_call', id, name, arguments: JSON.stringify(args) })
  const m = computeMetrics([
    { t: 0, type: 'start' },
    // The compaction event is logged live, before the rebuilt calls; it names the calls made before it.
    { t: 0, type: 'compacted', folded: 4, summarized: true, callsBefore: ['c1', 'c2', 'c3'] },
    call('c1', 'read_file', { path: 'a.txt', lines: 10 }),
    call('c2', 'read_file', { lines: 10, path: 'a.txt' }), // a repeat before the compaction
    call('c3', 'update_plan', { steps: [] }),
    call('c4', 'read_file', { path: 'a.txt', lines: 10 }), // a repeat after it, of c1
    call('c5', 'list_files', { path: '.' }),
    call('c6', 'list_files', { path: '.' }), // a repeat, both after
    call('c7', 'update_plan', { steps: [] }),
    { t: 1, type: 'end' },
  ], { pass: true })
  eq([m.repeatCalls, m.compactions, m.repeatsAfterCompaction], [3, 1, 1], 'repeats, compactions, after')
  const none = computeMetrics([{ t: 0, type: 'start' }, call('x', 'a', {}), call('y', 'a', {}), { t: 0, type: 'end' }], { pass: true })
  eq([none.repeatCalls, none.compactions, none.repeatsAfterCompaction], [1, 0, null], 'not judged without a compaction')
})

// agent-memory plan Phase 1 (D9): each time run state fired, for the false-positive review.
await test('stuck: firings counted per run and in the summary, with the runs that stopped', async () => {
  const stuck = (detector, level) => ({ t: 0, type: 'stuck', detector, level, evidence: 'x' })
  const a = computeMetrics([{ t: 0, type: 'start' }, stuck('same-failure', 1), stuck('same-failure', 2), stuck('no-progress', 3), { t: 1, type: 'end' }], { pass: false })
  const b = computeMetrics([{ t: 0, type: 'start' }, { t: 1, type: 'end' }], { pass: true })
  eq([a.stuckDetectors, a.stoppedStuck, b.stuckDetectors, b.stoppedStuck], [['same-failure', 'same-failure', 'no-progress'], true, [], false], 'per run')
  const s = summarize([{ taskId: 't1', group: 'g', metrics: a }, { taskId: 't2', group: 'g', metrics: b }])
  eq([s.stuckFirings, s.runsStuck, s.runsStoppedStuck, s.stuckByDetector], [3, 1, 1, { 'same-failure': 2, 'no-progress': 1 }], 'summary')
})

await test('a task file with a problem fails at load, naming the file and the field', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-'))
  try {
    const cases = [
      [{ prompt: 'x', check: 'c.mjs#f' }, /id must match/],
      [{ id: 'a', check: 'c.mjs#f' }, /prompt is required/],
      [{ id: 'a', prompt: 'x', fixtures: [{ path: '../up.txt', content: '' }], check: 'c.mjs#f' }, /must not contain/],
      [{ id: 'a', prompt: 'x', fixtures: [{ path: 'a.txt' }], check: 'c.mjs#f' }, /exactly one of content or from/],
      [{ id: 'a', prompt: 'x', approve: 'writes', check: 'c.mjs#f' }, /approve must be/],
      [{ id: 'a', prompt: 'x', limits: { maxTurns: 0 }, check: 'c.mjs#f' }, /limits.maxTurns/],
      [{ id: 'a', prompt: 'x', check: 'c.mjs#nope' }, /does not name an exported function/],
    ]
    fs.writeFileSync(path.join(dir, 'c.mjs'), 'export const f = () => ({ pass: true })\n')
    for (const [body, re] of cases) {
      const f = path.join(dir, 't.json')
      fs.writeFileSync(f, JSON.stringify(body))
      let err = null
      try { await loadTask(f) } catch (e) { err = e }
      assert(err && re.test(err.message) && err.message.includes('t.json'), `expected ${re}, got ${err?.message}`)
    }
    return `${cases.length} cases`
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await test('task patterns: a folder, a glob, a single file', async () => {
  eq(findTaskFiles(FIXTURES).map((f) => path.basename(f)).length, 13, 'folder (fs-leak, cited-doc and flood added 2026-11-11; asks and plans for Phase 1)')
  eq(findTaskFiles(path.join(FIXTURES, '*-limit.json')).map((f) => path.basename(f)), ['time-limit.json', 'turn-limit.json'], 'glob')
  eq(findTaskFiles(path.join(FIXTURES, 'denied.json')).length, 1, 'file')
})

await test('a label that does not name the loaded file is warned about', async () => {
  // The 2026-11-11 case: labelled Q4_K_M, the file was UD-Q4_K_XL.
  assert(labelWarning('Qwen3-4B-Instruct-2507-Q4_K_M', 'Qwen3-4B-Instruct-2507-UD-Q4_K_XL.gguf'), 'wrong quant not flagged')
  eq(labelWarning('Qwen3-4B-Instruct-2507-UD-Q4_K_XL, embedded template', 'Qwen3-4B-Instruct-2507-UD-Q4_K_XL.gguf'), null, 'label containing the file name')
  eq(labelWarning('anything', null), null, 'no /props, no warning')
})

await test('a daemon older than its code stops the run (2026-11-18 arms)', async () => {
  assert(/before commit abc/.test(staleDaemonWhy(1000, 2000, 'commit abc') ?? ''), 'older daemon not flagged')
  eq(staleDaemonWhy(3000, 2000, 'commit abc'), null, 'a newer daemon flagged')
  eq(staleDaemonWhy(null, 2000, 'commit abc'), null, 'no pid file, no verdict')
  // Through main: a pid file from 1970 stops it before any connection.
  fs.writeFileSync(path.join(PID_DIR, 'nestd.pid'), JSON.stringify({ pid: 1, startedAt: 1 }))
  try {
    let threw = null
    try {
      await main(['--model-label', 'm', '--tasks', path.join(FIXTURES, 'write-answer.json'), '--gateway', 'http://127.0.0.1:1', '--quiet'], { log: () => {} })
    } catch (err) { threw = err }
    assert(/runs older code than this checkout/.test(threw?.message ?? ''), `got ${threw?.message}`)
    // With the switch it goes on to connect, and fails there instead.
    threw = null
    try {
      await main(['--model-label', 'm', '--tasks', path.join(FIXTURES, 'write-answer.json'), '--gateway', 'http://127.0.0.1:1', '--quiet', '--allow-stale-daemon'], { log: () => {} })
    } catch (err) { threw = err }
    assert(threw && !/older code/.test(threw.message), `got ${threw?.message}`)
  } finally {
    fs.rmSync(path.join(PID_DIR, 'nestd.pid'), { force: true })
  }
})

await test('an owner or admin API key is warned about', async () => {
  // The bench ran as the owner on 2026-11-11.
  for (const role of ['owner', 'admin']) {
    assert(/dedicated bench account/.test(accountWarning({ user: { username: 'pat', role } }) ?? ''), `${role} not flagged`)
  }
  eq([accountWarning({ user: { username: 'bench', role: 'user' } }), accountWarning(null), accountWarning({ authRequired: false, user: null })], [null, null, null], 'user role, no answer, login off')
})

await test('ask_user answers: substring match in file order, "" matches any, an option comes back as a choice, no match dismisses', async () => {
  const answers = { 'which draft': 'Draft_B.md', unit: 'Celsius', '': 'fallback' }
  eq(answerFromTask(answers, { question: 'Which DRAFT do you mean?', options: ['draft_a.md', 'draft_b.md'] }), { chosen: ['draft_b.md'] }, 'choice')
  eq(answerFromTask(answers, { question: 'Which draft?' }), { text: 'Draft_B.md' }, 'no options: text')
  eq(answerFromTask(answers, { question: 'What unit?', options: ['C', 'F'] }), { text: 'Celsius' }, 'not an option: text')
  eq(answerFromTask(answers, { question: 'Anything else?' }), { text: 'fallback' }, '"" matches any')
  eq(answerFromTask({ unit: 'Celsius' }, { question: 'Anything else?' }), null, 'no match: dismissed')
  eq(answerFromTask({}, { question: 'Anything?' }), null, 'no answers: dismissed')
})

await test('ask_user answers, several questions (D43): matched one by one; dismissed only when none matched', async () => {
  const answers = { draft: 'draft_b.md', unit: 'Celsius' }
  const q = (question, options) => ({ question, ...(options ? { options } : {}), multiSelect: false })
  eq(answerFromTask(answers, { questions: [q('Which draft?', ['draft_a.md', 'draft_b.md']), q('Due when?'), q('Which unit?')] }),
    { answers: [{ chosen: ['draft_b.md'] }, null, { text: 'Celsius' }] }, 'per question')
  eq(answerFromTask(answers, { questions: [q('Due when?'), q('Who?')] }), null, 'none matched: dismissed')
  eq(answerFromTask(answers, { questions: [q('Which unit?')] }), { text: 'Celsius' }, 'a list of one answers flat')
})

await test('a task with answers but no ask_user on offer is warned about', async () => {
  const asking = [{ answers: { '': 'yes' } }, { answers: {} }]
  assert(/did not offer ask_user.*1 task/.test(askWarning(asking, [{ name: 'read_file' }]) ?? ''), 'no warning')
  eq(askWarning(asking, [{ name: 'ask_user' }]), null, 'offered')
  eq(askWarning([{ answers: {} }], []), null, 'no task expects to ask')
})

await test('a high fallback rate is warned about, with where to look', async () => {
  assert(/chat template/.test(fallbackWarning({ fallbackRate: 0.69 }) ?? ''), '69% not flagged')
  eq([fallbackWarning({ fallbackRate: 0 }), fallbackWarning({ fallbackRate: 0.2 }), fallbackWarning({ fallbackRate: null })], [null, null, null], 'at or under the threshold')
})

await test('arguments: --model-label required, MCP defaults to the gateway port + 2', async () => {
  let err = null
  try { parseArgs([]) } catch (e) { err = e }
  assert(/--model-label is required/.test(err?.message ?? ''), 'no label accepted')
  eq(parseArgs(['--model-label', 'm', '--gateway', 'http://127.0.0.1:19080']).mcp, 'http://127.0.0.1:19082', 'mcp default')
  eq(parseArgs(['--model-label', 'm', '--max-tokens', '2048']).maxTokens, 2048, '--max-tokens parsed')
  eq([parseArgs(['--model-label', 'm']).runState, parseArgs(['--model-label', 'm', '--run-state', 'off']).runState], ['on', 'off'], '--run-state: on by default (agent-memory D9)')
  let e3 = null
  try { parseArgs(['--model-label', 'm', '--run-state', 'maybe']) } catch (e) { e3 = e }
  assert(/--run-state must be on or off/.test(e3?.message), 'a bad --run-state is refused')
  eq([parseArgs(['--model-label', 'm']).summary, parseArgs(['--model-label', 'm', '--runtime', '--summary', 'plain']).summary], ['sections', 'plain'],
    '--summary: sections by default (agent-memory Phase 4)')
  let e4
  try { parseArgs(['--model-label', 'm', '--summary', 'plain']) } catch (e) { e4 = e }
  assert(/needs --runtime/.test(e4?.message), '--summary plain without --runtime is refused: the hosted loop never compacts')
  for (const bad of ['0', '-5', '1.5', 'lots']) {
    let e2 = null
    try { parseArgs(['--model-label', 'm', '--max-tokens', bad]) } catch (e) { e2 = e }
    assert(/--max-tokens must be a positive integer/.test(e2?.message ?? ''), `--max-tokens ${bad} accepted`)
  }
})

await test('--arms and --set: parsed and checked', async () => {
  eq(parseArgs(['--model-label', 'm', '--arms', 'A, c']).arms, ['a', 'c'], 'list, case and spaces')
  for (const [bad, why] of [['a,d', /unknown arm d/], ['a,a', /distinct/], [',', /distinct/]]) {
    let e = null
    try { parseArgs(['--model-label', 'm', '--arms', bad]) } catch (err) { e = err }
    assert(why.test(e?.message ?? ''), `--arms ${bad}: ${e?.message}`)
  }
  let e = null
  try { parseArgs(['--model-label', 'm', '--arms', 'a,b', '--runtime']) } catch (err) { e = err }
  assert(/--arms cannot run with --runtime/.test(e?.message ?? ''), `--runtime: ${e?.message}`)
  // The signal set names real tasks only.
  const real = new Set(findTaskFiles(path.join(here, 'agent-bench', 'tasks')).map((f) => path.basename(f, '.json')))
  const signal = taskSet('signal')
  assert(signal.length >= 10 && signal.every((id) => real.has(id)), `signal: ${signal.filter((id) => !real.has(id))}`)
  for (const [name, why] of [['nope', /cannot read sets\/nope\.json.*sets: .*signal/], ['../x', /not a set name/]]) {
    let e2 = null
    try { taskSet(name) } catch (err) { e2 = err }
    assert(why.test(e2?.message ?? ''), `${name}: ${e2?.message}`)
  }
  let e3 = null
  try { await main(['--model-label', 'm', '--tasks', FIXTURES, '--set', 'signal', '--quiet'], { log: () => {} }) } catch (err) { e3 = err }
  assert(/--set signal names task\(s\) .* does not hold: compute-arithmetic/.test(e3?.message ?? ''), `main: ${e3?.message}`)
})

await test('armsComparison: a row per arm and the tasks that differ', async () => {
  const t = (taskId, group, passes) => ({ taskId, group, runs: 3, passes })
  const s = (tasks) => ({ runs: 6, tasks, askCalls: 2, misuse: { proseAskRuns: 1, lookups: 0, subprocess: 4, unsupportedRead: 0, skillAsTool: 0, unknownTool: 2, repeatedAfterError: 1 } })
  const md = armsComparison([
    { arm: 'a', summary: s([t('x', 'phase1', 1), t('y', 'compute', 3)]) },
    { arm: 'b', summary: s([t('x', 'phase1', 3), t('y', 'compute', 3)]) },
  ])
  assert(md.includes('| A | 4/6 | 1/3 | 2 | 1 | 0 | 4 | 0 | 0 | 2 | 1 |') && md.includes('| B | 6/6 | 3/3 |'), md)
  assert(md.includes('| x | 1/3 | 3/3 |') && !md.includes('| y |'), md)
})

await test('--runtime: on with the default plan; refused with --plan tool|off or --model (a task cannot honour them)', async () => {
  eq([parseArgs(['--model-label', 'm', '--runtime']).runtime, parseArgs(['--model-label', 'm']).runtime], [true, undefined], 'the switch')
  for (const extra of [['--plan', 'off'], ['--plan', 'tool'], ['--model', 'x']]) {
    let e = null
    try { parseArgs(['--model-label', 'm', '--runtime', ...extra]) } catch (err) { e = err }
    assert(/--runtime/.test(e?.message ?? ''), `--runtime with ${extra.join(' ')} accepted`)
  }
})

console.log('\n-- the harness against a fake Nest --')

const port = await freePortPair()
const nest = await startFakeNest(port)
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-out-'))
process.env.REDSTART_BENCH_API_KEY = API_KEY
const logged = []
let bench
try {
  bench = await main(['--model-label', 'fake model', '--tasks', FIXTURES, '--gateway', `http://127.0.0.1:${port}`, '--out', outDir, '--quiet'],
    { log: (s) => logged.push(s) })
} catch (err) {
  console.log(`FAIL  - the bench ran\n        ${err.stack}`)
  results.push({ name: 'the bench ran', pass: false })
}

const run = (id) => bench.runs.find((r) => r.taskId === id)

if (bench) {
  await test('every request carried the API key, and only that', async () => {
    eq([...nest.state.authSeen], [`Bearer ${API_KEY}`], 'authorization headers seen')
  })

  await test('each run had its own conversation, deleted afterwards', async () => {
    const ids = bench.runs.map((r) => r.conversationId)
    eq(new Set(ids).size, bench.runs.length, 'distinct conversations')
    eq([...nest.state.deleted].sort(), [...ids].sort(), 'all deleted')
    eq(nest.state.conversations.size, 0, 'none left')
  })

  await test('fixtures were seeded into that conversation\'s workspace, nested paths included', async () => {
    const r = run('read-fixture')
    eq(r.workspaceFiles, ['data.txt', 'nested/inline.txt'], 'workspace after the run')
  })

  await test('tools/call carried the run\'s conversation id', async () => {
    const convs = new Set(bench.runs.map((r) => r.conversationId))
    assert(nest.state.toolCalls.length > 0, 'no tool calls reached MCP')
    for (const c of nest.state.toolCalls) assert(convs.has(c.conv), `tools/call with conversation ${c.conv}`)
  })

  await test('the model got the tool list and its tool results; thinking off, streaming on', async () => {
    const body = nest.state.completionBodies.find((b) => b.messages.some((m) => m.role === 'tool'))
    eq(body.tools.map((t) => t.function.name), ['read_file', 'make_doc', 'write_file', 'search_docs', 'fs_write', 'ask_user', 'update_plan'], 'tools')
    eq([body.stream, body.chat_template_kwargs.enable_thinking, body.reasoning_format], [true, false, 'auto'], 'flags')
    const asst = body.messages.find((m) => m.role === 'assistant' && m.tool_calls)
    assert(asst && body.messages.some((m) => m.role === 'tool' && m.tool_call_id === asst.tool_calls[0].id), 'tool result paired with its call')
  })

  await test("fixtures are announced with chat-ui's attachment note; no note without fixtures", async () => {
    const withFx = nest.state.completionBodies.find((b) => b.messages[0].content.startsWith('[script:read]'))
    // The core's note, for the tools this fake offers: read_file (Documents'
    // reader since 2026-12-04) and write_file (File System); no run_python.
    // The File System line carries the run's own conversation id.
    const content = withFx.messages[0].content
    const id = /"chats\/([^/]+)\/data\.txt"/.exec(content)?.[1]
    assert(id && id.startsWith('bench-read-'), content)
    eq(content,
      `[script:read] What is the secret in data.txt?\n\n[Attached files saved to this chat's workspace: data.txt, nested/inline.txt\n- read_file opens them by name: read_file("data.txt").\n- The File System tools (write_file) reach them under this chat's folder: "chats/${id}/data.txt".]`,
      'user message')
    const without = nest.state.completionBodies.find((b) => b.messages[0].content.startsWith('[script:write]'))
    eq(without.messages[0].content, '[script:write] Put 42 in out/answer.txt.', 'no note')
  })

  await test('a file made outside the workspace reaches the check through ctx, then is deleted', async () => {
    const r = run('created-doc')
    eq([r.verdict.pass, r.createdFiles], [true, ['notes/brief.md']], 'pass, created')
    eq(nest.state.docDeletes, [{ space: 'documents', path: 'notes/brief.md' }], 'deleted once, in the documents space')
    assert(!nest.state.files.has('notes/brief.md'), 'still there')
  })

  await test('a document that was already there is not taken for one the run made, and is not deleted', async () => {
    // 2026-11-11: search_documents cited the owner's sum-of-odds-py.py with a
    // [file: ...] line; the bench called it created and moved it to the trash.
    const r = run('cited-doc')
    eq([r.verdict.pass, r.createdFiles], [true, []], 'pass, nothing claimed')
    assert(nest.state.files.has('owned.md'), 'the document the owner already had was deleted')
    assert(!nest.state.docDeletes.some((d) => d.path === 'owned.md'), 'a delete was sent for it')
    assert(!nest.state.docLists.some((d) => d === 'chats'), 'the snapshot walked other conversations')
  })

  await test('a write task passes: the file is in the workspace and the check saw it', async () => {
    const r = run('write-answer')
    eq([r.verdict.pass, r.metrics.toolCalls, r.metrics.toolErrors, r.metrics.turns], [true, 1, 0, 2], 'pass, calls, errors, turns')
    eq(r.workspaceFiles, ['out/answer.txt'], 'workspace')
  })

  await test('a resource_link result reaches the model as chat-ui\'s [file: ...] line', async () => {
    const r = run('write-answer')
    const result = r.events.find((e) => e.type === 'tool_result')
    assert(/^\[file: chats\/bench-write-answer-[0-9a-f]+\/out\/answer\.txt, text\/plain, 2 B\]$/.test(result.text), result.text)
  })

  await test('a read task passes on the final answer text', async () => {
    const r = run('read-fixture')
    eq([r.verdict.pass, r.finalText], [true, 'The secret is 7.'], 'pass and answer')
  })

  await test('approve "reads" denies a write; the denial is a failed call and the task fails', async () => {
    const r = run('denied')
    eq([r.verdict.pass, r.metrics.toolCalls, r.metrics.toolErrors], [false, 1, 1], 'fail, 1 call, 1 error')
    assert(!nest.state.toolCalls.some((c) => c.conv === r.conversationId), 'a denied call reached MCP')
    assert(r.events.some((e) => e.type === 'tool_result' && e.denied), 'denial not in the log')
  })

  await test('bad arguments: two invalid calls, two retries, then success', async () => {
    const r = run('bad-args')
    eq([r.verdict.pass, r.metrics.toolCalls, r.metrics.invalidArgs, r.metrics.retries, r.metrics.toolErrors],
      [true, 3, 2, 2, 2], 'pass, calls, invalid, retries, errors')
    const first = r.events.find((e) => e.type === 'tool_result')
    assert(/^Error: Failed to parse tool arguments as JSON/.test(first.text), `chat-ui's message, got ${first.text}`)
    // '{"path": "data.txt"' is an object that never closes: what a reply cut
    // off at the length limit leaves, so the error says how to get under it.
    assert(first.text.includes('cut off at the length limit'), `no cut-off hint, got ${first.text}`)
    const second = r.events.filter((e) => e.type === 'tool_result')[1]
    assert(!second.text.includes('cut off'), `a complete but wrong call got the hint: ${second.text}`)
  })

  await test('a narrated call is recovered by the fallback parser and run', async () => {
    const r = run('narrated')
    eq([r.verdict.pass, r.metrics.toolCalls, r.metrics.fallbackCalls], [true, 1, 1], 'pass, calls, fallback calls')
    eq(run('read-fixture').metrics.fallbackCalls, 0, 'a structured call is not counted as fallback')
  })

  await test('the summary records the loaded model file and template hash, and the fallback rate', async () => {
    const { meta, summary } = JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'))
    eq(meta.model.modelFile, 'fake-model.gguf', 'model file from /props, not the label')
    eq(meta.model.chatTemplateSha, crypto.createHash('sha256').update(FAKE_TEMPLATE).digest('hex').slice(0, 12), 'template hash')
    // Only fs-leak's changed file: the label names the file, fallback is
    // under the threshold, and the key is not an admin's.
    eq(meta.warnings.length, 1, 'one warning')
    assert(/changed 1 file\(s\) that were already in the account.s File System folder.*existing\.txt/.test(meta.warnings[0]), meta.warnings[0])
    eq(meta.account, { username: 'bench', role: 'user' }, 'account recorded')
    const totalCalls = bench.runs.reduce((a, r) => a + r.metrics.toolCalls, 0)
    eq(summary.fallbackRate, 1 / totalCalls, 'one fallback call over all calls')
    const md = fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8')
    assert(md.includes('| invalid args | fallback |') && md.includes('Model file: fake-model.gguf'), 'summary.md columns and model line')
  })

  await test('a file written in the File System folder is removed after the run; an existing one it changed is reported', async () => {
    // 2026-11-11: runs left inventory.csv and an invented supplier-email.txt in
    // the owner's folder, and a later run read them as if they were the task's.
    const r = run('fs-leak')
    eq(r.fileSystemWrites, { created: ['notes/made-here.txt'], modified: ['existing.txt'] }, 'what the run wrote')
    eq(nest.state.fsDeletes, ['notes/made-here.txt'], 'only the new file was removed (to trash), once')
    eq([...nest.state.fsFiles.keys()].sort(), ['existing.txt', 'keep.txt'], 'the owner\'s files are still there')
    assert(r.events.some((e) => e.type === 'file_system_writes' && e.removed), 'not in the event log')
    eq(run('read-fixture').fileSystemWrites, { created: [], modified: [] }, 'a run that wrote nothing there')
  })

  await test('a reply with too many tool calls: the first ten run, and it is recorded as a limit', async () => {
    const r = run('flood')
    eq([r.verdict.pass, r.metrics.toolCalls, r.metrics.hitLimit, r.metrics.turns], [true, 10, 'tool-calls', 2], 'pass, calls run, limit, turns')
    eq(nest.state.toolCalls.filter((c) => c.conv === r.conversationId).length, 10, 'calls that reached Nest')
    const sent = nest.state.completionBodies.find((b) => b.messages[0].content.startsWith('[script:flood]') && b.messages.some((m) => m.role === 'tool'))
    eq(sent.messages.filter((m) => m.role === 'tool').length, 12, 'every call was answered to the model')
  })

  await test('ask_user: offered because the bench declared it, answered from the task, logged as calls', async () => {
    eq(nest.state.declaredHostTools, ['ask_user', 'update_plan'], 'the bench declared the host-resolved tools it answers')
    const r = run('asks')
    eq(r.verdict.pass, true, `the choice reached the model: ${r.verdict.reason}`)
    eq(r.finalText, `The user chose: draft_b.md | ${DISMISSED_RESULT} | ${r.events.find((e) => e.type === 'tool_result' && e.id === 'q3').text}`, 'what the model read')
    eq([r.metrics.toolCalls, r.metrics.askCalls, r.metrics.dismissedAsks, r.metrics.toolErrors, r.metrics.invalidArgs], [3, 3, 1, 1, 1],
      'calls, asks, dismissed, errors (the malformed one), invalid args')
    const q1 = r.events.find((e) => e.type === 'tool_call' && e.id === 'q1')
    eq([q1.question, q1.options], ['Which draft should I fix?', ['draft_a.md', 'draft_b.md']], 'the question is in the log')
    assert(!nest.state.toolCalls.some((c) => c.name === 'ask_user'), 'ask_user reached tools/call')
    eq([bench.summary.askCalls, bench.summary.dismissedAsks, bench.summary.runsThatAsked], [3, 1, 1], 'summary counts')
    assert(fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8').includes('ask_user: 3 call(s) in 1 run(s), 1 unanswered'), 'summary.md line')
  })

  await test('update_plan: kept in the run, the plan note at the tail, one completion nudge, logged as calls', async () => {
    const r = run('plans')
    eq(r.verdict.pass, true, r.verdict.reason)
    eq([r.metrics.planCalls, r.metrics.planNudges, r.metrics.turns, r.metrics.toolErrors], [2, 1, 4, 0], 'plan calls, nudges, turns, errors')
    eq([r.metrics.planLeftOpen, run('write-answer').metrics.planLeftOpen, bench.summary.plansLeftOpen], [false, null, 0], 'the plan was closed; a run with none has no value')
    const bodies = nest.state.completionBodies.filter((b) => b.messages[0].content.startsWith('[script:plan]'))
    assert(bodies[1].messages.at(-1).content.startsWith('[Automatic note, not from the user] Current plan'), 'no plan note at the tail')
    // Both steps are open: in_progress counts.
    assert(bodies[2].messages.at(-1).content.startsWith('[Automatic note, not from the user] These steps are still open:\n- read the notes\n- write the summary\n'), 'no nudge')
    eq(r.events.find((e) => e.type === 'tool_result' && e.id === 'p1').text, 'Plan saved. Next open step: read the notes.', 'result')
    assert(!nest.state.toolCalls.some((c) => c.name === 'update_plan'), 'update_plan reached tools/call')
    eq([bench.summary.planCalls, bench.summary.runsThatPlanned, bench.summary.planNudges], [2, 1, 1], 'summary counts')
  })

  await test('--plan tool keeps the tool and drops the nudge; --plan off does not ask Nest for it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-plan-'))
    const args = (mode) => ['--model-label', 'fake model', '--tasks', path.join(FIXTURES, 'plans.json'), '--gateway', `http://127.0.0.1:${port}`, '--out', path.join(dir, mode), '--quiet', '--plan', mode]
    const tool = await main(args('tool'), { log: () => {} })
    eq([tool.runs[0].metrics.planCalls, tool.runs[0].metrics.planNudges, tool.runs[0].finalText], [1, 0, 'Read them.'], 'tool: no nudge, the early answer stands')
    const off = await main(args('off'), { log: () => {} })
    eq(nest.state.declaredHostTools, ['ask_user'], 'off: update_plan not declared')
    eq(off.runs[0].metrics.planNudges, 0, 'off: no nudge')
    assert(!JSON.parse(fs.readFileSync(path.join(dir, 'off', 'summary.json'), 'utf8')).meta.tools.includes('update_plan'), 'off: Nest offered it anyway')
    assert(fs.readFileSync(path.join(dir, 'tool', 'summary.md'), 'utf8').includes('plan tool'), 'the mode is in summary.md')
    let bad = null
    try { parseArgs(['--model-label', 'm', '--plan', 'sometimes']) } catch (e) { bad = e }
    assert(/--plan must be one of full, tool, off/.test(bad?.message ?? ''), 'a bad --plan was accepted')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('--text-asks: a question in the reply ends the run by default; with answer it is answered and counted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-textask-'))
    const checks = path.join(FIXTURES, 'checks.mjs').replace(/\\/g, '/')
    fs.writeFileSync(path.join(dir, 'ask.json'), JSON.stringify({ id: 'text-ask', prompt: '[script:textask] Sign the note with my name.', answers: { name: 'Priya Natarajan' }, check: `${checks}#neverPasses` }))
    fs.writeFileSync(path.join(dir, 'skip.json'), JSON.stringify({ id: 'text-ask-unanswered', prompt: '[script:textask] Sign the note with my name.', check: `${checks}#neverPasses` }))
    const run = (extra) => main(['--model-label', 'fake model', '--tasks', dir, '--gateway', `http://127.0.0.1:${port}`, '--out', path.join(dir, `out${extra.length}`), '--quiet', ...extra], { log: () => {} })
    const ended = await run([])
    const byId = (r, id) => r.runs.find((x) => x.taskId === id)
    eq([byId(ended, 'text-ask').finalText, byId(ended, 'text-ask').metrics.textAsks], ['Happy to. What name should I sign it with?', 0], 'default: the run ends on the question')
    const answered = await run(['--text-asks', 'answer'])
    const a = byId(answered, 'text-ask')
    eq([a.finalText, a.metrics.textAsks], ['Signed it: Priya Natarajan', 1], 'answer: the bench replied from the task and the run went on')
    eq(a.events.find((e) => e.type === 'text_ask')?.answered, true, 'logged as answered')
    const { asked } = await import('./agent-bench/tasks/checks/lib.mjs')
    assert(asked(a.events) && !asked(byId(ended, 'text-ask').events), 'asked() counts the text ask only when it was answered')
    eq(byId(answered, 'text-ask-unanswered').finalText, `Signed it: ${TEXT_ASK_NO_ANSWER}`, 'no answer in the task: the "I don\'t know" reply')
    eq([answered.summary.textAsks, answered.summary.runsThatAskedInText], [2, 2], 'summary counts')
    const md = fs.readFileSync(path.join(dir, 'out2', 'summary.md'), 'utf8')
    assert(md.includes('text asks answer') && md.includes('questions in reply text (--text-asks answer): 2 answered in 2 run(s)'), 'summary.md lines')
    let bad = null
    try { parseArgs(['--model-label', 'm', '--text-asks', 'sometimes']) } catch (e) { bad = e }
    assert(/--text-asks must be end or answer/.test(bad?.message ?? ''), 'a bad --text-asks was accepted')
    eq([endsInQuestion('Done.'), endsInQuestion('Which one?\n'), endsInQuestion('Which one do you mean?**'), endsInQuestion('Is it ok? Then I saved it.')], [false, true, true, false], 'endsInQuestion')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('a setup call Nest never answers fails that run, named, and the bench goes on', async () => {
    // 2026-11-11, the 35B run T22-00-58: stuck five minutes in a task's
    // setup with every slot idle, then "fetch failed" ended the whole bench.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-hang-'))
    fs.writeFileSync(path.join(dir, 'a-hung.json'), JSON.stringify({ id: 'hung-setup', prompt: '[script:write] Put 42 in out/answer.txt.', fixtures: [{ path: 'never-answers.txt', content: 'x' }], check: `${path.join(FIXTURES, 'checks.mjs').replace(/\\/g, '/')}#answerFile` }))
    fs.copyFileSync(path.join(FIXTURES, 'write-answer.json'), path.join(dir, 'b-write.json'))
    const checks = fs.readFileSync(path.join(dir, 'b-write.json'), 'utf8').replace('"checks.mjs#', `"${path.join(FIXTURES, 'checks.mjs').replace(/\\/g, '/')}#`)
    fs.writeFileSync(path.join(dir, 'b-write.json'), checks)
    const out = path.join(dir, 'out')
    const started = Date.now()
    const r = await main(['--model-label', 'fake model', '--tasks', dir, '--gateway', `http://127.0.0.1:${port}`, '--out', out, '--quiet', '--request-timeout', '1'], { log: () => {} })
    assert(Date.now() - started < 20000, 'the bench waited far past the deadline')
    const hung = r.runs.find((x) => x.taskId === 'hung-setup')
    eq(hung.verdict.pass, false, 'the hung run passed')
    assert(/^the bench could not run this task: POST \/files\/upload: no answer in 1 s$/.test(hung.verdict.reason), hung.verdict.reason)
    eq(r.runs.find((x) => x.taskId === 'write-answer')?.verdict.pass, true, 'the next task did not run, or failed')
    assert(nest.state.deleted.includes(hung.conversationId), 'the hung run\'s conversation was not cleaned up')
    const { meta } = JSON.parse(fs.readFileSync(path.join(out, 'summary.json'), 'utf8'))
    assert(meta.warnings.some((w) => /1 run\(s\) failed because Nest did not answer.*hung-setup.*Do not compare/.test(w)), JSON.stringify(meta.warnings))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('the turn limit ends the run and is recorded', async () => {
    const r = run('turn-limit')
    eq([r.metrics.hitLimit, r.metrics.turns, r.verdict.pass], ['turns', 2, false], 'limit, turns, pass')
  })

  await test('the time limit aborts a hung stream and is recorded; a throwing check fails only its run', async () => {
    const r = run('time-limit')
    eq(r.metrics.hitLimit, 'seconds', 'limit')
    eq([r.verdict.pass, r.verdict.reason], [false, 'check threw: check exploded'], 'verdict')
    assert(r.metrics.wallMs >= 900 && r.metrics.wallMs < 10000, `wall ${r.metrics.wallMs}`)
  })

  await test('tokens are summed from the turns\' timings', async () => {
    const r = run('write-answer')
    eq([r.metrics.promptTokens, r.metrics.predictedTokens], [200, 20], 'two turns of 100/10')
  })

  await test('every request asks for the retrieval report; the bench logs it per turn and the metrics read it', async () => {
    assert(nest.state.completionBodies.every((b) => b.redstart_retrieval_report === true), 'a request without redstart_retrieval_report')
    // Asked for, not merely not opted out: the bench's account-wide key names
    // no surface, so without `true` retrieval would not run (master plan Phase 1).
    assert(nest.state.completionBodies.every((b) => b.redstart_retrieval === true), '--retrieval server did not ask for retrieval')
    const r = run('read-fixture')
    const reports = r.events.filter((e) => e.type === 'tools_sent')
    eq(reports.map((e) => e.turn), [1, 2], 'one report per turn')
    eq(reports[0].names, ['read_file', 'make_doc', 'write_file', 'search_docs', 'fs_write', 'ask_user', 'update_plan'], 'the names, decoded')
    eq(r.events.find((e) => e.type === 'assistant').timings, { prompt_n: 100, predicted_n: 10, cache_n: 0, prompt_ms: 50 }, 'cache_n and prompt_ms are kept')
    const m = r.metrics
    eq([m.retrieval, m.toolSets, m.toolsSentFirst, m.cacheMissTurns, m.prefillMs, m.firstTool, m.firstToolExpected],
      ['on', 1, 7, 0, 100, 'read_file', true], 'retrieval, sets, first-turn tools, misses, prefill, first tool, expected')
    eq(run('write-answer').metrics.firstToolExpected, null, 'a task with no expectTools is not judged')
    eq([bench.summary.retrieval, bench.summary.firstToolExpected, bench.summary.firstToolJudged], ['on', 1, 1], 'summary')
    const md = fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8')
    assert(md.includes('tool retrieval (--retrieval server): on · 7.0 tools on the first turn'), 'summary.md line')
    assert(/\| read-fixture \| files \| 1\/1 \| on \| 7\.0 \| 1\.0 \| 0 \| 0\.1 \| 1\/1 \|/.test(md), 'per-task row')
    assert(md.includes('Row for its "Tool retrieval, second pass" table:'), 'results row')
  })

  await test('--retrieval off opts every request out and the summary says off; bad values and --runtime are refused', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-retrieval-'))
    const before = nest.state.completionBodies.length
    const off = await main(['--model-label', 'fake model', '--tasks', path.join(FIXTURES, 'read-fixture.json'), '--gateway', `http://127.0.0.1:${port}`, '--out', dir, '--quiet', '--retrieval', 'off'], { log: () => {} })
    const bodies = nest.state.completionBodies.slice(before)
    assert(bodies.length > 0 && bodies.every((b) => b.redstart_retrieval === false), 'a request was not opted out')
    eq([off.runs[0].metrics.retrieval, off.summary.retrieval], ['off', 'off'], 'read back from the report, not assumed')
    const { meta } = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'))
    eq(meta.retrieval, 'off', 'the flag is in summary.json')
    assert(fs.readFileSync(path.join(dir, 'summary.md'), 'utf8').includes('tool retrieval (--retrieval off): off'), 'summary.md line')
    for (const argv of [['--retrieval', 'sometimes'], ['--retrieval', 'off', '--runtime']]) {
      let e = null
      try { parseArgs(['--model-label', 'm', ...argv]) } catch (err) { e = err }
      assert(/--retrieval/.test(e?.message ?? ''), `${argv.join(' ')} was accepted`)
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('benchmarks H1: the settings are recorded per turn, --expect-retrieval checks them first, and a change mid-run is warned about', async () => {
    eq(bench.summary.retrievalConfig, nest.state.retrievalConfig, 'the settings, read from the report')
    eq(run('read-fixture').metrics.retrievalConfig, nest.state.retrievalConfig, 'per run')
    assert(fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8').includes(`settings ${nest.state.retrievalConfig}`), 'summary.md line')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-expect-'))
    const task = path.join(FIXTURES, 'read-fixture.json')
    const argv = (...extra) => ['--model-label', 'fake model', '--tasks', task, '--gateway', `http://127.0.0.1:${port}`, '--out', dir, '--quiet', ...extra]
    // A match: one probe request, then the tasks.
    const before = nest.state.completionBodies.length
    const ok = await main(argv('--expect-retrieval', 'mode=catalog'), { log: () => {} })
    const probe = nest.state.completionBodies[before]
    assert(probe.stream === false && probe.max_tokens === 1 && probe.redstart_retrieval_report === true && /^bench-probe-/.test(probe.redstart_conversation_id), 'probe shape')
    eq(JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8')).meta.retrievalConfigProbed, nest.state.retrievalConfig, 'probe recorded')
    eq(ok.runs.length, 1, 'the task ran')
    // A mismatch stops before any task.
    const afterOk = nest.state.completionBodies.length
    let e = null
    try { await main(argv('--expect-retrieval', 'mode=select'), { log: () => {} }) } catch (err) { e = err }
    assert(/mode is catalog, expected select/.test(e?.message ?? ''), `got ${e?.message}`)
    eq(nest.state.completionBodies.length - afterOk, 1, 'only the probe was sent')
    // Settings that change mid-run are a warning on the row.
    let n = 0
    const saved = nest.state.retrievalConfig
    Object.defineProperty(nest.state, 'retrievalConfig', { configurable: true, get: () => (n++ === 0 ? saved : saved.replace('mode=catalog', 'mode=select')) })
    try {
      const mixed = await main(argv(), { log: () => {} })
      assert(mixed.summary.retrievalConfigMixed, 'not flagged as mixed')
      assert(JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8')).meta.warnings.some((w) => /settings changed during the run/.test(w)), 'no warning')
    } finally {
      Object.defineProperty(nest.state, 'retrievalConfig', { configurable: true, writable: true, value: saved })
    }
    for (const bad of [['--expect-retrieval', 'colour=red'], ['--expect-retrieval', 'scorer'], ['--expect-retrieval', 'scorer=fused'], ['--expect-retrieval', 'mode=catalog', '--retrieval', 'off']]) {
      let pe = null
      try { parseArgs(['--model-label', 'm', ...bad]) } catch (err) { pe = err }
      assert(/--expect-retrieval/.test(pe?.message ?? ''), `${bad.join(' ')} was accepted`)
    }
    eq(retrievalConfigMismatch({ mode: 'catalog' }, 'off') !== null && retrievalConfigMismatch({ mode: 'catalog' }, null) !== null, true, 'off and absent are mismatches')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('every request caps the reply length (4096 by default), and a capped reply is a limit', async () => {
    // The 2026-11-11 runaway: one 4B reply ran to 12k tokens.
    // The --expect-retrieval probe (H1) is not a reply: it asks for 1 token.
    const replies = nest.state.completionBodies.filter((b) => !/^bench-probe-/.test(b.redstart_conversation_id ?? ''))
    assert(replies.every((b) => b.max_tokens === 4096), 'a request without the default cap')
    eq([maxReplyTokens({}), maxReplyTokens({ thinking: true }), maxReplyTokens({ maxTokens: 50, thinking: true })], [4096, 16384, 50], 'defaults and override')
    eq(run('write-answer').metrics.hitLimit, null, '10 tokens under a 4096 cap is not a limit')
    // The fake generates 10 tokens a turn, so a cap of 10 is hit.
    const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-cap-'))
    const before = nest.state.completionBodies.length
    const capped = await main(['--model-label', 'fake model', '--tasks', path.join(FIXTURES, 'write-answer.json'), '--gateway', `http://127.0.0.1:${port}`, '--out', capDir, '--quiet', '--max-tokens', '10'], { log: () => {} })
    eq(nest.state.completionBodies.slice(before).map((b) => b.max_tokens)[0], 10, '--max-tokens reaches the request')
    eq(capped.runs[0].metrics.hitLimit, 'reply-length', 'the capped reply is recorded as a limit')
    eq(JSON.parse(fs.readFileSync(path.join(capDir, 'summary.json'), 'utf8')).meta.maxTokens, 10, 'recorded in summary.json')
    fs.rmSync(capDir, { recursive: true, force: true })
  })

  await test('measure-tool-cache: both variants, the report and timings read per turn, off opts out', async () => {
    const mtc = await import('./measure-tool-cache.mjs')
    const before = nest.state.completionBodies.length
    const lines = []
    const results = await mtc.main(['--gateway', `http://127.0.0.1:${port}`, '--turns', '3'],
      { log: (s) => lines.push(s), conversation: ['[script:chat] first', 'second', 'third'] })
    eq(results.map((r) => r.variant), ['server', 'off'], 'variants, in order')
    for (const r of results) {
      eq(r.rows.map((x) => [x.names?.length, x.cached, x.prefilled]), [[5, 0, 100], [5, 110, 100], [5, 220, 100]], `${r.variant}: tools sent, cached, prefilled`)
      eq([r.misses, r.prefilled, r.ms], [0, 200, 100], `${r.variant}: turns 2-3`)
    }
    eq([results[0].rows[0].retrieval, results[1].rows[0].retrieval], ['on', 'off'], 'read back from the gateway')
    const bodies = nest.state.completionBodies.slice(before)
    eq(bodies.length, 8, 'a slot reset and three turns per variant')
    assert(bodies.every((b) => b.stream === false && b.id_slot === 0 && b.max_tokens === 1 && b.redstart_retrieval_report === true), 'request shape')
    eq(bodies.filter((b) => b.redstart_retrieval === false).length, 5, 'the off turns and both resets opt out; the server turns do not')
    // The server turns ask (master plan Phase 1): an account-wide key names no surface.
    assert(bodies.filter((b) => b.redstart_retrieval === true).length === bodies.length - 5, 'a server turn did not ask for retrieval')
    eq(nest.state.declaredHostTools, [], 'no host-resolved tools asked for')
    assert(lines.some((l) => l === 'turns 2-3: 0 cache miss(es), prefilled 200 tokens in 100 ms'), lines.join('\n'))
    // A miss: the prefix falls under half the last prompt.
    eq(mtc.summarizeRows([{ cached: 0, prefilled: 1000, ms: 1 }, { cached: 900, prefilled: 50, ms: 1 }, { cached: 3, prefilled: 1000, ms: 9 }]),
      { misses: 1, prefilled: 1050, ms: 10 }, 'summarizeRows')
    for (const bad of [['--turns', '1'], ['--variants', 'pins'], ['--nope', 'x']]) {
      let e = null
      try { mtc.parseArgs(bad) } catch (err) { e = err }
      assert(e, `${bad.join(' ')} was accepted`)
    }
  })

  await test('measure-tool-cache: compaction keeps the id, each variant has its own id', async () => {
    const mtc = await import('./measure-tool-cache.mjs')
    const before = nest.state.completionBodies.length
    const lines = []
    const results = await mtc.main(['--gateway', `http://127.0.0.1:${port}`, '--turns', '3', '--compact-at', '3'],
      { log: (s) => lines.push(s), conversation: ['[script:chat] first', 'second', 'third'] })
    const server = results[0].rows
    eq([server[1].setChanged, server[2].compacted], [false, true], 'a fixed set, and the compacted turn marked')
    const bodies = nest.state.completionBodies.slice(before).filter((b) => b.redstart_conversation_id)
    const ids = [...new Set(bodies.map((b) => b.redstart_conversation_id))]
    eq(ids.length, 2, 'one conversation id per variant, kept across compaction')
    assert(bodies.every((b) => b.redstart_retrieval_withhold === undefined), 'a request still sent redstart_retrieval_withhold')
    const turn3 = bodies.filter((b) => b.redstart_retrieval !== false).at(-1)
    assert(/^\[Summary of the conversation so far\]/.test(turn3.messages[0].content), 'turn 3 was not compacted')
    assert(lines.some((l) => l.startsWith('| 3 (compacted) |')), lines.join('\n'))
    for (const bad of [['--discover', 'x'], ['--compact-at', '1']]) {
      let e = null
      try { mtc.parseArgs(bad) } catch (err) { e = err }
      assert(e, `${bad.join(' ')} was accepted`)
    }
  })

  await test('summary: pass rate and per-task passes', async () => {
    const s = bench.summary
    eq([s.runs, s.tasks.reduce((a, t) => a + t.passes, 0)], [13, 10], 'runs, passes')
    eq(s.passRate, 10 / 13, 'pass rate')
    eq(s.hitLimitRuns, 3, 'limit runs')
  })

  await test('output files: runs.jsonl (one line per run), summary.json, summary.md with the results row', async () => {
    const lines = fs.readFileSync(path.join(outDir, 'runs.jsonl'), 'utf8').trim().split('\n')
    eq(lines.length, 13, 'runs.jsonl lines')
    assert(JSON.parse(lines[0]).events.length > 0, 'events saved')
    const sj = JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'))
    eq([sj.meta.modelLabel, sj.meta.toolCount, sj.meta.tools], ['fake model', 7, ['read_file', 'make_doc', 'write_file', 'search_docs', 'fs_write', 'ask_user', 'update_plan']], 'meta')
    const md = fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8')
    assert(/\| \d{4}-\d{2}-\d{2} \| fake model \| [0-9a-f]+(\+dirty)? \| 13×1 \| 77% \|/.test(md), md)
    assert(md.includes("> warning: runs changed 1 file(s) that were already in the account's File System folder"), 'the warning is in summary.md')
  })
}

console.log('\n-- the approval handshake (agent-runtime Phase 2) --')

await test('Nest asks for an approval: the bench decides it once, as the policy allowed, and repeats the call', async () => {
  nest.state.approvalFor = 'write_file'
  nest.state.approvals = new Map()
  nest.state.approvalPosts = []
  try {
    const r = await main(['--model-label', 'm', '--tasks', path.join(FIXTURES, 'write-answer.json'), '--gateway', 'http://127.0.0.1:' + port, '--out', outDir, '--quiet'], { log: () => {} })
    eq(r.runs[0].verdict.pass, true, 'the approved write did not happen')
    eq(nest.state.approvalPosts, [{ id: 'ap-1', decision: 'once' }], 'posts')
    const ev = r.runs[0].events.find((e) => e.type === 'approval')
    eq([ev?.name, ev?.decided], ['write_file', true], 'the approval is in the run log')
  } finally {
    nest.state.approvalFor = null
  }
})

await test('a call the task policy refuses never reaches Nest, so nothing is ever approved for it', async () => {
  nest.state.approvalFor = 'write_file'
  nest.state.approvals = new Map()
  nest.state.approvalPosts = []
  try {
    const r = await main(['--model-label', 'm', '--tasks', path.join(FIXTURES, 'denied.json'), '--gateway', 'http://127.0.0.1:' + port, '--out', outDir, '--quiet'], { log: () => {} })
    eq(nest.state.approvalPosts, [], 'a refused call was approved')
    assert(!r.runs[0].events.some((e) => e.type === 'approval'), 'an approval was logged')
  } finally {
    nest.state.approvalFor = null
  }
})

await test('a files-space fixture lands in the File System folder, reaches the check, is not an attachment, and is cleaned up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-fsfx-'))
  const checks = path.join(FIXTURES, 'checks.mjs').replace(/\\/g, '/')
  fs.writeFileSync(path.join(dir, 'fs-fixture.json'), JSON.stringify({
    id: 'fs-fixture', prompt: '[script:write] Put 42 in out/answer.txt.', approve: 'all',
    fixtures: [{ path: 'seeded/fs-fixture.txt', content: 'x', space: 'files' }],
    requires: ['no_such_tool'],
    check: checks + '#sawFsFixture',
  }))
  const lines = []
  nest.state.fsDeletes = []
  const r = await main(['--model-label', 'm', '--tasks', dir, '--gateway', 'http://127.0.0.1:' + port, '--out', path.join(dir, 'out'), '--quiet'], { log: (s) => lines.push(s) })
  eq(r.runs[0].verdict.pass, true, r.runs[0].verdict.reason)
  assert(!nest.state.completionBodies.at(-1).messages[0].content.includes('fs-fixture.txt'), 'a files-space fixture was announced as an attachment')
  assert(nest.state.fsDeletes.includes('seeded/fs-fixture.txt'), 'the seeded file was not cleaned up')
  assert(lines.some((l) => /does not offer this account no_such_tool, so fs-fixture cannot pass/.test(l)), lines.join('\n'))
  fs.rmSync(dir, { recursive: true, force: true })
})

await test('benchmarks H4: follow-ups are sent after each final reply, in one conversation, and their tools count for discovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-followups-'))
  const checks = path.join(FIXTURES, 'checks.mjs').replace(/\\/g, '/')
  fs.writeFileSync(path.join(dir, 'drift.json'), JSON.stringify({
    id: 'drift', prompt: '[script:drift] Remember the word kestrel.', approve: 'all',
    fixtures: [{ path: 'data.txt', content: fs.readFileSync(path.join(FIXTURES, 'data.txt'), 'utf8') }],
    followUps: [{ prompt: 'Now, what is the secret in data.txt?', expectTools: ['read_file'] }],
    check: `${checks}#saysSeven`,
  }))
  const before = nest.state.completionBodies.length
  const r = await main(['--model-label', 'm', '--tasks', dir, '--gateway', `http://127.0.0.1:${port}`, '--out', path.join(dir, 'out'), '--quiet'], { log: () => {} })
  const run = r.runs[0]
  eq(run.verdict.pass, true, run.verdict.reason)
  eq(run.events.filter((e) => e.type === 'follow_up').map((e) => e.prompt), ['Now, what is the secret in data.txt?'], 'the follow-up is logged')
  const last = nest.state.completionBodies.at(-1).messages
  eq(last.filter((m) => m.role === 'user').length, 2, 'both user messages in one conversation')
  assert(last.some((m) => m.role === 'assistant' && m.content === 'Noted.'), 'the first reply was not kept before the follow-up')
  eq(new Set(nest.state.completionBodies.slice(before).map((b) => b.redstart_conversation_id)).size <= 1, true, 'one conversation id')
  eq([run.metrics.discovered, run.metrics.firstToolExpected], [null, null], 'turn 1 already had read_file, so nothing to discover; the first tool is not judged without the task\'s own expectTools')
  // --runtime cannot send them.
  const { cannotRun } = await import('./agent-bench/run.mjs')
  eq(cannotRun({ followUps: [{ prompt: 'x' }] }, { runtime: true }), 'has follow-ups, which --runtime cannot send', 'runtime')
  eq(cannotRun({ followUps: [{ prompt: 'x' }] }, { retrieval: 'off' }), null, 'retrieval off is fine')
  // The loader.
  for (const [raw, want] of [[{ followUps: 'x' }, /followUps must be an array/], [{ followUps: [{}] }, /followUps\[0\] needs a prompt/], [{ followUps: [{ prompt: 'x', expectTools: 'y' }] }, /expectTools must be an array/]]) {
    const f = path.join(dir, 'bad.json')
    fs.writeFileSync(f, JSON.stringify({ id: 'b', prompt: 'x', check: `${checks}#saysSeven`, ...raw }))
    let e = null
    try { await loadTask(f) } catch (err) { e = err }
    assert(want.test(e?.message ?? ''), `got ${e?.message}`)
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

await test('master plan 3.3: the loader refuses withhold, which went with per-turn selection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-withhold-bad-'))
  const checks = path.join(FIXTURES, 'checks.mjs').replace(/\\/g, '/')
  const f = path.join(dir, 't.json')
  fs.writeFileSync(f, JSON.stringify({ id: 'w', prompt: 'x', check: `${checks}#saysSeven`, expectTools: ['list_files'], withhold: ['list_files'] }))
  let e = null
  try { await loadTask(f) } catch (err) { e = err }
  assert(/withhold was removed with per-turn selection/.test(e?.message ?? ''), `got ${e?.message}`)
  fs.rmSync(dir, { recursive: true, force: true })
})
await test('a memory a run saves is removed after it; ones already there are warned about, not deleted', async () => {
  // 2026-11-12: p1-skip-no-invent's memory_search found an earlier run's
  // "Wrote thank-you note to school bake sale volunteers".
  nest.state.memories = [{ id: 'm-old', text: 'Someone saved this before the bench ran' }]
  nest.state.saveMemoryOnWrite = true
  const lines = []
  try {
    const r = await main(['--model-label', 'm', '--tasks', path.join(FIXTURES, 'write-answer.json'), '--gateway', `http://127.0.0.1:${port}`, '--out', outDir, '--quiet'], { log: (s) => lines.push(s) })
    eq(nest.state.memories.map((m) => m.id), ['m-old'], 'memories after the run')
    const saved = r.runs[0].events.find((e) => e.type === 'memories_saved')
    eq(saved?.texts, ['Wrote out/answer.txt'], 'the saved memory is logged')
    const { meta } = JSON.parse(fs.readFileSync(path.join(r.outDir, "summary.json"), "utf8"))
    assert(meta.warnings.some((w) => /1 saved memory \("Someone saved this/.test(w)), JSON.stringify(meta.warnings))
  } finally {
    nest.state.memories = []
    nest.state.saveMemoryOnWrite = false
  }
})

await test('a conversation an earlier, stopped bench left behind is deleted at the start; other conversations are not', async () => {
  nest.state.conversations.add('bench-compute-chart-bd2a9ff4')
  nest.state.conversations.add('my-own-chat')
  const lines = []
  try {
    await main(['--model-label', 'm', '--tasks', path.join(FIXTURES, 'write-answer.json'), '--gateway', `http://127.0.0.1:${port}`, '--out', outDir, '--quiet'], { log: (s) => lines.push(s) })
    assert(nest.state.deleted.includes('bench-compute-chart-bd2a9ff4'), 'the leftover was kept')
    assert(nest.state.conversations.has('my-own-chat'), 'a conversation the bench did not make was deleted')
    assert(lines.some((l) => /removed 1 conversation\(s\) an earlier bench left behind/.test(l)), lines.join('\n'))
  } finally {
    nest.state.conversations.delete('my-own-chat')
  }
})

await test('--arms a,b,c: one run, one folder per arm, rotated per task, each arm checked and recorded', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bench-arms-'))
  const lines = []
  const before = nest.state.completionBodies.length
  const r = await main(['--model-label', 'm', '--tasks', path.join(FIXTURES, 'write-answer.json'), '--gateway', `http://127.0.0.1:${port}`, '--out', dir, '--quiet', '--repeat', '2', '--arms', 'a,b,c'], { log: (s) => lines.push(s) })
  eq(r.arms.map((a) => [a.arm, a.runs.length, path.basename(a.outDir)]), [['a', 2, 'arm_a'], ['b', 2, 'arm_b'], ['c', 2, 'arm_c']], 'per-arm results')
  for (const a of r.arms) {
    const meta = JSON.parse(fs.readFileSync(path.join(a.outDir, 'summary.json'), 'utf8')).meta
    eq([meta.toolTextArm, meta.modelLabel], [a.arm, `m arm ${a.arm.toUpperCase()}`], 'meta names the arm')
    assert(!meta.warnings.some((w) => /another tool-text arm/.test(w)), meta.warnings.join('\n'))
    assert(a.runs.every((run) => run.events.filter((e) => e.type === 'tools_sent').every((e) => e.arm === a.arm)), `arm ${a.arm}: a turn without its arm`)
  }
  // Each run's first task request, in order: repeat 0 runs a, b, c; repeat 1 starts at b.
  const order = nest.state.completionBodies.slice(before).filter((b) => b.stream !== false && b.messages.filter((m) => m.role === 'assistant').length === 0).map((b) => b.redstart_tool_text_arm)
  eq(order, ['a', 'b', 'c', 'b', 'c', 'a'], 'rotation')
  assert(lines.some((l) => /## Arms compared/.test(l)), 'no comparison table')
  fs.rmSync(dir, { recursive: true, force: true })
})

await test('--arms on a daemon that ignores them stops before the first task', async () => {
  nest.state.ignoreArms = true
  const before = nest.state.completionBodies.length
  let err = null
  try {
    await main(['--model-label', 'm', '--tasks', path.join(FIXTURES, 'write-answer.json'), '--gateway', `http://127.0.0.1:${port}`, '--out', outDir, '--quiet', '--arms', 'a,b'], { log: () => {} })
  } catch (e) { err = e }
  nest.state.ignoreArms = false
  assert(/--arms: asked for arm a, the gateway composed arm \(none reported/.test(err?.message ?? ''), `got ${err?.message}`)
  eq(nest.state.completionBodies.slice(before).filter((b) => b.stream !== false).length, 0, 'a task ran')
})

console.log('\n-- first-run failures say what to fix --')

await test('a wrong API key: the error names the key and where to get a real one', async () => {
  process.env.REDSTART_BENCH_API_KEY = '<bench account API key>'
  let err = null
  try {
    await main(['--model-label', 'm', '--tasks', path.join(FIXTURES, 'write-answer.json'), '--gateway', `http://127.0.0.1:${port}`, '--out', outDir, '--quiet'], { log: () => {} })
  } catch (e) { err = e }
  process.env.REDSTART_BENCH_API_KEY = API_KEY
  assert(/rejected the API key \(HTTP 401\)/.test(err?.message ?? '') && /Generate key/.test(err.message), `got ${err?.message}`)
})

await nest.close()

await test('nothing listening: the error says Nest is not reachable and why that usually is', async () => {
  let err = null
  try {
    await main(['--model-label', 'm', '--tasks', path.join(FIXTURES, 'write-answer.json'), '--gateway', `http://127.0.0.1:${port}`, '--out', outDir, '--quiet'], { log: () => {} })
  } catch (e) { err = e }
  assert(/could not reach Nest at/.test(err?.message ?? '') && /model loaded/.test(err.message), `got ${err?.message}`)
})

console.log('\n-- discovery metrics (benchmarks H3) --')

// One run's log, as bench.mjs writes it: a turn, its report, the reply, its calls.
const turnEvents = (turn, { sent, content = '', calls = [] }) => [
  { type: 'turn', turn },
  ...(sent ? [{ type: 'tools_sent', turn, names: sent, retrieval: 'on' }] : []),
  { type: 'assistant', content, toolCalls: calls.map(([name, args]) => ({ name, arguments: JSON.stringify(args ?? {}) })) },
  ...calls.flatMap(([name, args, extra], i) => [
    { type: 'tool_call', id: `t${turn}-${i}`, name, arguments: JSON.stringify(args ?? {}), argsProblem: null, ...(extra ?? {}) },
    { type: 'tool_result', id: `t${turn}-${i}`, name, isError: false, text: '' },
  ]),
]

await test('found through search, then called directly: discovered by pin, after one turn', async () => {
  const events = [
    ...turnEvents(1, { sent: ['run_python', 'search_tools'], calls: [['search_tools', { query: 'documents' }]] }),
    ...turnEvents(2, { sent: ['run_python', 'search_tools', 'list_files'], calls: [['list_files']] }),
    ...turnEvents(3, { sent: ['run_python', 'search_tools', 'list_files'], content: 'There are 3.' }),
  ]
  const m = computeMetrics(events, { pass: true }, { expectTools: ['list_files'] })
  eq([m.searchCalls, m.discovered, m.discoveryPath, m.turnsToDiscovery, m.unavailableWithoutSearch], [1, true, 'pin', 1, false], 'search, found, path, turns, claim')
  eq([m.firstTool, m.firstToolExpected, m.recovered], ['search_tools', false, true], 'a search first is a wrong first tool that recovers')
})

await test('through call_tool: the path, the target, and its bad arguments are counted', async () => {
  const events = [
    ...turnEvents(1, { sent: ['search_tools', 'describe_tool', 'call_tool'], calls: [['describe_tool', { name: 'list_files' }]] }),
    ...turnEvents(2, { sent: ['search_tools', 'describe_tool', 'call_tool'], calls: [
      ['call_tool', { name: 'list_files', arguments: { folder: 1 } }, { innerArgsProblem: 'folder: expected string' }],
      ['call_tool', { name: 'list_files', arguments: {} }],
    ] }),
  ]
  const m = computeMetrics(events, { pass: true }, { expectTools: ['list_files'] })
  eq([m.describeCalls, m.callToolCalls, m.callToolBadArgs, m.discovered, m.discoveryPath, m.turnsToDiscovery], [1, 2, 1, true, 'call_tool', 1], 'counts and path')
})

await test('nothing to discover when turn 1 had the tool; not judged without expectTools or a report', async () => {
  const had = computeMetrics(turnEvents(1, { sent: ['list_files'], calls: [['list_files']] }), { pass: true }, { expectTools: ['list_files'] })
  eq([had.discovered, had.recovered, had.firstToolExpected], [null, null, true], 'turn 1 had it')
  const noExpect = computeMetrics(turnEvents(1, { sent: ['a'], calls: [['a']] }), { pass: true }, {})
  eq(noExpect.discovered, null, 'no expectTools')
  const noReport = computeMetrics(turnEvents(1, { calls: [['a']] }), { pass: true }, { expectTools: ['b'] })
  eq(noReport.discovered, null, 'no report (an older Nest, or --runtime)')
  const missed = computeMetrics(turnEvents(1, { sent: ['a'], content: 'Done.', calls: [['a']] }), { pass: false }, { expectTools: ['b'] })
  eq([missed.discovered, missed.discoveryPath, missed.turnsToDiscovery], [false, null, null], 'there to find, not found')
})

await test('said unavailable without searching: counted before a search, not in the same reply as one, not after', async () => {
  const claim = "I don't have a tool for listing documents."
  const before = computeMetrics(turnEvents(1, { sent: ['a'], content: claim }), { pass: false }, {})
  eq(before.unavailableWithoutSearch, true, 'a bare claim')
  const same = computeMetrics(turnEvents(1, { sent: ['a', 'search_tools'], content: claim, calls: [['search_tools', { query: 'documents' }]] }), { pass: false }, {})
  eq(same.unavailableWithoutSearch, false, 'the claim came with a search')
  const after = computeMetrics([
    ...turnEvents(1, { sent: ['a', 'search_tools'], calls: [['search_tools', { query: 'documents' }]] }),
    ...turnEvents(2, { sent: ['a', 'search_tools'], content: claim }),
  ], { pass: false }, {})
  eq(after.unavailableWithoutSearch, false, 'it searched first')
})

await test('the unavailable phrases: tools and abilities, never a missing file', async () => {
  const yes = [
    "I don't have a tool for that.",
    'I do not have access to the internet.',
    "I can't run code here.",
    'I’m unable to execute Python in this conversation.',
    'Unfortunately the tool you need is not available to me.',
    'There is no tool available for listing documents.',
    'I cannot use tools to do this.',
    "That function isn't available in this session.",
  ]
  const no = [
    'returns.csv is not available, so I skipped step 2.',
    "I can't find a file called report_apr.txt in the workspace.",
    'The file does not exist.',
    'I ran the code and the total is 4,011.',
    'There are no documents that mention flights.',
    '',
  ]
  const { saysUnavailable } = await import('./agent-bench/lib/metrics.mjs')
  for (const s of yes) assert(saysUnavailable(s), `missed: ${s}`)
  for (const s of no) assert(!saysUnavailable(s), `false positive: ${s}`)
})

await test('File System first: judged on workspace-fixture tasks only, from the capability map', async () => {
  const { FILE_SYSTEM_TOOLS } = await import('./agent-bench/lib/metrics.mjs')
  assert(FILE_SYSTEM_TOOLS.has('search_files') && FILE_SYSTEM_TOOLS.has('delete_file') && !FILE_SYSTEM_TOOLS.has('read_file') && !FILE_SYSTEM_TOOLS.has('list_files'), [...FILE_SYSTEM_TOOLS].join(','))
  const ws = { fixtures: [{ path: 'sales.csv', content: '', space: 'workspace' }] }
  eq(computeMetrics(turnEvents(1, { sent: ['a'], calls: [['search_files']] }), { pass: false }, ws).fsFirst, true, 'a File System tool first')
  eq(computeMetrics(turnEvents(1, { sent: ['a'], calls: [['read_file']] }), { pass: true }, ws).fsFirst, false, 'read_file first')
  eq(computeMetrics(turnEvents(1, { sent: ['a'], calls: [['run_python']] }), { pass: true }, ws).fsFirst, false, 'run_python first')
  eq(computeMetrics(turnEvents(1, { sent: ['a'], calls: [['search_files']] }), { pass: true }, { fixtures: [{ path: 'x', content: '', space: 'files' }] }).fsFirst, null, 'a files-space fixture is not an attachment')
})

await test('callToolArgsProblem: the named tool\'s schema, and unreadable or unknown calls', async () => {
  const { callToolArgsProblem } = await import('./agent-bench/lib/bench.mjs')
  const byName = new Map(TOOLS.map((t) => [t.name, t]))
  eq(callToolArgsProblem(JSON.stringify({ name: 'read_file', arguments: { path: 'a' } }), byName), null, 'valid')
  assert(callToolArgsProblem(JSON.stringify({ name: 'read_file', arguments: {} }), byName), 'a missing required key passed')
  assert(/unknown tool/.test(callToolArgsProblem(JSON.stringify({ name: 'nope' }), byName)), 'an unknown tool passed')
  assert(callToolArgsProblem('{', byName), 'unreadable arguments passed')
})

await test('the summary totals discovery, and an old runs.jsonl re-summarizes with zeros', async () => {
  const { retrievalSummary } = await import('./agent-bench/lib/metrics.mjs')
  const s = retrievalSummary([
    { discovered: true, discoveryPath: 'pin', turnsToDiscovery: 1, searchCalls: 1 },
    { discovered: false, unavailableWithoutSearch: true, searchCalls: 0 },
    { firstTool: 'x' },
  ])
  eq([s.discovered, s.discoveryJudged, s.discoveredByPin, s.turnsToDiscovery, s.searchCalls, s.unavailableWithoutSearch], [1, 2, 1, 1, 1, 1], 'totals')
})

await test('trained habits: each is counted from the log, and none on a clean run', async () => {
  const { misuseOf, misuseSummary } = await import('./agent-bench/lib/misuse.mjs')
  const call = (name, args = {}) => ({ type: 'tool_call', name, arguments: JSON.stringify(args) })
  const err = (name, text) => ({ type: 'tool_result', name, isError: true, text })
  const bad = misuseOf([
    { type: 'tools_sent', names: ['ask_user', 'use_skill', 'run_python', 'read_file', 'memory_search'] },
    call('memory_search', { query: 'discount' }), call('web_search', { query: 'our rate' }),
    call('run_python'), err('run_python', 'OSError: [Errno 138] emscripten does not support processes'),
    call('read_file', { path: 'a.mjs' }), err('read_file', 'Failed to read document: Unsupported file type ".mjs"'),
    call('use_skill', { name: 'ask_user' }),
    call('read_file', { path: 'a.txt' }), err('read_file', 'Error: there is no tool named "read_file" here, so nothing was run. To read a file here, use read_file.'),
    call('read_file', { path: 'a.txt' }), err('read_file', 'Error: Unknown tool: read_file'),
    { type: 'end', finalText: 'I need two things.\n\n**What is your hourly rate?**' },
  ])
  eq(bad, { proseAsk: true, lookups: 2, subprocess: 1, unsupportedRead: 1, skillAsTool: 1, unknownTool: 2, repeatedAfterError: 1 }, 'every habit')
  // Asking through the tool, then a closing question, is not a prose ask;
  // use_skill with a real skill name is not a mix-up.
  const ok = misuseOf([
    { type: 'tools_sent', names: ['ask_user', 'use_skill'] }, call('ask_user', { question: 'Which?' }), call('use_skill', { name: 'weekly-report' }),
    { type: 'end', finalText: 'Done. Anything else?' },
  ])
  eq(ok, { proseAsk: false, lookups: 0, subprocess: 0, unsupportedRead: 0, skillAsTool: 0, unknownTool: 0, repeatedAfterError: 0 }, 'a clean run')
  // The same call again after a SUCCESS is not a repeat after an error, and a
  // changed retry after a failure is what the teaching is for.
  const retried = misuseOf([
    call('run_python', { code: 'x' }), { type: 'tool_result', name: 'run_python', isError: false, text: 'ok' }, call('run_python', { code: 'x' }),
    call('read_file', { path: 'a.png' }), err('read_file', 'Failed'), call('view_image', { path: 'a.png' }),
  ])
  eq(retried.repeatedAfterError, 0, 'a repeat after success, and a changed retry, are not counted')
  // call_tool's inner name counts like a direct call.
  eq(misuseOf([call('call_tool', { name: 'web_fetch', arguments: { url: 'x' } })]).lookups, 1, 'through call_tool')
  eq(misuseSummary([{ misuse: bad }, { misuse: ok }, {}]), { proseAskRuns: 1, lookups: 2, subprocess: 1, unsupportedRead: 1, skillAsTool: 1, unknownTool: 2, repeatedAfterError: 1 }, 'totals; an old row counts 0')
})

fs.rmSync(outDir, { recursive: true, force: true })

const passed = results.filter((r) => r.pass).length
console.log(`\n${passed}/${results.length} passed\n`)
if (passed !== results.length) process.exit(1)
