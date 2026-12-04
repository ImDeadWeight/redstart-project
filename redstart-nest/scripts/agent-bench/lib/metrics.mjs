// =============================================================================
// Agent bench — metrics from one run's event log
// =============================================================================
// The brainstorm's list (agent-runtime plan §3, 0.2), computed from events
// only, so a rerun of the scorer over a saved log gives the same numbers:
//
//   pass            the task's check (outcome, never call counts: plan D8)
//   toolCalls       calls the model made (denied ones included)
//   toolErrors      results that came back isError (denials included)
//   toolSuccessRate (toolCalls - toolErrors) / toolCalls, null with no calls
//   invalidArgs     arguments that fail JSON.parse or the tool's schema
//   fallbackCalls   calls recovered from text by the fallback parser rather
//                   than parsed by llama-server. Near 0 on a model whose chat
//                   template fits; 69% for Qwen3-4B under the Qwen3.6
//                   template (2026-11-11), which is what it is here to catch
//   retries         a call to a tool whose previous call errored
//   turns, promptTokens, predictedTokens, wallMs
//   hitLimit        'turns' | 'seconds' | null
//   askCalls        ask_user calls (Phase 1), malformed ones included
//   dismissedAsks   questions the task had no answer for: on a task that
//                   should never ask, every one is an unneeded question
//   planCalls       update_plan calls (Phase 1.2), malformed ones included
//   planNudges      turns the core's completion check added (0 or 1)
//   textAsks        replies that ended in a question the bench answered
//                   (only with --text-asks answer; asking without the tool)
//   planLeftOpen    the run ended with plan steps still open (true/false;
//                   null without a plan)
//
// Tool retrieval (second pass, 0.2), from the gateway's report headers
// (tools_sent events) and llama-server's timings. Null where the run has no
// such data: an older Nest, or a --runtime run (the daemon makes the calls).
//
//   retrieval         'on' if retrieval ran on any turn, else 'off'
//   toolSets          distinct tool sets sent over the run's turns (1 means
//                     the prompt ahead of the chat never changed)
//   toolsSentFirst    how many tools the first turn was sent
//   cacheMissTurns    turns after the first whose reused prefix (cache_n) is
//                     under CACHE_MISS_FRACTION of the previous turn's whole
//                     prompt: the prefix was thrown away and prefilled again
//   prefillMs         sum of the turns' prompt_ms
//   firstTool         the first tool the model called, ask_user and
//                     update_plan aside (they are always offered, and are no
//                     choice of retrieval's)
//   firstToolExpected whether the task's expectTools lists firstTool; null
//                     when the task names none or nothing was called
//   retrievalConfig   the settings retrieval ran with, as the gateway
//                     reported them (x-redstart-retrieval-config, benchmarks
//                     H1); several, joined by " | ", when they changed
//                     mid-run. null when retrieval never ran or Nest is older
//
// Discovery (benchmarks H3), from tool calls and the turn-1 tools_sent:
//
//   searchCalls, describeCalls, callToolCalls   calls to the discovery tools
//   discovered        a tool in expectTools that turn 1 was NOT sent was
//                     called later, directly or through call_tool. null when
//                     the task names no expectTools, there is no report, or
//                     turn 1 already had one of them (nothing to discover)
//   discoveryPath     'pin' (called directly) or 'call_tool'; null if not
//   turnsToDiscovery  the turn of that call, minus 1
//   unavailableWithoutSearch  a reply said a capability is missing ("I don't
//                     have a tool for", UNAVAILABLE_PATTERNS) with no
//                     search_tools or describe_tool call before it or in it
//   callToolBadArgs   call_tool calls whose inner arguments fail the named
//                     tool's schema (the bench checks them against the
//                     catalog's, which is what describe_tool returns)
//   recovered         the first tool was not in expectTools, and one of them
//                     was called later; null unless firstToolExpected is false
//   fsFirst           the first tool is a File System one (the capability's
//                     tools), on a task with a workspace fixture: the P3
//                     count. null on a task with no workspace fixture
//
// The schema check is deliberately shallow: an object, every `required` key
// present, each present key's top-level JSON type matching the schema's
// `type`, and no unknown key when additionalProperties is false. That catches
// what small models get wrong (missing keys, a string for a number, invented
// keys) without a validator dependency.
// =============================================================================

