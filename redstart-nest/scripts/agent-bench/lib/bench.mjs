// =============================================================================
// Agent bench — the Node host of the loop core
// =============================================================================
// Agent-runtime plan Phase 0.2 (D1's second host). Runs shared/agent-core's
// loop against a running Nest, one task at a time, with ports built the way
// chat-ui builds its own so the numbers describe what a chat user gets:
//
//   model.streamTurn   POST /v1/chat/completions through the gateway (real
//                      system prompt, bans, tool retrieval), read with the
//                      core's readChatStream; thinking off, reasoning sent
//                      back, as chat-ui's defaults are
//   tools.execute      MCP tools/call with the run's conversation id, result
//                      formatted by the core as chat-ui formats it; argument
//                      errors thrown with chat-ui's messages
//   gate.approve       the task's `approve` policy, decided without asking
//   ask.user           ask_user answered from the task's `answers`
//                      (lib/ask.mjs); no match is a dismissal. Logged as the
//                      tool_call/tool_result pair it is, so the metrics count
//                      it and checks see it (checks/lib.mjs asked())
//   plan               update_plan kept in memory for the run, logged as
//                      calls; the completion check per --plan (full: on,
//                      tool: off, off: no port and no tool)
//   limit.askContinue  "no": reaching maxTurns ends the run, recorded
//   steering           never
//   fallbackParser     on, chat-ui's default patterns, Nest's tool names
//
// Each run gets a fresh conversation (so a fresh workspace), its fixtures
// uploaded first, and an event log the metrics are computed from.
// =============================================================================

import * as crypto from 'node:crypto'
import { runAgentLoop } from '../../../../shared/agent-core/loop.mjs'
import { readChatStream } from '../../../../shared/agent-core/chat-stream.mjs'
import { wireSafeToolCalls, MAX_TOOL_CALLS_PER_REPLY, DENIED_RESULT, CUT_OFF_ARGS_HINT } from '../../../../shared/agent-core/tool-calls.mjs'
import { attachmentNote } from '../../../../shared/agent-core/attachment-note.mjs'
import { formatAskAnswer } from '../../../../shared/agent-core/ask-user.mjs'
import { callToolTarget } from '../../../../shared/agent-core/approval.mjs'
import { NUDGE_PREFIX, formatPlanResult, openSteps } from '../../../../shared/agent-core/update-plan.mjs'
import { argumentProblem, computeMetrics, FILE_SYSTEM_TOOLS } from './metrics.mjs'
import { answerFromTask } from './ask.mjs'
import { META_CLASS_KEY, FS_SPACE, FS_SNAPSHOT_SKIP } from './nest-client.mjs'
import { runViaRuntime } from './runtime.mjs'
import { LOOKUP_TOOLS } from '../../../../shared/agent-core/lookup.mjs'

export const DEFAULT_PARSER_PATTERNS = ['braces', 'xml', 'fn', 'json']
// --text-asks answer: at most this many questions in reply text get answered.
export const MAX_TEXT_ASKS = 2
// What the "user" says to a question in text the task has no answer for.
export const TEXT_ASK_NO_ANSWER = "I don't know. Use your best judgement and say what you assumed."

/** What the "user" replies to a question asked in reply text (--text-asks answer). */
export function formatTextAskReply(answer) {
  return answer ? formatAskAnswer(answer).replace(/^The user (answered|chose): /, '') : TEXT_ASK_NO_ANSWER
}

/** Does a reply end by asking the user something? (its last line has a "?") */
// The core's test (shared/agent-core/update-plan.mjs), so the bench and the
// loop's completion check agree on what a question looks like.
import { endsInQuestion } from '../../../../shared/agent-core/update-plan.mjs'
export { endsInQuestion }
const MAX_LOGGED_RESULT_CHARS = 4000
// Where the documents space keeps every conversation's workspace.
const CHATS_DIR = 'chats'

/** MCP tools → the OpenAI tool list chat-ui sends. */
export function toLlmTools(mcpTools) {
  return mcpTools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema ?? { type: 'object', properties: {}, required: [] },
    },
  }))
}