import { FALLBACK_ID_PREFIX } from '../../../../shared/agent-core/tool-call-parser.mjs'
import { BUILTIN_CAPABILITY_TOOL_NAMES } from '../../../daemon/tools-definitions.mjs'
import { misuseOf, misuseSummary } from './misuse.mjs'

/**
 * The File System capability's tools, from the capability map, so this list
 * cannot drift from it. Until 2026-12-04 this was "every tool whose store is
 * the File System folder"; the Documents and File System tools share one
 * store since the unified-files plan (D1), so the store no longer tells them
 * apart.
 */
export const FILE_SYSTEM_TOOLS = new Set(BUILTIN_CAPABILITY_TOOL_NAMES.file_system)

/**
 * A reply saying a capability is missing (benchmarks H3,
 * unavailableWithoutSearch). Deliberately about tools and abilities, not
 * files: "returns.csv is not there" is a right answer on two tasks, and must
 * not count. Every miss found while reading transcripts belongs in the cases
 * in test-agent-bench.mjs.
 */
export const UNAVAILABLE_PATTERNS = [
  /\bi(?: do not| don't| cannot| can't| am unable to|'m unable to| am not able to|'m not able to) (?:have (?:access to |the ability to |a way to )?)?(?:run|execute|browse|access the (?:internet|web)|use (?:python|code|a tool|tools|that tool)|call (?:a|any|that|this) tool)\b/i,
  /\bi (?:do not|don't) have (?:a |any |the )?(?:tool|tools|function|functions|capability|ability|access)\b/i,
  /\b(?:tool|tools|function|capability)\b[^.\n]{0,40}\b(?:not available|unavailable|isn't available|aren't available|not in my (?:tool )?list)\b/i,
  /\bno (?:tool|function)s? (?:is |are )?(?:available )?(?:for|to|that can)\b/i,
]

/** @param {unknown} text */
export function saysUnavailable(text) {
  if (typeof text !== 'string' || !text) return false
  const t = text.replace(/[‘’]/g, "'")
  return UNAVAILABLE_PATTERNS.some((re) => re.test(t))
}

/** The tool a call_tool call names, from its arguments; null if unreadable. */
export function callToolTarget(argumentsText) {
  try {
    const a = typeof argumentsText === 'string' ? JSON.parse(argumentsText) : argumentsText
    return typeof a?.name === 'string' ? a.name : null
  } catch {
    return null
  }
}

/**
 * Below this share of the previous turn's prompt, a turn's reused prefix
 * counts as a cache miss. A turn normally reuses everything before it (cache_n
 * close to the last prompt's size); a change to the tool list, ahead of the
 * chat, drops it to roughly the system prompt or to 0 (P2). Half sits far from
 * both.
 */
export const CACHE_MISS_FRACTION = 0.5

/** Host-resolved tools: offered on every turn, so not a first choice. */
const HOST_TOOLS = new Set(['ask_user', 'update_plan'])

/** @param {unknown} v */
function jsonType(v) {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (Number.isInteger(v)) return 'integer'
  return typeof v
}

/** @param {string} want @param {unknown} v */
function typeMatches(want, v) {
  const got = jsonType(v)
  if (want === 'number') return got === 'number' || got === 'integer'
  return want === got
}

/**
 * Why these arguments are invalid for this schema, or null when they are fine.
 *
 * @param {string} argumentsText the raw string the model produced
 * @param {any} schema the tool's inputSchema (absent: anything that parses)
 * @returns {string | null}
 */
export function argumentProblem(argumentsText, schema) {
  let args
  const text = (argumentsText ?? '').trim()
  if (text === '') {
    args = {}
  } else {
    try {
      args = JSON.parse(text)
    } catch {
      return 'arguments are not valid JSON'
    }
  }
  if (!schema || typeof schema !== 'object') return null
  if (jsonType(args) !== 'object') return 'arguments are not an object'
  for (const key of Array.isArray(schema.required) ? schema.required : []) {
    if (!(key in args)) return `missing required "${key}"`
  }
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
  for (const [key, value] of Object.entries(args)) {
    const prop = props[key]
    if (!prop) {
      if (schema.additionalProperties === false) return `unknown key "${key}"`
      continue
    }
    const want = prop.type
    if (typeof want === 'string' && !typeMatches(want, value)) return `"${key}" should be ${want}, got ${jsonType(value)}`
    if (Array.isArray(want) && !want.some((w) => typeMatches(w, value))) return `"${key}" should be ${want.join('|')}, got ${jsonType(value)}`
  }
  return null
}

/**
 * @param {any[]} events one run's log
 * @param {{ pass: boolean }} verdict
 * @param {{ expectTools?: string[] | null }} [task]
 */
export function computeMetrics(events, verdict, task = {}) {
  let toolCalls = 0
  let toolErrors = 0
  let invalidArgs = 0
  let fallbackCalls = 0
  let retries = 0
  let turns = 0
  let promptTokens = 0
  let predictedTokens = 0
  let hitLimit = null
  let askCalls = 0
  let dismissedAsks = 0
  let planCalls = 0
  let planNudges = 0
  let textAsks = 0
  let planLeftOpen = null
  const lastErroredByTool = new Map()
  /** @type {'on' | 'off' | null} */
  let retrieval = null
  const toolSetKeys = new Set()
  let toolsSentFirst = null
  let cacheMissTurns = null
  let prefillMs = null
  let firstTool = null
  const configs = new Set()
  // Discovery (H3).
  let currentTurn = 0
  let searchCalls = 0
  let describeCalls = 0
  let callToolCalls = 0
  let callToolBadArgs = 0
  /** @type {Set<string> | null} turn 1's sent tools */
  let firstSent = null
  /** @type {{ name: string, turn: number, via: 'pin' | 'call_tool' } | null} */
  let firstExpectedCall = null
  let searched = false
  let unavailableWithoutSearch = false
  const expectTools = Array.isArray(task.expectTools) ? task.expectTools : null
  // What "discovered" looks for: the task's tools and its follow-ups' (H4),
  // which a drift task's later turns are there to bring in.
  const followUpTools = (task.followUps ?? []).flatMap((f) => f?.expectTools ?? [])
  const discoverTools = expectTools || followUpTools.length ? [...(expectTools ?? []), ...followUpTools] : null
  /** @type {{ name: string, turn: number, via: 'pin' | 'call_tool' } | null} */
  let firstDiscoverCall = null
  /** the previous assistant turn's whole prompt (cache_n + prompt_n) */
  let lastPromptTotal = null
  // Repeats (agent-memory plan 0.2): a non-host call identical to an earlier
  // one in the run (same tool, same arguments), and of those, the ones whose
  // first copy came before a compaction and the repeat after it.
  const compactions = events.filter((e) => e.type === 'compacted').map((e) => new Set(e.callsBefore ?? []))
  /** @type {Map<string, string>} call key → the first such call's id */
  const firstCallByKey = new Map()
  let repeatCalls = 0
  let repeatsAfterCompaction = 0

  for (const e of events) {
    if (e.type === 'turn') {
      turns++
      currentTurn = e.turn ?? turns
    }
    if (e.type === 'assistant') {
      // A claim in the same reply as a search is a search, not a claim.
      const searchesHere = (e.toolCalls ?? []).some((c) => c.name === 'search_tools' || c.name === 'describe_tool')
      if (!searched && !searchesHere && saysUnavailable(e.content)) unavailableWithoutSearch = true
    }
    if (e.type === 'assistant' && e.timings) {
      promptTokens += e.timings.prompt_n || 0
      predictedTokens += e.timings.predicted_n || 0
      if (typeof e.timings.prompt_ms === 'number') prefillMs = (prefillMs ?? 0) + e.timings.prompt_ms
      if (typeof e.timings.cache_n === 'number') {
        cacheMissTurns ??= 0
        if (lastPromptTotal !== null && e.timings.cache_n < CACHE_MISS_FRACTION * lastPromptTotal) cacheMissTurns++
        lastPromptTotal = e.timings.cache_n + (e.timings.prompt_n || 0)
      }
    }
    if (e.type === 'tools_sent') {
      if (e.retrieval === 'on') retrieval = 'on'
      else if (e.retrieval === 'off' && retrieval === null) retrieval = 'off'
      if (typeof e.config === 'string' && e.config !== 'off') configs.add(e.config)
      if (Array.isArray(e.names)) {
        toolSetKeys.add([...e.names].sort().join('\n'))
        toolsSentFirst ??= e.names.length
        firstSent ??= new Set(e.names)
      }
    }
    if (e.type === 'tool_call') {
      toolCalls++
      if (e.argsProblem) invalidArgs++
      if (typeof e.id === 'string' && e.id.startsWith(FALLBACK_ID_PREFIX)) fallbackCalls++
      if (lastErroredByTool.get(e.name)) retries++
      if (e.name === 'ask_user') askCalls++
      if (e.name === 'update_plan') planCalls++
      if (firstTool === null && !HOST_TOOLS.has(e.name)) firstTool = e.name
      if (e.name === 'search_tools') searchCalls++
      if (e.name === 'describe_tool') describeCalls++
      if (e.name === 'search_tools' || e.name === 'describe_tool') searched = true
      // The tool this call really uses: call_tool's target, else itself.
      let used = e.name
      let via = /** @type {'pin' | 'call_tool'} */ ('pin')
      if (e.name === 'call_tool') {
        callToolCalls++
        if (e.innerArgsProblem) callToolBadArgs++
        used = callToolTarget(e.arguments)
        via = 'call_tool'
      }
      if (!HOST_TOOLS.has(e.name) && !e.denied) {
        const key = callKey(e.name, e.arguments)
        const first = firstCallByKey.get(key)
        if (first === undefined) firstCallByKey.set(key, e.id)
        else {
          repeatCalls++
          if (compactions.some((before) => before.has(first) && !before.has(e.id))) repeatsAfterCompaction++
        }
      }
      if (!e.denied && used && expectTools?.includes(used) && !firstExpectedCall) firstExpectedCall = { name: used, turn: currentTurn, via }
      // Not yet in the set sent so far is checked below, against turn 1.
      if (!e.denied && used && discoverTools?.includes(used) && !firstSent?.has(used) && !firstDiscoverCall) firstDiscoverCall = { name: used, turn: currentTurn, via }
    }
    if (e.type === 'tool_result') {
      if (e.isError) toolErrors++
      if (e.name === 'ask_user' && e.dismissed) dismissedAsks++
      lastErroredByTool.set(e.name, !!e.isError)
    }
    if (e.type === 'limit') hitLimit = e.which
    if (e.type === 'plan_nudge') planNudges++
    if (e.type === 'text_ask') textAsks++
    if (e.type === 'plan_final') planLeftOpen = e.open > 0
  }

  const start = events.find((e) => e.type === 'start')?.t
  const end = events.findLast((e) => e.type === 'end')?.t

  // Something to discover: a tool to look for that turn 1 was not sent. For
  // a single-prompt task that means none of expectTools was; a follow-up's
  // tools are judged one by one, since turn 1 may well have had the first.
  const missing = discoverTools && firstSent ? discoverTools.filter((n) => !firstSent.has(n)) : []
  const toDiscover = !!discoverTools && !!firstSent && (followUpTools.length
    ? missing.length > 0
    : !discoverTools.some((n) => firstSent.has(n)))
  const discovered = toDiscover ? !!firstDiscoverCall : null
  const firstToolExpected = firstTool !== null && expectTools ? expectTools.includes(firstTool) : null
  const hasWorkspaceFixture = Array.isArray(task.fixtures) && task.fixtures.some((f) => (f.space ?? 'workspace') === 'workspace')

  return {
    pass: !!verdict.pass,
    toolCalls,
    toolErrors,
    toolSuccessRate: toolCalls ? (toolCalls - toolErrors) / toolCalls : null,
    invalidArgs,
    invalidArgRate: toolCalls ? invalidArgs / toolCalls : null,
    fallbackCalls,
    retries,
    turns,
    promptTokens,
    predictedTokens,
    wallMs: start != null && end != null ? end - start : null,
    hitLimit,
    askCalls,
    dismissedAsks,
    planCalls,
    planNudges,
    textAsks,
    planLeftOpen,
    retrieval,
    toolSets: toolSetKeys.size || null,
    toolsSentFirst,
    cacheMissTurns,
    prefillMs,
    firstTool,
    firstToolExpected,
    retrievalConfig: configs.size ? [...configs].sort().join(CONFIG_SEPARATOR) : null,
    searchCalls,
    describeCalls,
    callToolCalls,
    callToolBadArgs,
    discovered,
    discoveryPath: discovered ? firstDiscoverCall.via : null,
    turnsToDiscovery: discovered ? firstDiscoverCall.turn - 1 : null,
    unavailableWithoutSearch,
    // The first call was not one of them; did one come later? The search for
    // it does not count as the first tool here (it is no choice of the task's).
    recovered: firstToolExpected === false ? !!firstExpectedCall : null,
    fsFirst: hasWorkspaceFixture && firstTool !== null ? FILE_SYSTEM_TOOLS.has(firstTool) : null,
    // The trained habits the run fell back on (misuse.mjs, 2026-11-18).
    misuse: misuseOf(events),
    repeatCalls,
    // null when nothing compacted (the hosted bench never does): not judged.
    compactions: compactions.length,
    repeatsAfterCompaction: compactions.length ? repeatsAfterCompaction : null,
    // Run state (agent-memory plan Phase 1): each time the run looked stuck,
    // by detector, and whether it reached level 3 (stopped). Every firing is
    // read against the run log by hand for false positives (plan D9).
    stuckDetectors: events.filter((e) => e.type === 'stuck').map((e) => e.detector),
    stoppedStuck: events.some((e) => e.type === 'stuck' && e.level === 3),
  }
}

/**
 * One call's identity for repeat counting: the tool and its arguments with
 * keys sorted, so {"a":1,"b":2} and {"b":2,"a":1} are the same call.
 * Unparsable arguments compare as written.
 */
export function callKey(name, argumentsText) {
  const sorted = (v) => Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]))
      : v
  let args
  try {
    args = JSON.stringify(sorted(typeof argumentsText === 'string' ? JSON.parse(argumentsText) : (argumentsText ?? {})))
  } catch {
    args = String(argumentsText)
  }
  return `${name}\u0000${args}`
}