/** The task's approval policy as a decision for one tool. */
export function approves(policy, toolName, toolClass) {
  if (policy === 'all') return true
  if (policy === 'reads') return toolClass === 'read'
  return Array.isArray(policy) && policy.includes(toolName)
}

/** Loop messages → the wire shape ChatService sends (undefined fields dropped). */
function toWire(messages) {
  return messages.map((m) => {
    const out = { role: m.role, content: m.content ?? '' }
    // As chat-ui's ChatService does: a malformed earlier call goes as "{}",
    // or llama-server refuses the whole request (wireSafeToolCalls).
    if (m.tool_calls) out.tool_calls = wireSafeToolCalls(m.tool_calls)
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id
    if (m.reasoning_content) out.reasoning_content = m.reasoning_content
    return out
  })
}

/** chat-ui's parseToolArguments, message for message. */
function parseArgs(text) {
  const trimmed = (text ?? '').trim()
  if (trimmed === '') return {}
  let parsed
  try {
    parsed = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Tool arguments must be an object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}`)
    }
  } catch (err) {
    const hint = trimmed.startsWith('{') && err instanceof SyntaxError ? ` ${CUT_OFF_ARGS_HINT}` : ''
    throw new Error(`Failed to parse tool arguments as JSON: ${err.message}.${hint}`)
  }
  return parsed
}

/**
 * The most tokens one reply may generate. A model that falls into a loop
 * otherwise runs until the context is full: Qwen3-4B produced 12k tokens on
 * one compute-chart turn (2026-11-11). Across all 664 real turns saved that
 * day the longest reply was 1,308 tokens (median 82, p99 800), so 4,096
 * leaves three times that and still stops a loop early. Thinking counts
 * reasoning against the same budget, hence the larger default. --max-tokens
 * overrides both.
 *
 * Bench only, on purpose: a chat user's own max_tokens setting governs their
 * replies, and since c8ba6b0 their Stop button really stops the model.
 *
 * @param {{ maxTokens?: number, thinking?: boolean }} opts
 */
export function maxReplyTokens(opts) {
  if (opts.maxTokens !== undefined) return opts.maxTokens
  return opts.thinking ? 16384 : 4096
}

/**
 * The prompt as the model receives it: the task's words, then the note
 * chat-ui appends to a message whose attachments it saved to the workspace.
 * The note comes from the core (attachment-note.mjs), the builder chat-ui's
 * utils/workspace-upload.ts also uses, so a fixture task is exactly as hard
 * as attaching the files in the chat.
 *
 * @param {{ prompt: string, fixtures: Array<{ path: string }> }} task
 * @param {{ conversationId: string, hasTool: (name: string) => boolean }} ctx
 */
export function userMessage(task, ctx) {
  // Only workspace fixtures are attachments; a files-space one is named by the prompt.
  // The File System names from tool-metadata, in its order, as chat-ui takes
  // them from tools/list (master plan Phase 3.1).
  const note = attachmentNote({ saved: task.fixtures.filter((f) => f.space !== 'files').map((f) => f.path), fileSystemTools: [...FILE_SYSTEM_TOOLS], ...ctx })
  return note ? `${task.prompt}\n\n${note}` : task.prompt
}

// The documents-relative paths a tool result names: the Phase 2 [file: ...]
// line and create_document's older [FILE: ...] marker.
const FILE_LINE_RES = [/^\[file: ([^,\]]+), [^\]]*\]$/, /^\[FILE: ([^\]]+)\]$/]

/** @param {string} text */
export function filePathsIn(text) {
  const out = []
  // split on LF; trim() below drops a CR
  for (const line of (text ?? '').split('\n')) {
    for (const re of FILE_LINE_RES) {
      const m = re.exec(line.trim())
      if (m) out.push(m[1].trim())
    }
  }
  return out
}

/**
 * The gateway's retrieval report (redstart_retrieval_report, connector
 * contract §2) off a completions response: the tools sent, whether retrieval
 * removed any, and whether it ran. Null when the headers are absent (a Nest
 * from before the report).
 *
 * @param {{ get(name: string): string | null } | undefined} headers
 * Since benchmarks H1 also `config`, the settings retrieval ran with
 * (x-redstart-retrieval-config: `mode=catalog` since master plan 3.3, or
 * `off`); null from an older Nest. The per-tool origins and would-add
 * headers went with per-turn selection (3.3).
 *
 * @returns {{ names: string[], filtered: boolean, retrieval: 'on' | 'off' | null, config: string | null, arm: string | null } | null}
 */
export function toolsSentReport(headers) {
  const sent = headers?.get?.('x-redstart-tools-sent')
  if (sent == null) return null
  const state = headers.get('x-redstart-retrieval')
  return {
    names: sent.split(',').filter(Boolean).map((n) => decodeURIComponent(n)),
    filtered: headers.get('x-redstart-tools-filtered') === '1',
    retrieval: state === 'on' || state === 'off' ? state : null,
    config: headers.get('x-redstart-retrieval-config') ?? null,
    // The tool-text arm the gateway composed with (--arms); null from an older Nest.
    arm: headers.get('x-redstart-tool-text-arm') ?? null,
  }
}

/**
 * `--expect-retrieval mode=catalog` as { mode: 'catalog' }. The keys are
 * x-redstart-retrieval-config's.
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseExpectRetrieval(text) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const part of String(text).split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^([A-Za-z]+)=(\S+)$/.exec(part)
    if (!m) throw new Error(`--expect-retrieval: "${part}" is not key=value`)
    if (!RETRIEVAL_CONFIG_KEYS.includes(m[1])) throw new Error(`--expect-retrieval: unknown setting "${m[1]}" (one of ${RETRIEVAL_CONFIG_KEYS.join(', ')})`)
    out[m[1]] = m[2]
  }
  if (Object.keys(out).length === 0) throw new Error('--expect-retrieval needs at least one key=value')
  return out
}

/** The keys of x-redstart-retrieval-config (tool-filter.mjs retrievalConfigSummary). */
export const RETRIEVAL_CONFIG_KEYS = ['mode']

/**
 * Why the settings Nest reported are not the ones expected, or null when
 * they match. Benchmarks H1: most variants are Nest settings changed by hand
 * between runs, and a forgotten change costs a whole run.
 *
 * @param {Record<string, string>} expected
 * @param {string | null} config  x-redstart-retrieval-config
 * @returns {string | null}
 */
export function retrievalConfigMismatch(expected, config) {
  if (config == null) return 'Nest did not report its retrieval settings (a Nest from before x-redstart-retrieval-config?)'
  if (config === 'off') return 'retrieval did not run on the probe request: is Nest → Tools → Tool retrieval on?'
  const actual = Object.fromEntries(config.split(';').map((kv) => kv.split('=')))
  const wrong = Object.entries(expected).filter(([k, v]) => actual[k] !== v).map(([k, v]) => `${k} is ${actual[k] ?? 'missing'}, expected ${v}`)
  return wrong.length ? `Nest's retrieval settings differ: ${wrong.join('; ')} (reported: ${config})` : null
}

/**
 * One request with every tool, to read the settings retrieval runs with
 * before any task does. max_tokens 1: nothing is generated to speak of, and
 * nothing is stored (the conversation id is the probe's own).
 *
 * @param {{ completion(body: object, signal?: AbortSignal): Promise<Response> }} nest
 * @param {any[]} llmTools
 * @returns {Promise<string | null>}
 */
export async function probeRetrievalConfig(nest, llmTools) {
  const res = await nest.completion({
    messages: [{ role: 'user', content: 'Hello.' }],
    tools: llmTools.length > 0 ? llmTools : undefined,
    stream: false,
    max_tokens: 1,
    redstart_retrieval_report: true,
    // As a task request with --retrieval server asks (master plan Phase 1).
    redstart_retrieval: true,
    redstart_conversation_id: `bench-probe-${crypto.randomBytes(4).toString('hex')}`,
  })
  await res.text().catch(() => '')
  return toolsSentReport(res.headers)?.config ?? null
}

/**
 * What is wrong with the arguments a call_tool call passes on, or null: the
 * named tool's schema (the catalog's, which is what describe_tool returns)
 * against `arguments`. An unreadable call or a tool not in the catalog is a
 * problem too, since the call cannot have worked.
 *
 * @param {string} argumentsText  call_tool's own arguments, as sent
 * @param {Map<string, { inputSchema?: object }>} toolsByName
 * @returns {string | null}
 */