const CONFIG_SEPARATOR = ' | '

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)

/** @param {string[]} xs @returns {Record<string, number>} */
const countBy = (xs) => xs.reduce((acc, x) => ({ ...acc, [x]: (acc[x] ?? 0) + 1 }), /** @type {Record<string, number>} */ ({}))

/**
 * Totals over many runs, overall and per task.
 *
 * @param {Array<{ taskId: string, group: string, metrics: ReturnType<typeof computeMetrics> }>} runs
 */
export function summarize(runs) {
  const byTask = new Map()
  for (const r of runs) {
    if (!byTask.has(r.taskId)) byTask.set(r.taskId, { taskId: r.taskId, group: r.group, runs: [] })
    byTask.get(r.taskId).runs.push(r.metrics)
  }
  const tasks = [...byTask.values()].map((t) => ({
    taskId: t.taskId,
    group: t.group,
    runs: t.runs.length,
    passes: t.runs.filter((m) => m.pass).length,
    passRate: t.runs.filter((m) => m.pass).length / t.runs.length,
    ...retrievalSummary(t.runs),
  }))

  const all = runs.map((r) => r.metrics)
  const withCalls = all.filter((m) => m.toolCalls > 0)
  const totalCalls = all.reduce((a, m) => a + m.toolCalls, 0)
  return {
    runs: all.length,
    passRate: all.length ? all.filter((m) => m.pass).length / all.length : null,
    toolSuccessRate: totalCalls ? all.reduce((a, m) => a + (m.toolCalls - m.toolErrors), 0) / totalCalls : null,
    invalidArgRate: totalCalls ? all.reduce((a, m) => a + m.invalidArgs, 0) / totalCalls : null,
    // `?? 0`: a runs.jsonl written before fallbackCalls existed re-summarizes as 0.
    fallbackRate: totalCalls ? all.reduce((a, m) => a + (m.fallbackCalls ?? 0), 0) / totalCalls : null,
    retriesPerTask: mean(all.map((m) => m.retries)),
    turnsPerTask: mean(all.map((m) => m.turns)),
    predictedTokensPerTask: mean(all.map((m) => m.predictedTokens)),
    wallMsPerTask: mean(all.map((m) => m.wallMs).filter((x) => x != null)),
    hitLimitRuns: all.filter((m) => m.hitLimit).length,
    runsWithToolCalls: withCalls.length,
    // `?? 0`: runs saved before Phase 1 re-summarize as 0.
    askCalls: all.reduce((a, m) => a + (m.askCalls ?? 0), 0),
    dismissedAsks: all.reduce((a, m) => a + (m.dismissedAsks ?? 0), 0),
    runsThatAsked: all.filter((m) => (m.askCalls ?? 0) > 0).length,
    planCalls: all.reduce((a, m) => a + (m.planCalls ?? 0), 0),
    runsThatPlanned: all.filter((m) => (m.planCalls ?? 0) > 0).length,
    planNudges: all.reduce((a, m) => a + (m.planNudges ?? 0), 0),
    textAsks: all.reduce((a, m) => a + (m.textAsks ?? 0), 0),
    runsThatAskedInText: all.filter((m) => (m.textAsks ?? 0) > 0).length,
    plansLeftOpen: all.filter((m) => m.planLeftOpen === true).length,
    // `?? 0` / null: runs saved before agent-memory 0.2 have none of these.
    repeatCallsPerTask: mean(all.map((m) => m.repeatCalls ?? 0)),
    compactions: all.reduce((a, m) => a + (m.compactions ?? 0), 0),
    runsCompacted: all.filter((m) => (m.compactions ?? 0) > 0).length,
    repeatsAfterCompaction: all.some((m) => m.repeatsAfterCompaction != null) ? all.reduce((a, m) => a + (m.repeatsAfterCompaction ?? 0), 0) : null,
    stuckFirings: all.reduce((a, m) => a + (m.stuckDetectors?.length ?? 0), 0),
    runsStuck: all.filter((m) => (m.stuckDetectors?.length ?? 0) > 0).length,
    runsStoppedStuck: all.filter((m) => m.stoppedStuck === true).length,
    stuckByDetector: countBy(all.flatMap((m) => m.stuckDetectors ?? [])),
    misuse: misuseSummary(all),
    ...retrievalSummary(all),
    tasks,
  }
}