export function callToolArgsProblem(argumentsText, toolsByName) {
  let outer
  try { outer = JSON.parse(argumentsText) } catch { return 'call_tool arguments are not JSON' }
  if (typeof outer?.name !== 'string') return 'no tool name'
  const target = toolsByName.get(outer.name)
  if (!target) return `unknown tool ${outer.name}`
  return argumentProblem(JSON.stringify(outer.arguments ?? {}), target.inputSchema)
}

export const clip = (s) => (typeof s === 'string' && s.length > MAX_LOGGED_RESULT_CHARS
  ? `${s.slice(0, MAX_LOGGED_RESULT_CHARS)}… [${s.length - MAX_LOGGED_RESULT_CHARS} more chars]`
  : s)

/**
 * Run one task once.
 *
 * @param {Awaited<ReturnType<import('./nest-client.mjs').connectNest>>} nest
 * @param {Awaited<ReturnType<import('./task-file.mjs').loadTask>>} task
 * @param {{ mcpTools: any[], thinking?: boolean, temperature?: number, model?: string, maxTokens?: number,
 *           keep?: boolean, now?: () => number, runIndex?: number }} opts
 */
export async function runTask(nest, task, opts) {
  const now = opts.now ?? Date.now
  const events = []
  const log = (e) => events.push({ t: now(), ...e })

  const toolsByName = new Map(opts.mcpTools.map((t) => [t.name, t]))
  const llmTools = toLlmTools(opts.mcpTools)
  const conversationId = `bench-${task.id}-${crypto.randomBytes(4).toString('hex')}`

  log({ type: 'start', taskId: task.id, conversationId, tools: llmTools.length })
  let finalText = ''
  let error = null
  /** A setup or read-back call that failed: the run says so and the bench goes on. */
  let benchError = null
  let workspace = {}
  /** documents-relative path → text, for files the run made outside its workspace */
  const createdFiles = {}
  /** Paths the cleanup has already sent to the trash, so none goes twice. */
  const removedPaths = new Set()
  /** @type {Map<string, string> | null} the File System folder before the run */
  let fsBefore = null
  /** @type {{ created: string[], modified: string[] } | null} */
  let fileSystemWrites = null
  /** @type {string[] | null} the File System folder's paths when the run ended, for checks */
  let fileSystemAfter = null
  /** @type {Map<string, string> | null} the documents folder (conversations aside) before the run */
  let docsBefore = null
  /** @type {Set<string> | null} the ids of the account's memories before the run */
  let memoriesBefore = null

  try {
    // Before the conversation exists, so nothing this run does is in it.
    memoriesBefore = await nest.listMemories?.().then((ms) => new Set(ms.map((m) => m.id))).catch(() => null) ?? null
    await nest.createConversation(conversationId, `agent-bench ${task.id}`)
    // The File System tools write to the account's own folder (FS_SPACE,
    // space), which no conversation owns. Snapshot it so what this run adds
    // there can be removed after (see the finally below).
    fsBefore = opts.fileSystemSnapshot === false ? null : ((await nest.snapshotFiles(FS_SPACE, undefined, FS_SNAPSHOT_SKIP).catch(() => null)) || null)
    // The documents folder too, so a file that was already there is never
    // taken for one the run made (see `outside` below).
    docsBefore = (await nest.snapshotFiles('documents', undefined, [CHATS_DIR]).catch(() => null)) || null
    await nest.ensureWorkspace(conversationId)
    // Seeded after the File System snapshot above, so a files-space fixture
    // counts as the run's own and the finally below removes it like any file
    // the run made.
    for (const fx of task.fixtures) {
      if (fx.space === 'files') await nest.seedFsFile(fx.path, fx.content)
      else await nest.seedFile(conversationId, fx.path, fx.content)
    }

    if (opts.runtime) {
      // --runtime (agent-runtime 3.10): the daemon hosts the loop; see runtime.mjs.
      const r = await runViaRuntime({ nest, task, opts, log, conversationId, toolsByName })
      finalText = r.finalText
      error = r.error
    } else {
      const controller = new AbortController()
      const timer = setTimeout(() => {
        log({ type: 'limit', which: 'seconds' })
        controller.abort()
      }, task.limits.maxSeconds * 1000)

      const messages = [{ role: 'user', content: userMessage(task, { conversationId, hasTool: (n) => toolsByName.has(n) }) }]
      let turn = 0
      const planMode = opts.plan ?? 'full'
      /** @type {import('../../../../shared/agent-core/types').PlanStep[] | null} */
      let planSteps = null

      try {
        const loopParams = {
          messages,
          maxTurns: task.limits.maxTurns,
          signal: controller.signal,
          callbacks: {
            onAssistantTurnComplete: async (content, reasoning, timings, toolCalls) => {
              log({
                type: 'assistant',
                content,
                reasoningChars: reasoning?.length ?? 0,
                toolCalls: toolCalls?.map((c) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments })),
                // cache_n and prompt_ms for the retrieval metrics: a changed
                // tool list shows as a reused prefix near 0 and a long prefill.
                timings: timings ? {
                  prompt_n: timings.prompt_n, predicted_n: timings.predicted_n,
                  ...(typeof timings.cache_n === 'number' ? { cache_n: timings.cache_n } : {}),
                  ...(typeof timings.prompt_ms === 'number' ? { prompt_ms: timings.prompt_ms } : {}),
                } : undefined,
              })
              if (!toolCalls) finalText = content
              // The core runs only the first few calls of such a reply. A limit,
              // like the others: it shows in the summary's "hit a limit" count.
              if ((toolCalls?.length ?? 0) > MAX_TOOL_CALLS_PER_REPLY) log({ type: 'limit', which: 'tool-calls', asked: toolCalls.length })
            },
          },
          ports: {
            model: {
              streamTurn: async ({ acc, messages: msgs, signal }) => {
                log({ type: 'turn', turn: ++turn })
                // The core's completion check (update-plan.mjs): this turn exists
                // because the model answered with plan steps still open.
                const tail = msgs.at(-1)
                if (typeof tail?.content === 'string' && tail.content.startsWith(NUDGE_PREFIX)) log({ type: 'plan_nudge' })
                const body = {
                  messages: toWire(msgs),
                  stream: true,
                  tools: llmTools.length > 0 ? llmTools : undefined,
                  reasoning_format: 'auto',
                  chat_template_kwargs: { enable_thinking: !!opts.thinking },
                  ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
                  ...(opts.model ? { model: opts.model } : {}),
                  max_tokens: maxReplyTokens(opts),
                  // Which tools went out, as headers (tools_sent below).
                  redstart_retrieval_report: true,
                  // --retrieval off: every post-ban tool, whatever Nest is set to.
                  // server: asked for, since the bench's account-wide key names
                  // no surface and retrieval only runs on Redstart's own by
                  // default (master plan Phase 1); Nest's setting still decides.
                  redstart_retrieval: opts.retrieval !== 'off',
                }
                const res = await nest.completion(body, signal)
                const report = toolsSentReport(res.headers)
                if (report) log({ type: 'tools_sent', turn, ...report })
                await readChatStream(res, acc, { signal })
                // Hitting the cap is a limit like the turn and time limits:
                // logged, so it shows in the summary's "hit a limit" count.
                if ((acc.timings?.predicted_n ?? 0) >= body.max_tokens) log({ type: 'limit', which: 'reply-length' })
              },
            },
            tools: {
              execute: async (call) => {
                const name = call.function.name
                const tool = toolsByName.get(name)
                log({
                  type: 'tool_call',
                  id: call.id,
                  name,
                  arguments: call.function.arguments,
                  argsProblem: tool ? argumentProblem(call.function.arguments, tool.inputSchema) : 'unknown tool',
                  // call_tool (benchmarks H3): the named tool's own arguments,
                  // against the catalog schema describe_tool would return.
                  ...(name === 'call_tool' ? { innerArgsProblem: callToolArgsProblem(call.function.arguments, toolsByName) } : {}),
                })
                const started = now()
                let result
                try {
                  if (!tool) throw new Error(`Unknown tool: ${name}`)
                  result = await nest.callTool(name, parseArgs(call.function.arguments), conversationId)
                  if (result.approval) log({ type: 'approval', id: call.id, name, decided: result.approval.decided })
                } catch (err) {
                  log({ type: 'tool_result', id: call.id, name, isError: true, text: `Error: ${err.message}`, ms: now() - started })
                  throw err
                }
                const clipped = clip(result.text)
                log({ type: 'tool_result', id: call.id, name, isError: result.isError, text: clipped,
                  ...(clipped !== result.text ? { fullText: result.text } : {}), ms: now() - started })
                return result
              },
            },
            gate: {
              approve: async (call) => {
                const name = call.function.name
                // A call_tool call is decided as the tool it names (U-S6), as
                // chat-ui's card and the task runner do: "reads" must not let a
                // write through as call_tool's own class.
                let target = null
                try { target = callToolTarget(name, parseArgs(call.function.arguments)) } catch { /* call_tool itself */ }
                const decidedName = target && toolsByName.has(target.name) ? target.name : name
                const cls = toolsByName.get(decidedName)?._meta?.[META_CLASS_KEY]
                const ok = approves(task.approve, decidedName, cls)
                if (!ok) {
                  // The core answers a denial itself; record it as the call and
                  // the error result it is, so the metrics count it.
                  log({ type: 'tool_call', id: call.id, name, arguments: call.function.arguments, argsProblem: null, denied: true })
                  log({ type: 'tool_result', id: call.id, name, isError: true, denied: true, text: DENIED_RESULT, ms: 0 })
                }
                return ok
              },
            },
            ask: {
              user: async (request, _signal, call) => {
                const id = call?.id
                log({
                  type: 'tool_call', id, name: 'ask_user', arguments: call?.function.arguments,
                  argsProblem: argumentProblem(call?.function.arguments, toolsByName.get('ask_user')?.inputSchema),
                  question: request.questions[0].question, options: request.questions[0].options,
                  ...(request.questions.length > 1 ? { questions: request.questions } : {}),
                })
                const answer = answerFromTask(task.answers, request)
                log({ type: 'tool_result', id, name: 'ask_user', isError: false, dismissed: answer === null, text: formatAskAnswer(answer, request), ms: 0 })
                return answer
              },
              invalid: (call, problem) => {
                log({ type: 'tool_call', id: call.id, name: 'ask_user', arguments: call.function.arguments, argsProblem: problem })
                log({ type: 'tool_result', id: call.id, name: 'ask_user', isError: true, text: problem, ms: 0 })
              },
            },
            // update_plan (plan §4, 1.2): the plan lives in the run, nothing is
            // stored. --plan tool keeps the tool and drops the completion check;
            // --plan off has no port (and Nest was not asked for the tool).
            ...(planMode === 'off' ? {} : {
              plan: {
                get: () => planSteps,
                save: (steps, call) => {
                  planSteps = steps
                  log({ type: 'tool_call', id: call?.id, name: 'update_plan', arguments: call?.function.arguments,
                    argsProblem: argumentProblem(call?.function.arguments, toolsByName.get('update_plan')?.inputSchema) })
                  log({ type: 'tool_result', id: call?.id, name: 'update_plan', isError: false, text: formatPlanResult(steps), steps, ms: 0 })
                },
                invalid: (call, problem) => {
                  log({ type: 'tool_call', id: call.id, name: 'update_plan', arguments: call.function.arguments, argsProblem: problem })
                  log({ type: 'tool_result', id: call.id, name: 'update_plan', isError: true, text: problem, ms: 0 })
                },
                completionCheck: planMode === 'full',
              },
            }),
            limit: {
              // A stuck run (level 3) stops here too, as a background task
              // does; its firing is already logged by onRecovery.
              askContinue: async (_s, reason) => {
                if (reason?.kind !== 'stuck') log({ type: 'limit', which: 'turns' })
                return false
              },
            },
            // Run state (agent-memory plan Phase 1), as chat-ui runs it;
            // --run-state off for the before row (D9). Classes from the
            // tools/list _meta, as chat-ui reads them.
            ...(opts.runState === 'off' ? {} : {
              runState: {
                classOf: (name) => toolsByName.get(name)?._meta?.[META_CLASS_KEY] ?? null,
                lookupTools: LOOKUP_TOOLS.filter((name) => toolsByName.has(name)),
                onRecovery: (r) => log({ type: 'stuck', detector: r.detector, level: r.level, evidence: r.evidence }),
              },
            }),
            steering: { pending: () => false },
            fallbackParser: () => ({
              patterns: DEFAULT_PARSER_PATTERNS,
              availableTools: opts.mcpTools.map((t) => ({ name: t.name })),
            }),
          },
        }
        // --text-asks answer: a reply that ends in a question to the user is
        // answered like a chat user would, from the task's `answers`, and the
        // run goes on. Off by default (it ends the run, as before). The probe
        // (probe-ask.mjs, 2026-11-11) found the 35B asks this way, not through
        // ask_user, whenever the user invites questions.
        const answerTextAsks = async () => {
          for (let round = 0; opts.textAsks === 'answer' && round < MAX_TEXT_ASKS && !controller.signal.aborted; round++) {
            if (!endsInQuestion(finalText)) break
            const answer = answerFromTask(task.answers, { question: finalText })
            const reply = formatTextAskReply(answer)
            log({ type: 'text_ask', question: finalText.slice(-400), answered: !!answer, reply })
            messages.push({ role: 'assistant', content: finalText }, { role: 'user', content: reply })
            finalText = ''
            await runAgentLoop(loopParams)
          }
        }
        await runAgentLoop(loopParams)
        await answerTextAsks()
        // Follow-ups (benchmarks H4): the next user message, after the final
        // reply, as a chat user would send it. A time limit ends them too.
        for (const [index, fu] of (task.followUps ?? []).entries()) {
          if (controller.signal.aborted) break
          log({ type: 'follow_up', index, prompt: fu.prompt })
          messages.push({ role: 'assistant', content: finalText }, { role: 'user', content: fu.prompt })
          finalText = ''
          await runAgentLoop(loopParams)
          await answerTextAsks()
        }
      } catch (err) {
        error = err.message
        log({ type: 'error', message: err.message })
      } finally {
        clearTimeout(timer)
        // Whether the model closed its plan (a metric, never a pass criterion).
        if (planSteps) log({ type: 'plan_final', steps: planSteps.length, open: openSteps(planSteps).length })
      }

    }

    workspace = await nest.readWorkspace(conversationId)

    // Files the run created OUTSIDE its workspace: create_document writes to
    // the account's documents root, not chats/<id>/. Named by the results'
    // file lines, read back for the check, and removed below like the
    // conversation, so one run's output is never another run's input.
    //
    // A file line is not proof the run made the file. search_documents puts
    // one under every passage it cites, so on 2026-11-11 a run that searched
    // was credited with the owner's own sum-of-odds-py.py, and the cleanup
    // below moved it to the trash. So: only a path that was NOT in the
    // documents folder before the run, and never another conversation's.
    // With no snapshot (folder too big, or the listing failed) nothing can be
    // told apart, so nothing is claimed and nothing is removed.
    const named = new Set()
    for (const e of events) {
      if (e.type !== 'tool_result') continue
      for (const p of filePathsIn(e.fullText ?? e.text)) if (!p.startsWith(`${CHATS_DIR}/`)) named.add(p)
    }
    if (docsBefore) {
      for (const p of named) {
        if (docsBefore.has(p)) continue
        const text = await nest.readDocument(p).catch(() => null)
        if (text !== null) createdFiles[p] = text
      }
    } else if (named.size > 0) {
      log({ type: 'documents_not_checked', named: [...named].sort() })
    }
  } catch (err) {
    // A call to Nest outside the model's turns failed or timed out (each one
    // has a deadline: nest-client.mjs). Until 2026-11-11 this escaped and
    // ended the whole bench with a bare "fetch failed"; now it fails only
    // this run, naming the call.
    benchError = err instanceof Error ? err.message : String(err)
    log({ type: 'bench_error', message: benchError })
  } finally {
    // Files the run wrote with the File System tools. Before 2026-11-11 they
    // outlived the run: a 4B run left an inventory.csv there, the 35B's
    // p1-stop-and-report later found it with read_file, invented a supplier
    // email next to it, and spent its turns reconciling the two. New files
    // go to the account's trash (recoverable). A file that already existed
    // and changed cannot be put back; it is recorded, and run.mjs warns.
    if (fsBefore) {
      const after = (await nest.snapshotFiles(FS_SPACE, undefined, FS_SNAPSHOT_SKIP).catch(() => null)) || null
      if (after) {
        fileSystemAfter = [...after.keys()].sort()
        const created = [...after.keys()].filter((p) => !fsBefore.has(p)).sort()
        const modified = [...after.keys()].filter((p) => fsBefore.has(p) && fsBefore.get(p) !== after.get(p)).sort()
        fileSystemWrites = { created, modified }
        if (created.length || modified.length) log({ type: 'file_system_writes', created, modified, removed: !opts.keep })
        if (!opts.keep) {
          for (const p of created) {
            await nest.deleteFile(FS_SPACE, p).catch(() => {})
            removedPaths.add(p)
          }
        }
      }
    }
    // Memories the run saved (memory_save). Every later run is shown the
    // account's memories, so one left behind changes the next task: on
    // 2026-11-12 p1-skip-no-invent found an earlier run's "Wrote thank-you
    // note to school bake sale volunteers". Deleted even with --keep: they
    // are in the log, and keeping them taints every run after.
    if (memoriesBefore) {
      const after = await nest.listMemories().catch(() => null)
      const saved = (after ?? []).filter((m) => !memoriesBefore.has(m.id))
      if (saved.length) {
        log({ type: 'memories_saved', texts: saved.map((m) => clip(m.text)) })
        for (const m of saved) await nest.deleteMemory(m.id).catch(() => {})
      }
    }
    if (!opts.keep) {
      // The File System cleanup above may already have taken them: since
      // 2026-12-03 both are the same folder (unified-files D1).
      for (const p of Object.keys(createdFiles)) if (!removedPaths.has(p)) await nest.deleteDocument(p).catch(() => {})
      await nest.deleteConversation(conversationId).catch(() => {})
    }
  }

  log({ type: 'end', finalText })

  let verdict
  if (benchError) {
    error = error ?? benchError
    verdict = { pass: false, reason: `the bench could not run this task: ${benchError}` }
  } else try {
    verdict = await task.check(finalText, workspace, events, { createdFiles, conversationId, fileSystemAfter })
    if (!verdict || typeof verdict.pass !== 'boolean') {
      verdict = { pass: false, reason: `check ${task.checkName} returned no { pass, reason }` }
    }
  } catch (err) {
    verdict = { pass: false, reason: `check threw: ${err.message}` }
  }

  return {
    taskId: task.id,
    group: task.group,
    phase: task.phase,
    run: opts.runIndex ?? 0,
    conversationId,
    verdict,
    error,
    metrics: computeMetrics(events, verdict, task),
    finalText,
    workspaceFiles: Object.keys(workspace).sort(),
    createdFiles: Object.keys(createdFiles).sort(),
    fileSystemWrites,
    events,
  }
}