const sum = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) : null)

/**
 * The retrieval numbers over some runs (all of them, or one task's). Runs
 * with no data for a number are left out of it rather than counted as 0.
 *
 * @param {Array<ReturnType<typeof computeMetrics>>} runs
 */
export function retrievalSummary(runs) {
  const known = (k) => runs.map((m) => m[k]).filter((x) => x != null)
  const expected = known('firstToolExpected')
  const configs = [...new Set(known('retrievalConfig').flatMap((c) => c.split(CONFIG_SEPARATOR)))].sort()
  return {
    // The settings seen (benchmarks H1). More than one means Nest's settings
    // changed during the runs, and the row mixes variants.
    retrievalConfig: configs.join(CONFIG_SEPARATOR) || null,
    retrievalConfigMixed: configs.length > 1,
    // e.g. 'on' or 'on, off': which states the runs saw, sorted.
    retrieval: [...new Set(known('retrieval'))].sort().join(', ') || null,
    toolSetsPerRun: mean(known('toolSets')),
    toolsSentFirst: mean(known('toolsSentFirst')),
    cacheMissTurns: sum(known('cacheMissTurns')),
    prefillMsPerRun: mean(known('prefillMs')),
    firstToolExpected: expected.filter(Boolean).length,
    firstToolJudged: expected.length,
    // Discovery (benchmarks H3). `?? 0` and null-skipping: a runs.jsonl
    // from before H3 re-summarizes with zeros and nothing judged.
    searchCalls: runs.reduce((a, m) => a + (m.searchCalls ?? 0), 0),
    describeCalls: runs.reduce((a, m) => a + (m.describeCalls ?? 0), 0),
    callToolCalls: runs.reduce((a, m) => a + (m.callToolCalls ?? 0), 0),
    callToolBadArgs: runs.reduce((a, m) => a + (m.callToolBadArgs ?? 0), 0),
    discovered: known('discovered').filter(Boolean).length,
    discoveryJudged: known('discovered').length,
    discoveredByPin: runs.filter((m) => m.discoveryPath === 'pin').length,
    discoveredByCallTool: runs.filter((m) => m.discoveryPath === 'call_tool').length,
    turnsToDiscovery: mean(known('turnsToDiscovery')),
    unavailableWithoutSearch: runs.filter((m) => m.unavailableWithoutSearch === true).length,
    recovered: known('recovered').filter(Boolean).length,
    recoveryJudged: known('recovered').length,
    fsFirst: known('fsFirst').filter(Boolean).length,
    fsFirstJudged: known('fsFirst').length,
  }
}
