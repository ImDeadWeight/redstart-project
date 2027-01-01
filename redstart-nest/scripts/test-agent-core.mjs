// =============================================================================
// The agent loop core, under plain Node with fake ports
// =============================================================================
// Agent-runtime plan Phase 0.1. The loop moved out of chat-ui into
// shared/agent-core/ so the browser, the benchmark and (Phase 3) the daemon
// run one loop instead of three that drift. chat-ui's
// tests/unit/agentic-loop.test.ts still pins it through the browser host; this
// suite pins the same contract from the daemon's side of the tree, with no
// Svelte, no DOM and no vitest, which is how the bench and the daemon load it.
//
// The contract is the exit paths:
//   - every way out calls onFlowComplete exactly once
//   - a turn that streamed is saved (onAssistantTurnComplete) BEFORE the flow
//     completes, on abort and stream error too, with the timings measured
//     during that turn
//   - a stream error is rethrown after both; an abort is not
//   - 'stopped' from the tool calls ends the flow there, 'done' starts another
//     turn
// plus what only the core can be asked directly: deny and error results,
// steering mid-tools, the turn limit, attachments, progress, normalisation,
// the fallback parser as the loop applies it, MCP results as text, the SSE
// stream reader, and that the core imports nothing a host would have to
// provide.
//
// Run:  node scripts/test-agent-core.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runAgentLoop, createTurnAccumulator, DROPPED_RESULT, DROPPED_REASONING_KEEP, droppedReasoning } from '../../shared/agent-core/loop.mjs'
import { readChatStream, mergeToolCallDeltas, streamErrorMessage, TOOL_CALL_PARSE_MESSAGE } from '../../shared/agent-core/chat-stream.mjs'
import { parseToolCallsFromTurn } from '../../shared/agent-core/tool-call-parser.mjs'
import { formatMcpToolResult } from '../../shared/agent-core/tool-result.mjs'
import { buildFinalTimings } from '../../shared/agent-core/timings.mjs'
import { attachmentNote } from '../../shared/agent-core/attachment-note.mjs'
import {
  DENIED_RESULT,
  INTERRUPTED_RESULT,
  MAX_TOOL_CALLS_PER_REPLY,
  overLimitResult,
  normalizeToolCalls,
  wireSafeToolCalls,
  STOPPED_RESULT,
  STREAM_ERROR_RESULT,
} from '../../shared/agent-core/tool-calls.mjs'
import { DISMISSED_RESULT, formatAskAnswer, parseAskArguments } from '../../shared/agent-core/ask-user.mjs'
import { formatPlanResult, parsePlanArguments, planTailNote } from '../../shared/agent-core/update-plan.mjs'
import * as compaction from '../../shared/agent-core/compaction.mjs'
import { unknownToolText, suggestTools, normalizeToolName } from '../../shared/agent-core/teaching.mjs'
import {
  createStagnationMonitor,
  errorSignature,
  failureLine,
  actionFamily,
  DEBUGGING_PROCEDURE,
  STAGNATION_LIMITS,
  repeatingTail,
} from '../../shared/agent-core/stagnation.mjs'
import { createWorkingState, exportsOf, WORKING_STATE_HEADER } from '../../shared/agent-core/working-state.mjs'
import { classifyToolCall } from '../../shared/agent-core/call-kind.mjs'
import { continueAfterStuckNote } from '../../shared/agent-core/run-state.mjs'
import { lookupGuidance, majorOf, newerThanKnown, manifestNote, KNOWN_MAJORS } from '../../shared/agent-core/lookup.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const coreDir = path.join(here, '..', '..', 'shared', 'agent-core')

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

const call = (id, name = 't', args = '{}') => ({ id, type: 'function', function: { name, arguments: args } })

/**
 * A loop with fake ports. `turns` is one function per model turn, given the
 * accumulator and the messages sent; a turn past the end answers 'done'.
 * Every callback and port call is recorded, in order, in `calls`.
 */
function harness(opts = {}) {
  const {
    turns = [],
    maxTurns = 4,
    approve = () => true,
    askContinue = () => false,
    execute = async (c) => ({ text: `ran ${c.function.name}`, isError: false }),
    steering = () => false,
    extractAttachments,
    extraParts,
    signal,
    createToolResultMessage = async (id) => ({ id: `msg-${id}` }),
    ask,
    // { steps?, completionCheck?, save? }: a plan port over an in-memory list.
    plan,
    // the runState port, as given (run-state.mjs)
    runState,
  } = opts

  const calls = []
  const saved = []
  const flowCompletions = []
  const toolResults = []
  const progress = []
  const sentMessages = []
  /** runFacts as each streamTurn got it (agent-memory Phase 4, C3) */
  const sentFacts = []
  let turnIndex = 0
  let clock = 0

  const callbacks = {
    onAssistantTurnComplete: async (content, reasoning, timings, toolCalls) => {
      calls.push('onAssistantTurnComplete')
      saved.push({ content, reasoning, timings, toolCalls })
    },
    createToolResultMessage: async (id, content, extras) => {
      calls.push('createToolResultMessage')
      toolResults.push({ id, content, extras })
      return createToolResultMessage(id)
    },
    createAssistantMessage: async () => {
      calls.push('createAssistantMessage')
    },
    onAttachments: (messageId, extras) => {
      calls.push('onAttachments')
      toolResults.at(-1).attachedTo = { messageId, extras }
    },
    onFlowComplete: (timings) => {
      calls.push('onFlowComplete')
      flowCompletions.push(timings)
    },
    onTurnComplete: () => {
      calls.push('onTurnComplete')
    },
  }

  const ports = {
    model: {
      streamTurn: async ({ acc, messages, signal: turnSignal, runFacts }) => {
        calls.push('streamTurn')
        sentMessages.push(structuredClone(messages))
        sentFacts.push(runFacts === undefined ? undefined : structuredClone(runFacts))
        const turn = turns[turnIndex++]
        if (turn) await turn(acc, messages, turnSignal)
        else acc.content += 'done'
      },
    },
    tools: {
      execute: async (c, s) => {
        calls.push(`execute:${c.id}`)
        clock += 10
        return execute(c, s)
      },
      ...(extractAttachments ? { extractAttachments } : {}),
      ...(extraParts ? { extraParts } : {}),
    },
    gate: {
      approve: async (c) => {
        calls.push(`approve:${c.id}`)
        return approve(c)
      },
    },
    limit: {
      askContinue: async (_s, reason) => {
        calls.push(reason ? `askContinue:${reason.kind}` : 'askContinue')
        return askContinue(reason)
      },
    },
    steering: { pending: () => steering() },
    ...(ask ? { ask: {
      user: async (req, s, c) => { calls.push(`ask:${c?.id}`); return ask(req, s) },
      invalid: (c) => { calls.push(`ask-invalid:${c.id}`) },
    } } : {}),
    ...(plan ? { plan: {
      get: () => plan.steps ?? null,
      save: async (steps, c) => {
        calls.push(`plan-save:${c?.id}`)
        if (plan.save) await plan.save(steps)
        plan.steps = steps
      },
      invalid: (c) => { calls.push(`plan-invalid:${c.id}`) },
      ...(plan.completionCheck === false ? { completionCheck: false } : {}),
    } } : {}),
    ...(runState ? { runState } : {}),
    progress: (patch) => progress.push(patch),
    now: () => clock,
    yield: async () => {},
  }

  const messages = [{ role: 'user', content: 'hello' }]
  const done = runAgentLoop({ messages, maxTurns, ports, callbacks, signal })
  return { done, calls, saved, flowCompletions, toolResults, progress, messages, sentMessages, sentFacts }
}

const before = (calls, a, b) => {
  const i = calls.indexOf(a)
  const j = calls.indexOf(b)
  return i >= 0 && j >= 0 && i < j
}
const count = (calls, name) => calls.filter((c) => c === name).length

console.log('\n-- exit paths (the contract chat-ui\'s agentic-loop.test.ts pins) --')

await test('a prose answer is saved before the flow completes, and completes once', async () => {
  const h = harness({ turns: [async (acc) => { acc.content += 'the answer' }] })
  await h.done
  assert(before(h.calls, 'onAssistantTurnComplete', 'onFlowComplete'), `order: ${h.calls}`)
  eq(count(h.calls, 'onFlowComplete'), 1, 'onFlowComplete count')
  eq(h.saved[0].content, 'the answer', 'saved content')
  eq(h.saved[0].toolCalls, undefined, 'no tool calls on a prose answer')
})

await test('with no tool run, the captured timings pass through untouched (undefined when none)', async () => {
  const h = harness()
  await h.done
  eq(h.flowCompletions, [undefined], 'onFlowComplete argument')
})

await test('a stream error saves the partial turn with its timings, completes, and rethrows', async () => {
  const h = harness({
    turns: [async (acc) => {
      acc.timings = acc.captured = { predicted_n: 7, predicted_ms: 70 }
      acc.content += 'partial '
      throw new Error('stream exploded')
    }],
  })
  let err = null
  try { await h.done } catch (e) { err = e }
  assert(err?.message === 'stream exploded', `expected the stream error, got ${err?.message}`)
  assert(before(h.calls, 'onAssistantTurnComplete', 'onFlowComplete'), `order: ${h.calls}`)
  eq(h.saved[0].content, 'partial ', 'partial content')
  eq(h.saved[0].timings?.predicted_n, 7, 'timings from the failed turn')
  eq(count(h.calls, 'onFlowComplete'), 1, 'onFlowComplete count')
})

await test('a non-Error thrown by the stream is rethrown as an Error', async () => {
  const h = harness({ turns: [async () => { throw 'nope' }] })
  let err = null
  try { await h.done } catch (e) { err = e }
  assert(err instanceof Error && err.message === 'LLM stream error', `got ${err}`)
})

await test('an abort during the stream saves the partial turn and resolves without rethrowing', async () => {
  const controller = new AbortController()
  const h = harness({
    signal: controller.signal,
    turns: [async (acc) => {
      acc.timings = acc.captured = { predicted_n: 5 }
      acc.content += 'half an answer'
      controller.abort()
      throw new Error('aborted')
    }],
  })
  await h.done
  assert(before(h.calls, 'onAssistantTurnComplete', 'onFlowComplete'), `order: ${h.calls}`)
  eq(h.saved[0].content, 'half an answer', 'partial content')
  eq(h.saved[0].timings?.predicted_n, 5, 'timings from the aborted turn')
})

// 2026-11-30: Stop 15,000 tokens into one artifact_create kept only the
// reasoning; the call being written was dropped.
for (const [how, end] of [['the stream throws', true], ['the stream ends quietly', false]]) {
  await test(`Stop mid tool call (${how}) keeps the call, answers it, and runs nothing`, async () => {
    const controller = new AbortController()
    const partial = '{"title": "Picker", "files": [{"path": "index.html", "content": "<html><body'
    const h = harness({
      signal: controller.signal,
      turns: [async (acc) => {
        acc.reasoning += 'Step 1: create it.'
        acc.toolCalls = [call('c1', 'artifact_create', partial)]
        controller.abort()
        if (end) throw new Error('aborted')
      }],
    })
    await h.done
    eq(h.saved.length, 1, 'one saved turn')
    eq(h.saved[0].toolCalls?.[0]?.function?.arguments, partial, 'the half-written call is kept')
    eq(h.toolResults.map((r) => [r.id, r.content]), [['c1', STOPPED_RESULT]], 'answered, so the transcript stays well formed')
    assert(!h.calls.some((c) => c.startsWith('approve') || c.startsWith('execute')), `tools ran: ${h.calls}`)
    eq(count(h.calls, 'onFlowComplete'), 1, 'completed once')
    eq(count(h.calls, 'streamTurn'), 1, 'no next turn')
    // Sent back later, the cut-off arguments go as "{}", not 15,000 tokens of code.
    eq(wireSafeToolCalls(h.saved[0].toolCalls)[0].function.arguments, '{}', 'replayed as {}')
  })
}

await test('a stream error mid tool call keeps the call, answers it, and rethrows', async () => {
  const h = harness({
    turns: [async (acc) => {
      acc.toolCalls = [call('c1', 'artifact_write', '{"path": "a.js", "content": "let')]
      throw new Error('connection reset')
    }],
  })
  let thrown = null
  try { await h.done } catch (e) { thrown = e }
  eq(thrown?.message, 'connection reset', 'the error reaches the host')
  eq(h.toolResults.map((r) => r.content), [STREAM_ERROR_RESULT], 'answered')
  assert(!h.calls.some((c) => c.startsWith('execute')), `tools ran: ${h.calls}`)
})

await test('steering after a turn exits before its tools run, keeping the turn and its calls', async () => {
  let queued = false
  const h = harness({
    steering: () => queued,
    turns: [async (acc) => {
      acc.content += 'interrupted answer'
      acc.toolCalls = [call('call_1')]
      queued = true
    }],
  })
  await h.done
  assert(before(h.calls, 'onAssistantTurnComplete', 'onFlowComplete'), `order: ${h.calls}`)
  eq(count(h.calls, 'streamTurn'), 1, 'one model turn')
  assert(!h.calls.some((c) => c.startsWith('approve') || c.startsWith('execute')), `tools ran: ${h.calls}`)
  eq(h.saved[0].toolCalls, [call('call_1')], 'the turn is saved with its normalised calls')
})

await test('an already-aborted signal completes the flow without streaming or saving', async () => {
  const controller = new AbortController()
  controller.abort()
  const h = harness({ signal: controller.signal })
  await h.done
  eq(h.calls, ['onFlowComplete'], 'calls')
})

await test("'done': tools ran, so another turn starts, and it sees the tool result", async () => {
  const h = harness({ turns: [async (acc) => { acc.toolCalls = [call('call_1')] }] })
  await h.done
  eq(count(h.calls, 'streamTurn'), 2, 'model turns')
  eq(count(h.calls, 'onFlowComplete'), 1, 'onFlowComplete count')
  eq(count(h.calls, 'createAssistantMessage'), 1, 'a new assistant message for turn 2 only')
  const second = h.sentMessages[1]
  eq(second.at(-2).tool_calls, [call('call_1')], 'assistant message with the call')
  eq(second.at(-1), { role: 'tool', tool_call_id: 'call_1', content: 'ran t' }, 'tool result message')
})

await test("'stopped': an abort while the gate is open ends the flow with no second turn", async () => {
  const controller = new AbortController()
  const h = harness({
    signal: controller.signal,
    approve: () => { controller.abort(); return true },
    turns: [async (acc) => { acc.toolCalls = [call('call_1')] }],
  })
  await h.done
  eq(count(h.calls, 'streamTurn'), 1, 'model turns')
  eq(count(h.calls, 'onFlowComplete'), 1, 'onFlowComplete count')
  assert(!h.calls.includes('execute:call_1'), 'the tool ran after the abort')
})

await test('timings captured in an earlier turn are carried to the end', async () => {
  const h = harness({
    turns: [async (acc) => {
      acc.timings = acc.captured = { predicted_n: 42, predicted_ms: 100 }
      acc.toolCalls = [call('call_1')]
    }],
  })
  await h.done
  eq(h.flowCompletions.at(-1)?.predicted_n, 42, 'final predicted_n')
})

console.log('\n-- tool calls --')

await test('a denied call is answered with the denial and counted as a failed call', async () => {
  const h = harness({
    approve: () => false,
    turns: [async (acc) => { acc.toolCalls = [call('call_1')] }],
  })
  await h.done
  assert(!h.calls.includes('execute:call_1'), 'a denied tool ran')
  eq(h.toolResults[0].content, DENIED_RESULT, 'result text')
  const t = h.flowCompletions.at(-1).agentic
  eq([t.toolCallsCount, t.toolCalls[0].success], [1, false], 'counted, unsuccessful')
})

await test('a tool that throws becomes an "Error: ..." result and the flow goes on', async () => {
  const h = harness({
    execute: async () => { throw new Error('boom') },
    turns: [async (acc) => { acc.toolCalls = [call('call_1')] }],
  })
  await h.done
  eq(h.toolResults[0].content, 'Error: boom', 'result text')
  eq(count(h.calls, 'streamTurn'), 2, 'the model gets another turn to react')
})

await test('a tool that throws an AbortError stops the flow, completing it once', async () => {
  const h = harness({
    execute: async () => { const e = new Error('cancelled'); e.name = 'AbortError'; throw e },
    turns: [async (acc) => { acc.toolCalls = [call('call_1')] }],
  })
  await h.done
  eq(count(h.calls, 'streamTurn'), 1, 'model turns')
  eq(count(h.calls, 'onFlowComplete'), 1, 'onFlowComplete count')
  eq(h.toolResults.length, 0, 'no result stored for the aborted call')
})

await test('an isError result is stored as-is and timed as a failure', async () => {
  const h = harness({
    execute: async () => ({ text: 'no such file', isError: true }),
    turns: [async (acc) => { acc.toolCalls = [call('call_1')] }],
  })
  await h.done
  eq(h.toolResults[0].content, 'no such file', 'result text')
  eq(h.flowCompletions.at(-1).agentic.toolCalls[0].success, false, 'timed as a failure')
})

await test('a reply with more tool calls than the limit runs the first ones and answers the rest', async () => {
  // Agent bench, 2026-11-11: one Qwen3-4B reply held 58 calls (40 of them
  // create_document, one delete_file) and every one ran.
  const many = Array.from({ length: MAX_TOOL_CALLS_PER_REPLY + 3 }, (_, i) => call(`c${i}`))
  const h = harness({ turns: [async (acc) => { acc.toolCalls = many }] })
  await h.done
  const ran = h.calls.filter((c) => c.startsWith('execute:'))
  eq(ran, many.slice(0, MAX_TOOL_CALLS_PER_REPLY).map((c) => `execute:${c.id}`), 'only the first ones ran, in order')
  eq(h.calls.filter((c) => c.startsWith('approve:')).length, MAX_TOOL_CALLS_PER_REPLY, 'the rest never reached the gate')
  const skipped = h.toolResults.slice(MAX_TOOL_CALLS_PER_REPLY)
  eq(skipped.map((r) => r.id), ['c10', 'c11', 'c12'], 'the rest were answered')
  assert(skipped.every((r) => r.content === overLimitResult(many.length, MAX_TOOL_CALLS_PER_REPLY)), `wording: ${skipped[0]?.content}`)
  assert(/^Not run\./.test(skipped[0].content) && skipped[0].content.includes('13 tool calls'), skipped[0].content)
  eq(h.messages.filter((m) => m.role === 'tool').length, many.length, 'every call has a result in the history')
  // Unlike a steering exit, the flow goes on: the model sees the results.
  eq(count(h.calls, 'streamTurn'), 2, 'the next turn ran')
  eq(h.sentMessages[1].filter((m) => m.role === 'tool').length, many.length, 'and was sent all the results')

  // At the limit exactly, nothing is skipped.
  const exact = harness({ turns: [async (acc) => { acc.toolCalls = many.slice(0, MAX_TOOL_CALLS_PER_REPLY) }] })
  await exact.done
  assert(exact.toolResults.every((r) => r.content === 'ran t'), 'a reply at the limit was cut')
})

console.log('\n-- ask_user (Phase 1.1) --')

const askCall = (id, args) => call(id, 'ask_user', JSON.stringify(args))

await test('ask_user goes to the ask port, not the gate or the executor, and the flow goes on', async () => {
  const seen = []
  const h = harness({
    ask: async (req) => { seen.push(req); return { text: 'Celsius' } },
    turns: [async (acc) => { acc.toolCalls = [askCall('q1', { question: 'Which unit are the readings in?' })] }],
  })
  await h.done
  eq(seen, [{ questions: [{ question: 'Which unit are the readings in?', multiSelect: false }] }], 'the request the host got')
  eq(h.toolResults.map((r) => [r.id, r.content]), [['q1', 'The user answered: Celsius']], 'result')
  assert(!h.calls.some((c) => c.startsWith('approve:') || c.startsWith('execute:')), `gate or executor ran: ${h.calls}`)
  assert(h.calls.includes('ask:q1'), `the port was not handed the call: ${h.calls}`)
  eq(count(h.calls, 'streamTurn'), 2, 'the model got the answer in a next turn')
  eq(h.sentMessages[1].find((m) => m.role === 'tool')?.content, 'The user answered: Celsius', 'the answer in the next request')
})

await test('ask_user with options: a choice, a choice plus a note, and a dismissal', async () => {
  const answers = [{ chosen: ['draft_b.md'] }, { chosen: ['A', 'B'], text: 'and keep the title' }, null]
  const h = harness({
    ask: async () => answers.shift(),
    turns: [async (acc) => {
      acc.toolCalls = [
        askCall('a', { question: 'Which draft?', options: ['draft_a.md', 'draft_b.md'] }),
        askCall('b', { question: 'Which parts?', options: ['A', 'B', 'C'], multi_select: true }),
        askCall('c', { question: 'Anything else?' }),
      ]
    }],
  })
  await h.done
  eq(h.toolResults.map((r) => r.content), [
    'The user chose: draft_b.md',
    'The user chose: A, B. They added: and keep the title',
    DISMISSED_RESULT,
  ], 'results')
})

await test('a malformed ask_user is answered with how to call it, and never reaches the person', async () => {
  const h = harness({
    ask: async () => ({ text: 'should not be asked' }),
    turns: [async (acc) => {
      acc.toolCalls = [
        call('x1', 'ask_user', '{"question": ""}'),
        askCall('x2', { question: 'Pick', options: ['1', '2', '3', '4', '5'] }),
        call('x3', 'ask_user', 'not json'),
      ]
    }],
  })
  await h.done
  eq(h.calls.filter((c) => c.startsWith('ask:')).length, 0, 'the person was asked')
  // The host still hears of each one (the bench counts them as calls).
  eq(h.calls.filter((c) => c.startsWith('ask-invalid:')), ['ask-invalid:x1', 'ask-invalid:x2', 'ask-invalid:x3'], 'invalid hook')
  for (const r of h.toolResults) assert(/^Error: .*ask_user takes \{"question"/.test(r.content), r.content)
})

await test('several questions in one call (D43): one ask, one result, a line per question', async () => {
  const seen = []
  const h = harness({
    ask: async (req) => { seen.push(req); return { answers: [{ chosen: ['CSV'] }, null, { text: 'last week' }] } },
    turns: [async (acc) => {
      acc.toolCalls = [askCall('q', { questions: [
        { question: 'Which format?', options: ['CSV', 'JSON'] },
        { question: 'Which columns?', options: ['all', 'some'], multi_select: true },
        'Which dates?',
      ] })]
    }],
  })
  await h.done
  eq(seen.length, 1, 'asked once')
  eq(seen[0].questions.map((q) => [q.question, q.multiSelect]), [['Which format?', false], ['Which columns?', true], ['Which dates?', false]], 'the questions')
  eq(h.toolResults[0].content, [
    'The user answered your questions:',
    '1. Which format?',
    '   The user chose: CSV',
    '2. Which columns?',
    '   The user did not answer this one.',
    '3. Which dates?',
    '   The user answered: last week',
    'Where they did not answer, continue with your best judgement and say what you assumed.',
  ].join('\n'), 'result')
})

await test('several questions: a typed message answers them as one, a dismissal is a dismissal', async () => {
  const replies = [{ text: 'CSV, all of them' }, null, { answers: [null, null] }]
  const h = harness({
    ask: async () => replies.shift(),
    turns: [async (acc) => {
      const two = { questions: [{ question: 'A?' }, { question: 'B?' }] }
      acc.toolCalls = [askCall('s', two), askCall('d', two), askCall('e', two)]
    }],
  })
  await h.done
  eq(h.toolResults.map((r) => r.content), [
    'The user answered all your questions in one message. They answered: CSV, all of them',
    DISMISSED_RESULT,
    DISMISSED_RESULT,
  ], 'results')
})

await test('parseAskArguments, list form: both forms, duplicates, limits, item errors', async () => {
  eq(parseAskArguments('{"questions": [{"question": "Only?"}]}'), { ok: true, request: { questions: [{ question: 'Only?', multiSelect: false }] } }, 'a list of one')
  eq(parseAskArguments('{"question": "A?", "questions": [{"question": "B?"}, {"question": "A?"}]}').request?.questions.map((q) => q.question), ['B?', 'A?'], 'flat already in the list: not added')
  eq(parseAskArguments('{"question": "A?", "questions": ["B?"]}').request?.questions.map((q) => q.question), ['A?', 'B?'], 'flat and list: flat first')
  eq(parseAskArguments('{"questions": ["A?", "A?", "B?"]}').request?.questions.length, 2, 'duplicates asked once')
  eq(parseAskArguments('{"questions": null, "question": "Q"}'), { ok: true, request: { questions: [{ question: 'Q', multiSelect: false }] } }, 'null list = flat form')
  const tooMany = parseAskArguments(JSON.stringify({ questions: ['1?', '2?', '3?', '4?', '5?'] }))
  assert(!tooMany.ok && /at most 4/.test(tooMany.error), 'five questions accepted')
  assert(!parseAskArguments('{"questions": []}').ok, 'an empty list accepted')
  assert(!parseAskArguments('{"questions": "A?"}').ok, 'a string list accepted')
  const bad = parseAskArguments('{"questions": [{"question": "A?"}, {"question": "B?", "options": ["x"]}]}')
  assert(!bad.ok && bad.error.includes('questions[2]: '), `the item is not named: ${bad.error}`)
  // Headers (D44): trimmed, cut, dropped when empty or not a string, and only in the list form.
  eq(parseAskArguments(JSON.stringify({ questions: [{ header: '  Level  ', question: 'A?' }, { header: 7, question: 'B?' }, { header: 'x'.repeat(40), question: 'C?' }] }))
    .request?.questions.map((q) => q.header), ['Level', undefined, 'x'.repeat(24)], 'headers')
  eq(parseAskArguments('{"header": "Level", "question": "A?"}').request, { questions: [{ question: 'A?', multiSelect: false }] }, 'no header on the flat form')
  // One question in either form reads back exactly as it always has.
  eq(formatAskAnswer({ chosen: ['x'] }, { questions: [{ question: 'Q', multiSelect: false }] }), 'The user chose: x', 'one question, flat answer')
  eq(formatAskAnswer({ answers: [{ text: 'y' }] }, { questions: [{ question: 'Q', multiSelect: false }] }), 'The user answered: y', 'one question, list answer')
})

await test('aborted while the question is open: the flow stops, completed once, no next turn', async () => {
  const controller = new AbortController()
  const h = harness({
    signal: controller.signal,
    ask: async () => { controller.abort(); return null },
    turns: [async (acc) => { acc.toolCalls = [askCall('q', { question: 'Which?' }), call('after')] }],
  })
  await h.done
  eq(count(h.calls, 'onFlowComplete'), 1, 'completed once')
  eq(count(h.calls, 'streamTurn'), 1, 'no next turn')
  assert(!h.calls.includes('execute:after'), 'a later call ran after the abort')
})

await test('a message typed while the question is open is the answer, not an interruption', async () => {
  // The host resolves the question with the typed message and consumes it
  // (types.d.ts, ask.user), so the next call still runs.
  let queued = false
  const h = harness({
    steering: () => queued,
    ask: async () => { queued = true; const text = 'use Fahrenheit'; queued = false; return { text } },
    turns: [async (acc) => { acc.toolCalls = [askCall('q', { question: 'Which unit?' }), call('next')] }],
  })
  await h.done
  eq(h.toolResults.map((r) => r.content), ['The user answered: use Fahrenheit', 'ran t'], 'results')
  assert(!h.toolResults.some((r) => r.content === INTERRUPTED_RESULT), 'treated as an interruption')
})

await test('with no ask port, ask_user is an ordinary call: gate, then executor', async () => {
  const h = harness({ turns: [async (acc) => { acc.toolCalls = [askCall('q', { question: 'Which?' })] }] })
  await h.done
  assert(h.calls.includes('approve:q') && h.calls.includes('execute:q'), h.calls.join(','))
})

await test('parseAskArguments and formatAskAnswer: trimming, duplicates, multi_select', async () => {
  eq(parseAskArguments('{"question": "  Which?  ", "options": [" a ", "b", "a"]}'),
    { ok: true, request: { questions: [{ question: 'Which?', options: ['a', 'b'], multiSelect: false }] } }, 'trimmed, deduplicated')
  assert(!parseAskArguments('{"question": "Q", "options": ["only"]}').ok, 'one option accepted')
  assert(!parseAskArguments('{"question": "Q", "multi_select": "yes"}').ok, 'a string multi_select accepted')
  eq(parseAskArguments('{"question": "Q", "options": null}'), { ok: true, request: { questions: [{ question: 'Q', multiSelect: false }] } }, 'null options = free text')
  eq(formatAskAnswer({ text: '   ' }), DISMISSED_RESULT, 'blank text is a dismissal')
  eq(formatAskAnswer({ chosen: [] }), DISMISSED_RESULT, 'no choice is a dismissal')
})

await test('steering during tools answers the remaining calls as interrupted and ends the flow', async () => {
  let queued = false
  const h = harness({
    steering: () => queued,
    execute: async (c) => { queued = true; return { text: `ran ${c.id}`, isError: false } },
    turns: [async (acc) => { acc.toolCalls = [call('a'), call('b'), call('c')] }],
  })
  await h.done
  eq(h.toolResults.map((r) => [r.id, r.content]),
    [['a', 'ran a'], ['b', INTERRUPTED_RESULT], ['c', INTERRUPTED_RESULT]], 'results')
  eq(count(h.calls, 'streamTurn'), 1, 'no turn after the steering exit')
  eq(count(h.calls, 'onFlowComplete'), 1, 'onFlowComplete count')
  eq(h.messages.filter((m) => m.role === 'tool').length, 3, 'every call answered in the history')
})

await test('calls run in order, each gated before it executes', async () => {
  const h = harness({ turns: [async (acc) => { acc.toolCalls = [call('a'), call('b')] }] })
  await h.done
  const seq = h.calls.filter((c) => /^(approve|execute):/.test(c))
  eq(seq, ['approve:a', 'execute:a', 'approve:b', 'execute:b'], 'sequence')
})

await test('tool timings and per-turn stats are recorded', async () => {
  const h = harness({ turns: [async (acc) => { acc.toolCalls = [call('a'), call('b')] }] })
  await h.done
  const t = h.flowCompletions.at(-1).agentic
  eq([t.turns, t.toolCallsCount, t.toolsMs, t.perTurn.length], [2, 2, 20, 2], 'turns, calls, ms, perTurn')
  eq(t.perTurn[0].toolCalls.map((c) => c.name), ['t', 't'], 'first turn\'s calls')
})

console.log('\n-- update_plan (Phase 1.2) --')

const planCall = (id, steps) => call(id, 'update_plan', JSON.stringify({ steps }))
const S = (text, status, note) => ({ text, status, ...(note ? { note } : {}) })
const lastSent = (h, i) => h.sentMessages[i].at(-1)

await test('an update_plan that changes nothing is not saved again, and says to do the next step (live test, 2026-11-12)', async () => {
  // Ornith repeated the same update_plan two per turn for three minutes,
  // each answered "Plan saved. Next open step: ...", and never deleted.
  const same = [S('Delete test-a.txt', 'in_progress'), S('Delete test-b.txt', 'pending')]
  const plan = { steps: same }
  const h = harness({
    plan,
    turns: [
      async (acc) => { acc.toolCalls = [planCall('p1', same)] },
      async (acc) => { acc.content = 'Done.' },
    ],
  })
  await h.done
  assert(!h.calls.includes('plan-save:p1'), 'an unchanged plan was saved again')
  const r = h.toolResults[0].content
  assert(r.startsWith('Nothing changed: the plan already says this. Do the next open step now ("Delete test-a.txt")'), r)
  const changed = harness({ plan: { steps: same }, turns: [async (acc) => { acc.toolCalls = [planCall('p2', [S('Delete test-a.txt', 'done'), S('Delete test-b.txt', 'in_progress')])] }] })
  await changed.done
  assert(changed.calls.includes('plan-save:p2'), 'a changed plan was not saved')
})

await test('the plan note asks for update_plan only when a step changes', async () => {
  const { planTailNote } = await import('../../shared/agent-core/update-plan.mjs')
  const note = planTailNote([S('a', 'pending')])
  assert(note.endsWith("Call update_plan only when a step's status changes."), note)
  assert(!/Keep it current/.test(note), 'the old wording, which read as "call it now", is back')
})

await test('update_plan goes to the plan port, not the gate or the executor; the result names the next step', async () => {
  const plan = {}
  const h = harness({
    plan,
    turns: [async (acc) => { acc.toolCalls = [planCall('p1', [S('read the file', 'done'), S('write the summary', 'pending')])] }],
  })
  await h.done
  eq(plan.steps, [S('read the file', 'done'), S('write the summary', 'pending')], 'saved')
  eq(h.toolResults.map((r) => r.content), ['Plan saved. Next open step: write the summary.'], 'result')
  assert(h.calls.includes('plan-save:p1'), 'the port was not handed the call')
  assert(!h.calls.some((c) => c.startsWith('approve:') || c.startsWith('execute:')), `gate or executor ran: ${h.calls}`)
})

await test('a malformed update_plan is answered with how to call it, and nothing is saved', async () => {
  const plan = {}
  const h = harness({
    plan,
    turns: [async (acc) => {
      acc.toolCalls = [
        call('x1', 'update_plan', '{"steps": []}'),
        planCall('x2', [S('a', 'started')]),
        call('x3', 'update_plan', 'nope'),
      ]
    }],
  })
  await h.done
  eq(plan.steps, undefined, 'saved anyway')
  for (const r of h.toolResults) assert(/^Error: .*update_plan takes \{"steps"/.test(r.content), r.content)
  eq(h.calls.filter((c) => c.startsWith('plan-invalid:')), ['plan-invalid:x1', 'plan-invalid:x2', 'plan-invalid:x3'], 'invalid hook')
})

await test('a save that throws becomes an error result and the flow goes on', async () => {
  const h = harness({
    plan: { save: async () => { throw new Error('disk full') } },
    turns: [async (acc) => { acc.toolCalls = [planCall('p1', [S('a', 'done')])] }],
  })
  await h.done
  eq(h.toolResults[0].content, 'Error: the plan could not be saved: disk full', 'result')
  eq(count(h.calls, 'streamTurn'), 2, 'the flow went on')
})

await test('while steps are open, each request ends with the plan note; the history never gets it', async () => {
  const plan = { steps: [S('read', 'done'), S('write', 'in_progress'), S('check', 'pending')], completionCheck: false }
  const h = harness({ plan, turns: [async (acc) => { acc.toolCalls = [call('a')] }] })
  await h.done
  for (const i of [0, 1]) {
    const m = lastSent(h, i)
    eq(m.role, 'user', `request ${i}: the note's role`)
    assert(m.content.startsWith('[Automatic note, not from the user] Current plan'), m.content)
    assert(m.content.includes('1. [x] read\n2. [>] write\n3. [ ] check'), m.content)
  }
  assert(!h.messages.some((m) => typeof m.content === 'string' && m.content.includes('Current plan')), 'the note entered the history')
  // The request before the note is the history as it was, so the cached prefix holds.
  eq(h.sentMessages[1].slice(0, -1), h.messages.slice(0, h.sentMessages[1].length - 1), 'prefix unchanged')
})

await test('no note with no plan, or once every step is done or skipped', async () => {
  const none = harness({ plan: {} })
  await none.done
  eq(lastSent(none, 0), { role: 'user', content: 'hello' }, 'no plan')
  const finished = harness({ plan: { steps: [S('a', 'done'), S('b', 'skipped', 'not needed')] } })
  await finished.done
  eq(lastSent(finished, 0), { role: 'user', content: 'hello' }, 'all done')
  eq(count(finished.calls, 'streamTurn'), 1, 'no nudge with nothing open')
})

await test('no completion nudge when the reply ends in a question: it is waiting for the person (live test D, 2026-11-12)', async () => {
  const h = harness({
    plan: { steps: [S('ask the rule', 'done'), S('apply it', 'pending')] },
    turns: [async (acc) => { acc.content = 'I found two files.\n\nWhat rule should decide which to keep?**' }],
  })
  await h.done
  eq(count(h.calls, 'streamTurn'), 1, 'a question with steps open was nudged')
  eq(count(h.calls, 'onFlowComplete'), 1, 'the flow did not end on the question')
})

await test('the completion check: an answer with steps open gets one more turn, saved first, with the nudge at the tail', async () => {
  const plan = { steps: [S('read', 'done'), S('write', 'pending')] }
  const h = harness({
    plan,
    turns: [
      async (acc) => { acc.content = 'Here is what I found.' },
      async (acc) => { acc.toolCalls = [planCall('p1', [S('read', 'done'), S('write', 'done')])] },
      async (acc) => { acc.content = 'Written.' },
    ],
  })
  await h.done
  eq(count(h.calls, 'streamTurn'), 3, 'turns')
  eq(h.saved.map((s) => s.content), ['Here is what I found.', '', 'Written.'], 'every turn saved, the first before the nudge')
  const nudge = lastSent(h, 1)
  assert(nudge.content.startsWith('[Automatic note, not from the user] These steps are still open:\n- write\n'), nudge.content)
  eq(h.sentMessages[1].at(-2), { role: 'assistant', content: 'Here is what I found.' }, 'the answer is in the history before the nudge')
  eq(count(h.calls, 'onFlowComplete'), 1, 'completed once')
  eq(count(h.calls, 'createAssistantMessage'), 2, 'a new assistant message for each later turn')
})

await test('the completion check fires once per flow, never again', async () => {
  const plan = { steps: [S('write', 'pending')] }
  const h = harness({ plan, turns: [async (acc) => { acc.content = 'first' }, async (acc) => { acc.content = 'still not done' }] })
  await h.done
  eq(count(h.calls, 'streamTurn'), 2, 'one nudge, then the answer stands')
  eq(h.saved.at(-1).content, 'still not done', 'final answer')
  eq(count(h.calls, 'onFlowComplete'), 1, 'completed once')
})

await test('completionCheck: false keeps the note but never nudges', async () => {
  const h = harness({ plan: { steps: [S('write', 'pending')], completionCheck: false } })
  await h.done
  eq(count(h.calls, 'streamTurn'), 1, 'no nudge')
  assert(lastSent(h, 0).content.includes('Current plan'), 'the note is still sent')
})

await test('with no plan port, update_plan is an ordinary call (gate, then executor)', async () => {
  const h = harness({ turns: [async (acc) => { acc.toolCalls = [planCall('p1', [S('a', 'pending')])] }] })
  await h.done
  assert(h.calls.includes('approve:p1') && h.calls.includes('execute:p1'), `${h.calls}`)
})

await test('plan argument checks and result wording', () => {
  eq(parsePlanArguments('{"steps":[{"text":" a ","status":"done","note":" ok "}]}'), { ok: true, steps: [S('a', 'done', 'ok')] }, 'trimmed')
  eq(parsePlanArguments(JSON.stringify({ steps: Array.from({ length: 21 }, () => S('x', 'pending')) })).ok, false, 'too many steps')
  eq(parsePlanArguments('{"steps":[{"text":"a","status":"done","note":3}]}').ok, false, 'a non-text note')
  eq(formatPlanResult([S('a', 'done'), S('b', 'pending'), S('c', 'in_progress')]), 'Plan saved. Next open step: c.', 'in_progress wins')
  eq(formatPlanResult([S('a', 'done'), S('b', 'skipped')]), 'All steps are done or skipped.', 'all closed')
  eq(planTailNote([S('a', 'done')]), null, 'nothing open, no note')
})

console.log('\n-- the turn limit --')

await test('at the limit the loop asks; "no" completes the flow there', async () => {
  const always = async (acc) => { acc.toolCalls = [call(`c${acc.content.length}`)] }
  const h = harness({ maxTurns: 1, turns: [always, always, always] })
  await h.done
  eq(count(h.calls, 'streamTurn'), 1, 'model turns')
  eq(count(h.calls, 'askContinue'), 1, 'asked once')
  eq(count(h.calls, 'onFlowComplete'), 1, 'onFlowComplete count')
})

await test('"yes" grants a fresh allowance of turns', async () => {
  let answers = [true, false]
  const always = async (acc) => { acc.toolCalls = [call('c')] }
  const h = harness({ maxTurns: 2, askContinue: () => answers.shift(), turns: [always, always, always, always, always] })
  await h.done
  eq(count(h.calls, 'streamTurn'), 4, 'two allowances of two turns')
  eq(count(h.calls, 'askContinue'), 2, 'asked at each limit')
})

console.log('\n-- host hooks --')

await test('attachments: lifted out before storing, reported against the stored message, parts appended', async () => {
  const h = harness({
    turns: [async (acc) => { acc.toolCalls = [call('call_1')] }],
    execute: async () => ({ text: 'chart: data:image/png;base64,AAA', isError: false }),
    extractAttachments: (text) => ({ text: text.replace(/data:\S+/, '[saved]'), attachments: [{ name: 'a.png' }] }),
    extraParts: async (_text, attachments) => attachments.map(() => ({ type: 'image_url', image_url: { url: 'data:x' } })),
  })
  await h.done
  eq(h.toolResults[0].content, 'chart: [saved]', 'stored text')
  eq(h.toolResults[0].extras, [{ name: 'a.png' }], 'stored extras')
  eq(h.toolResults[0].attachedTo, { messageId: 'msg-call_1', extras: [{ name: 'a.png' }] }, 'onAttachments')
  eq(h.sentMessages[1].at(-1).content,
    [{ type: 'text', text: 'chart: [saved]' }, { type: 'image_url', image_url: { url: 'data:x' } }],
    'content parts sent to the model')
})

await test('no attachments: extras are undefined and onAttachments is not called', async () => {
  const h = harness({ turns: [async (acc) => { acc.toolCalls = [call('call_1')] }] })
  await h.done
  eq(h.toolResults[0].extras, undefined, 'extras')
  assert(!h.calls.includes('onAttachments'), 'onAttachments fired with nothing to attach')
})

await test('progress reports the turn and the running call count', async () => {
  const h = harness({ turns: [async (acc) => { acc.toolCalls = [call('a'), call('b')] }] })
  await h.done
  eq(h.progress, [{ currentTurn: 1 }, { totalToolCalls: 2 }, { currentTurn: 2 }], 'patches')
})

await test('calls with missing fields are normalised (id, type, name, arguments)', async () => {
  eq(normalizeToolCalls([{ function: { name: 'x' } }, {}]), [
    { id: 'tool_0', type: 'function', function: { name: 'x', arguments: '' } },
    { id: 'tool_1', type: 'function', function: { name: '', arguments: '' } },
  ], 'normalised')
  eq(normalizeToolCalls(undefined), [], 'undefined → []')
})

await test('buildFinalTimings passes captured timings through when no tool ran, and folds them when one did', async () => {
  const captured = { predicted_n: 3, cache_n: 1 }
  const zero = { turns: 1, toolCallsCount: 0, toolsMs: 0, llm: { predicted_n: 0, predicted_ms: 0, prompt_n: 0, prompt_ms: 0 } }
  assert(buildFinalTimings(captured, zero) === captured, 'not passed through')
  const one = { ...zero, toolCallsCount: 1 }
  eq(buildFinalTimings(captured, one), {
    predicted_n: 3, predicted_ms: undefined, prompt_n: undefined, prompt_ms: undefined, cache_n: 1, agentic: one,
  }, 'folded')
})

console.log('\n-- the fallback parser (a call the model wrote out as text) --')

const parserOn = () => ({ patterns: ['braces', 'xml', 'fn', 'json'], availableTools: [{ name: 'run_python' }] })

await test('a narrated call is recovered and run when the port returns a config', async () => {
  // harness() has no fallbackParser port; this loop has one.
  const calls = []
  const ports = {
    model: { streamTurn: async ({ acc }) => { if (calls.length === 0) acc.content += 'run_python({"code": "1+1"})'; else acc.content += 'two' } },
    tools: { execute: async (c) => { calls.push(c.function); return { text: '2', isError: false } } },
    gate: { approve: async () => true },
    limit: { askContinue: async () => false },
    steering: { pending: () => false },
    fallbackParser: parserOn,
    yield: async () => {},
  }
  await runAgentLoop({ messages: [{ role: 'user', content: 'x' }], maxTurns: 4, ports, callbacks: {} })
  eq(calls, [{ name: 'run_python', arguments: '{"code": "1+1"}' }], 'recovered call')
})

await test('the parser is not asked when the turn already has structured calls, or when it is off', async () => {
  let asked = 0
  const mk = (fallbackParser, structured) => ({
    model: { streamTurn: async ({ acc }) => {
      acc.content += 'run_python{"code": "1"}'
      if (structured) acc.toolCalls = [call('s1', 'other')]
    } },
    tools: { execute: async () => ({ text: 'ok', isError: false }) },
    gate: { approve: async () => true },
    limit: { askContinue: async () => false },
    steering: { pending: () => false },
    fallbackParser,
    yield: async () => {},
  })
  const executed = []
  const p1 = mk(() => { asked++; return parserOn() }, true)
  p1.tools.execute = async (c) => { executed.push(c.function.name); return { text: 'ok', isError: false } }
  await runAgentLoop({ messages: [], maxTurns: 1, ports: p1, callbacks: {} })
  eq(executed, ['other'], 'the structured call runs, the narrated one is ignored')
  eq(asked, 0, 'parser asked despite structured calls')
  const saved = []
  const p2 = mk(() => null, false)
  await runAgentLoop({ messages: [], maxTurns: 4, ports: p2, callbacks: { onAssistantTurnComplete: async (c, r, t, tc) => { saved.push(tc) } } })
  eq(saved, [undefined], 'off: the text stays an answer')
})

await test('the parser only recognises tools the config names', async () => {
  eq(parseToolCallsFromTurn('delete_everything{}', undefined, parserOn()), [], 'unknown tool')
  eq(parseToolCallsFromTurn('ok', 'I will call run_python({"code": "2"})', parserOn()),
    [{ name: 'run_python', arguments: '{"code": "2"}' }], 'from reasoning when the answer has none')
})

console.log('\n-- tool results as text --')

await test('an MCP result becomes the text chat-ui gives the model', async () => {
  eq(formatMcpToolResult({ content: [
    { type: 'text', text: 'done' },
    { type: 'resource_link', uri: '/files/download?path=chats%2Fc1%2Ffig.png', name: 'fig.png', mimeType: 'image/png', size: 41984 },
    { type: 'resource_link', uri: 'https://elsewhere/x', name: 'x' },
    { type: 'image', data: 'AAA' },
  ] }), [
    'done',
    '[file: chats/c1/fig.png, image/png, 41 KB]',
    '[resource: x (https://elsewhere/x)]',
    'data:image/png;base64,AAA',
  ].join('\n'), 'formatted')
  eq(formatMcpToolResult({}), '', 'no content')
})

console.log('\n-- reading a completion stream --')

function sse(events) {
  const body = events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}
const chunk = (delta, extra = {}) => ({ choices: [{ delta }], ...extra })

await test('content, reasoning, tool-call deltas and timings land in the accumulator', async () => {
  const acc = createTurnAccumulator(undefined)
  const r = await readChatStream(sse([
    chunk({ reasoning_content: 'think' }, { model: 'm1' }),
    chunk({ content: 'Hi ' }),
    chunk({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'run_python', arguments: '{"co' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'de":1}' } }] }),
    chunk({}, { timings: { predicted_n: 9 } }),
    '[DONE]',
  ]), acc)
  eq([acc.content, acc.reasoning, acc.timings?.predicted_n, acc.captured?.predicted_n], ['Hi ', 'think', 9, 9], 'text and timings')
  eq(acc.toolCalls, [{ function: { name: 'run_python', arguments: '{"code":1}' }, id: 'c1', type: 'function' }], 'merged call')
  eq(r, { finished: true, model: 'm1' }, 'result')
})

await test('content between two tool-call batches starts a new call at index 0', async () => {
  const acc = createTurnAccumulator(undefined)
  await readChatStream(sse([
    chunk({ tool_calls: [{ index: 0, id: 'a', function: { name: 'x', arguments: '{}' } }] }),
    chunk({ content: 'and then' }),
    chunk({ tool_calls: [{ index: 0, id: 'b', function: { name: 'y', arguments: '{}' } }] }),
    '[DONE]',
  ]), acc)
  eq(acc.toolCalls.map((c) => c.id), ['a', 'b'], 'two calls, not one overwritten')
})

await test('a stray </think> in the content is dropped, and <think> in the content goes to reasoning (the server path)', async () => {
  // Seen after tool results: the model closed thinking a second time, and the
  // tag reached the answer. Split across chunks, as a stream delivers it.
  const acc = createTurnAccumulator(undefined)
  const seen = []
  await readChatStream(sse([
    chunk({ content: "Sure, let's try it out!\n</th" }),
    chunk({ content: 'ink>\n\nRunning it now. <think>check the path' }),
    chunk({ content: ' first</think> Done: `<think>` is the tag.' }),
    '[DONE]',
  ]), acc, { onContent: (t) => seen.push(t) })
  eq(acc.content, "Sure, let's try it out!\nRunning it now.  Done: `<think>` is the tag.", 'content')
  eq(acc.reasoning, 'check the path first', 'reasoning')
  eq(seen.join(''), acc.content, 'onContent saw exactly the content')
  // A partial tag that never completes is released as text at the end.
  const cut = createTurnAccumulator(undefined)
  await readChatStream(sse([chunk({ content: 'a </th' })]), cut)
  eq(cut.content, 'a </th', 'held-back text released')
})

await test('mergeToolCallDeltas does not modify its input', async () => {
  const before = [{ id: 'a', function: { name: 'x', arguments: '{' } }]
  const snapshot = JSON.stringify(before)
  mergeToolCallDeltas(before, [{ index: 0, function: { arguments: '}' } }])
  eq(JSON.stringify(before), snapshot, 'input unchanged')
})

await test('a non-OK response throws with the status; a stream without [DONE] reports unfinished', async () => {
  let err = null
  try { await readChatStream(new Response('nope', { status: 503 }), createTurnAccumulator(undefined)) } catch (e) { err = e }
  assert(/HTTP 503: nope/.test(err?.message ?? ''), `got ${err?.message}`)
  const r = await readChatStream(sse([chunk({ content: 'cut' })]), createTurnAccumulator(undefined))
  eq(r.finished, false, 'finished')
})

await test('an error event mid-stream throws its message, and the partial answer is kept', async () => {
  // llama-server's real shape, from the 2026-11-11 bench run that scored an
  // empty answer instead of an error.
  const acc = createTurnAccumulator(undefined)
  let err = null
  try {
    await readChatStream(sse([
      chunk({ content: 'Partial ' }),
      { error: { code: 500, message: 'Context size has been exceeded.', type: 'server_error' } },
    ]), acc)
  } catch (e) { err = e }
  eq(err?.message, 'The server stopped this reply: Context size has been exceeded.', 'thrown message')
  eq(acc.content, 'Partial ', 'partial answer kept')
  const report = 'my whole report '.repeat(900)
  const parse = { error: { code: 500, message: `Failed to parse tool call arguments as JSON: [json.exception.parse_error.101] invalid string: missing closing quote; last read: '"${report}'` } }
  eq(streamErrorMessage(parse), `The server stopped this reply: ${TOOL_CALL_PARSE_MESSAGE}`, 'the quoted reply was passed on')
  let http = null
  try { await readChatStream(new Response(JSON.stringify(parse), { status: 500 }), createTurnAccumulator(undefined)) } catch (e) { http = e }
  eq(http?.message, `Completion request failed: HTTP 500: ${TOOL_CALL_PARSE_MESSAGE}`, 'the same before the stream starts')
  eq([streamErrorMessage({ choices: [] }), streamErrorMessage({ error: 'boom' })], [null, 'The server stopped this reply: boom'], 'helper shapes')
})

await test('through the loop, a mid-stream error ends the flow with the error, not an empty answer', async () => {
  let completed = null
  let err = null
  try {
    await runAgentLoop({
      messages: [{ role: 'user', content: 'hi' }],
      maxTurns: 3,
      ports: {
        model: { streamTurn: async ({ acc }) => { await readChatStream(sse([{ error: { message: 'Context size has been exceeded.' } }]), acc) } },
        gate: { approve: async () => true },
        tools: { execute: async () => ({ text: '', isError: false }) },
        limit: { askContinue: async () => false },
        steering: { pending: () => false },
      },
      callbacks: { onAssistantTurnComplete: async (content) => { completed = content } },
    })
  } catch (e) { err = e }
  assert(/Context size has been exceeded/.test(err?.message ?? ''), `the flow did not fail: ${err?.message}`)
  eq(completed, '', 'the (empty) partial answer is still stored once')
})

console.log('\n-- tool calls as sent back to the model --')

await test('arguments that are not a JSON object go back as "{}"; good ones and other fields untouched', async () => {
  const good = { id: 'a', type: 'function', function: { name: 't', arguments: '{"x": 1}' } }
  const calls = [
    good,
    { id: 'b', function: { name: 't', arguments: '<parameter=code> 1+1 </parameter>' } },
    { id: 'c', function: { name: 't', arguments: '"just a string"' } },
    { id: 'd', function: { name: 't', arguments: '[1, 2]' } },
    { id: 'e', function: { name: 't', arguments: '' } },
    { id: 'f', function: { name: 't', arguments: '{"x": 1' } },
  ]
  const out = wireSafeToolCalls(calls)
  eq(out.map((c) => c.function.arguments), ['{"x": 1}', '{}', '{}', '{}', '{}', '{}'], 'arguments')
  assert(out[0] === good, 'a good call is passed through by identity')
  eq(calls[1].function.arguments, '<parameter=code> 1+1 </parameter>', 'the input is not modified (the UI keeps what the model wrote)')
  eq(out[1].id, 'b', 'id kept')
  eq(wireSafeToolCalls(undefined), undefined, 'undefined passes through')
})

console.log('\n-- the attachment note --')

const offered = (...names) => (n) => names.includes(n)

await test('the note says how each offered tool reaches the files', async () => {
  const note = attachmentNote({
    saved: ['sales.csv', 'notes.txt'],
    conversationId: 'abc123',
    hasTool: offered('run_python', 'read_file', 'list_files', 'write_file', 'edit_file', 'search_files'),
    fileSystemTools: ['write_file', 'edit_file', 'create_directory', 'search_files'],
  })
  eq(note, [
    "[Attached files saved to this chat's workspace: sales.csv, notes.txt",
    '- run_python runs in that folder: open them by name, e.g. open("sales.csv"), not open("chats/abc123/sales.csv"). To rename, move or delete them, use run_python (os.rename, os.remove).',
    '- read_file opens them by name: read_file("sales.csv").',
    // The same folder since 2026-12-03 (unified-files D1): the path that reaches them.
    '- The File System tools (write_file, edit_file, search_files) reach them under this chat\'s folder: "chats/abc123/sales.csv".]',
  ].join('\n'), 'full note')
})

await test('the File System line names only what the host says is File System (master plan Phase 3.1)', async () => {
  // The core keeps no list: an offered tool the host did not name is not
  // called a File System tool, and with no list there is no such line.
  const note = attachmentNote({ saved: ['a.csv'], conversationId: 'c', hasTool: offered('search_files', 'write_file'), fileSystemTools: ['write_file'] })
  assert(note.includes('The File System tools (write_file)'), note)
  const none = attachmentNote({ saved: ['a.csv'], conversationId: 'c', hasTool: offered('search_files', 'write_file') })
  assert(!none.includes('File System'), none)
})

await test('tools that are not offered are not named', async () => {
  const note = attachmentNote({ saved: ['a.csv'], conversationId: 'c', hasTool: offered('run_python') })
  eq(note, "[Attached file saved to this chat's workspace: a.csv\n- run_python runs in that folder: open it by name, e.g. open(\"a.csv\"), not open(\"chats/c/a.csv\"). To rename, move or delete it, use run_python (os.rename, os.remove).]", 'run_python only')
  assert(!/read_file|File System/.test(note), 'named a tool that is not offered')
  eq(attachmentNote({ saved: ['a.csv'], conversationId: 'c', hasTool: () => false }), "[Attached file saved to this chat's workspace: a.csv]", 'no tools: the bare line')
})

await test('failed uploads are reported, and nothing at all is null', async () => {
  eq(attachmentNote({ saved: [], failed: ['big.bin (too large)'], conversationId: 'c', hasTool: () => true }),
    "[Could not save to this chat's workspace: big.bin (too large)]", 'failure only')
  eq(attachmentNote({ saved: [], conversationId: 'c', hasTool: () => true }), null, 'nothing to say')
  const both = attachmentNote({ saved: ['a.csv'], failed: ['b.csv (quota)'], conversationId: 'c', hasTool: () => false })
  eq(both.split('\n'), ["[Attached file saved to this chat's workspace: a.csv]", "[Could not save to this chat's workspace: b.csv (quota)]"], 'saved then failed')
})

console.log('\n-- compaction (Phase 3.8, D32) --')

// chat-ui's ContextCompactionService and the daemon's task runner both run
// this algorithm; neither host's tests pin it on its own, so it is pinned here.
const msg = (id, role = 'user', content = id) => ({ id, role, content })
const chat = (n) => [msg('sys', 'system'), ...Array.from({ length: n }, (_, i) => msg(`m${i}`, i % 2 ? 'assistant' : 'user'))]

await test('the budget: n_ctx less max_tokens, or the default reserve; nothing usable is null', async () => {
  eq(compaction.compactionBudget(4096, 0), { nCtx: 4096, usable: 4096 - compaction.DEFAULT_RESERVE_TOKENS }, 'unlimited max_tokens')
  eq(compaction.compactionBudget(4096, 1000), { nCtx: 4096, usable: 3096 }, 'a set max_tokens')
  eq([compaction.compactionBudget(null, 0), compaction.compactionBudget(500, 1000)], [null, null], 'unknown, or no room')
  // The prompt and tools beside the messages (2026-11-18).
  eq(compaction.compactionBudget(12288, 4096, 5150), { nCtx: 12288, usable: 3042 }, 'overhead comes off usable')
  eq([compaction.compactionBudget(4096, 1000, 0), compaction.compactionBudget(4096, 1000, -5), compaction.compactionBudget(4096, 1000, 'x')],
    [{ nCtx: 4096, usable: 3096 }, { nCtx: 4096, usable: 3096 }, { nCtx: 4096, usable: 3096 }], 'no or a bad overhead: as before')
  eq(compaction.compactionBudget(4096, 1000, 3200), null, 'overhead that fills the context: no room')
})

await test('counts: one /tokenize total apportioned by length plus overhead; chars/3 without one', async () => {
  const o = compaction.PER_MESSAGE_OVERHEAD_TOKENS
  eq(compaction.countsFromTotal(['aaa', 'aaaaaa'], 9), [3 + o, 6 + o], 'apportioned')
  eq(compaction.countsFromTotal(['aaa', 'aaaaaa'], undefined), [1 + o, 2 + o], 'estimated')
})

await test('under the threshold: the same array back, uncompacted', async () => {
  const messages = chat(3)
  const plan = compaction.planCompaction({ messages, counts: [10, 10, 10, 10], usable: 1000, stored: null })
  assert(plan.action === 'send' && plan.messages === messages && plan.compacted === false, 'passthrough by identity')
})

await test('a stored summary on this branch replaces its span; one off the branch is ignored', async () => {
  const messages = chat(3) // sys, m0, m1, m2
  const counts = [10, 10, 10, 10]
  const plan = compaction.planCompaction({ messages, counts, usable: 1000, stored: { text: 'S', upToMessageId: 'm1' } })
  eq(plan.messages.map((m) => m.id), ['sys', 'compaction-m1', 'm2'], 'span replaced')
  eq([plan.messages[1].role, plan.messages[1].content, plan.compacted], ['system', compaction.SUMMARY_PREFIX + 'S' + compaction.SUMMARY_SUFFIX, true], 'the summary message')
  const off = compaction.planCompaction({ messages, counts, usable: 1000, stored: { text: 'S', upToMessageId: 'other-branch' } })
  assert(off.messages === messages && !off.compacted, 'not on this branch: untouched')
})

await test('over the threshold: the oldest turns are summarized, the tail kept up to KEEP_RATIO', async () => {
  const messages = chat(10) // 11 messages at 100 each = 1100 > 850 of 1000
  const counts = messages.map(() => 100)
  const plan = compaction.planCompaction({ messages, counts, usable: 1000, stored: null })
  eq(plan.action, 'summarize', 'summarize')
  eq(plan.head.map((m) => m.id), ['sys'], 'leading system kept')
  eq(plan.pruned.map((m) => m.id), ['m0', 'm1', 'm2', 'm3', 'm4'], 'oldest five folded')
  eq(plan.cappedTail.map((m) => m.id), ['m5', 'm6', 'm7', 'm8', 'm9'], 'tail of 500 tokens')
  eq([plan.existingSummary, plan.toSummarize.length], ['', 5], 'nothing stored yet')
  const done = compaction.finishCompaction(plan, 'new summary')
  eq(done.messages.map((m) => m.id), ['sys', 'compaction-m4', 'm5', 'm6', 'm7', 'm8', 'm9'], 'summary then tail')
  eq(done.contextSummary, { text: 'new summary', upToMessageId: 'm4' }, 'keyed to the last folded message')
  const failed = compaction.finishCompaction(plan, null)
  eq([failed.messages.map((m) => m.id), failed.contextSummary], [['sys', 'm5', 'm6', 'm7', 'm8', 'm9'], null], 'a failed summarizer truncates')
})

await test('a stored summary inside the folded span is extended, not rebuilt', async () => {
  const messages = chat(10)
  const plan = compaction.planCompaction({ messages, counts: messages.map(() => 100), usable: 1000, stored: { text: 'old', upToMessageId: 'm1' } })
  eq([plan.existingSummary, plan.toSummarize.map((m) => m.id)], ['old', ['m2', 'm3', 'm4']], 'only what follows it')
  const prompt = compaction.summaryPrompt(plan.existingSummary, plan.toSummarize)
  assert(prompt.includes('Current summary:\nold') && prompt.includes('user: m2'), 'the prompt carries both')
})

await test('over the threshold, earlier turns give up reasoning and old tool results first, and no summary is paid for when that fits', async () => {
  // An agentic chat: an earlier turn with long reasoning and two big tool
  // results, then the current question.
  const big = 'r'.repeat(3000)
  const messages = [
    msg('sys', 'system'),
    msg('u0', 'user', 'find the bug'),
    { id: 'a0', role: 'assistant', content: 'looking', reasoningContent: 'thinking '.repeat(300), toolCalls: JSON.stringify([call('c1', 'read_file', '{"path":"a"}')]) },
    { id: 't0', role: 'tool', toolCallId: 'c1', content: big },
    { id: 't1', role: 'tool', toolCallId: 'c2', content: big },
    msg('a1', 'assistant', 'it was the off-by-one'),
    msg('u1', 'user', 'now add a test'),
  ]
  const counts = messages.map((m) => Math.ceil(compaction.messageText(m).length / 3) + compaction.PER_MESSAGE_OVERHEAD_TOKENS)
  const usable = 2600
  const plan = compaction.planCompaction({ messages, counts, usable, stored: null })
  assert(plan.action === 'send' && plan.compacted, `no summary needed: ${plan.action}`)
  const byId = Object.fromEntries(plan.messages.map((m) => [m.id, m]))
  eq(byId.a0.reasoningContent, undefined, 'earlier reasoning given up')
  assert(byId.t0.content === compaction.LEAN_RESULT_STUB, 'the oldest result became the stub')
  eq([byId.u1.content, byId.a1.content], ['now add a test', 'it was the off-by-one'], 'answers and the current turn untouched')
  // The stored messages are not changed, and the same input gives the same payload.
  eq(messages[3].content, big, 'stored result intact')
  const again = compaction.planCompaction({ messages, counts, usable, stored: null })
  eq(JSON.stringify(again.messages), JSON.stringify(plan.messages), 'deterministic: the same prefix every send')
})

await test('the summarizer reads what was said: no reasoning, calls by name, results head and tail, and the newest kept', async () => {
  const lines = compaction.summaryPrompt('', [
    { id: 'a', role: 'assistant', content: 'checking', reasoningContent: 'SECRET THINKING', toolCalls: JSON.stringify([call('c1', 'read_file', '{"path":"src/a.ts"}')]) },
    { id: 't', role: 'tool', content: 'HEAD' + 'x'.repeat(5000) + 'TAIL' },
  ])
  assert(!lines.includes('SECRET THINKING'), 'reasoning is not summarized')
  assert(lines.includes('[called read_file({"path":"src/a.ts"})]'), 'the call by name and arguments')
  assert(lines.includes('HEAD') && lines.includes('TAIL') && lines.length < 3000, `the result, head and tail (${lines.length})`)
  // Too long for one call: the oldest goes, the newest stays.
  const many = Array.from({ length: 400 }, (_, i) => msg(`m${i}`, 'user', `line ${i} ${'w'.repeat(100)}`))
  const prompt = compaction.summaryPrompt('', many)
  assert(prompt.includes('line 399') && !prompt.includes('line 0 '), 'newest kept, oldest dropped')
  assert(prompt.includes('[earlier lines omitted]'), 'and it says so')
})

await test('a capped message keeps its content: no reasoning inline, no tool calls twice', async () => {
  const original = { id: 'big', role: 'assistant', content: 'answer '.repeat(600), reasoningContent: 'THINKING', toolCalls: JSON.stringify([call('c1', 'run_python', '{"code":"1"}')]) }
  const capped = compaction.capOversizedMessage(original, 2000, 400)
  assert(!capped.content.includes('THINKING'), 'the reasoning went out inline')
  assert(!capped.content.includes('run_python'), 'the tool call went out in the content as well')
})

/** A PNG (or JPEG, with an EXIF-like block first) data URL of this size: the header only. */
const pngUrl = (w, h) => { const b = Buffer.alloc(33); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return `data:image/png;base64,${b.toString('base64')}` }
const jpegUrl = (w, h) => { const sof = Buffer.from([0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0]); const app = Buffer.alloc(5002); app.writeUInt16BE(0xffe1, 0); app.writeUInt16BE(5000, 2); return `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8]), app, sof]).toString('base64')}` }

await test('pictures: sized from a PNG or JPEG header, capped, and a guess when unreadable', async () => {
  const { imageUrlTokens, attachedImageTokens, UNKNOWN_IMAGE_TOKENS } = await import('../../shared/agent-core/image-tokens.mjs')
  eq([imageUrlTokens(pngUrl(1024, 768)), imageUrlTokens(jpegUrl(1000, 640)), imageUrlTokens(pngUrl(9000, 9000))], [32 * 24, 32 * 20, 4096], 'sizes')
  eq([imageUrlTokens('data:image/webp;base64,AAAA'), imageUrlTokens('data:image/png;base64,***'), imageUrlTokens(undefined)], Array(3).fill(UNKNOWN_IMAGE_TOKENS), 'unreadable')
  eq(attachedImageTokens({ extra: [{ type: 'IMAGE', base64Url: pngUrl(64, 64) }, { type: 'PDF', processedAsImages: true, images: [pngUrl(32, 32), pngUrl(32, 32)] }, { type: 'PDF', content: 'text', images: [pngUrl(640, 640)] }, { type: 'TEXT', content: 'x' }] }), 4 + 2, 'only what is sent as a picture')
})

await test('pictures count toward the trigger, and the per-message cap neither counts nor drops them', async () => {
  const photo = (id) => ({ ...msg(id), extra: [{ type: 'IMAGE', name: 'p', base64Url: pngUrl(640, 640) }] }) // 400 tokens
  const messages = [photo('a'), msg('b', 'assistant'), photo('c'), msg('d', 'assistant'), msg('e')]
  const io = { messages, usable: 900, stored: null, tokenize: async () => 50, summarize: async () => 'Goal: x' }
  const sent = await compaction.runCompaction(io)
  assert(sent.compacted && sent.folded > 0 && sent.total > 800, `not compacted: ${JSON.stringify(sent.total)}`)
  const blind = await compaction.runCompaction({ ...io, pictureTokens: () => 0 })
  assert(!blind.compacted && blind.messages === messages, 'a model that is sent no pictures pays for none')
  // 400 is over this cap (0.4 of 900), by its picture alone.
  const one = await compaction.runCompaction({ ...io, messages: [photo('a')] })
  assert(one.messages[0].extra?.length === 1 && one.messages[0].id === 'a', 'the picture was cut')
  const long = { ...photo('big'), content: 'x'.repeat(3000) }
  const capped = compaction.capOversizedMessage(long, 1400, 400, 400)
  assert(capped.id === 'elided-big' && capped.content.length < 3000 && capped.extra?.[0]?.type === 'IMAGE', 'long text is cut, the picture stays')
})

await test('the tail is never fewer than two messages, however large', async () => {
  const messages = [msg('u0'), msg('u1'), msg('u2')]
  const plan = compaction.planCompaction({ messages, counts: [600, 600, 600], usable: 1000, stored: null })
  // Both are over the per-message cap (0.4 of 1000) too, so the tail is kept but elided.
  eq([plan.pruned.map((m) => m.id), plan.cappedTail.map((m) => m.id)], [['u0'], ['elided-u1', 'elided-u2']], 'two kept, capped')
})

await test('one oversized message is elided head and tail; its tool call list stays whole; the original untouched', async () => {
  const toolCalls = JSON.stringify([call('c1', 'run_python', 'y'.repeat(3000))])
  const original = { id: 'big', role: 'assistant', content: 'x'.repeat(3000), toolCalls }
  const snapshot = JSON.stringify(original)
  const capped = compaction.capOversizedMessage(original, 2000, 400)
  eq(JSON.stringify(original), snapshot, 'not mutated')
  assert(capped.id === 'elided-big' && capped.content.includes(compaction.ELISION_MARKER), 'elided')
  assert(capped.content.length < 3000, `shorter (${capped.content.length})`)
  const calls = JSON.parse(capped.toolCalls)
  eq([calls.length, calls[0].id], [1, 'c1'], 'the call a result points at survives')
  assert(calls[0].function.arguments.includes(compaction.ELISION_MARKER), 'its arguments trimmed')
  const small = [msg('a'), msg('b')]
  assert(compaction.capPayload(small, new Map([['a', 5], ['b', 5]]), 400) === small, 'nothing to cap: same array')
})

await test('manual compaction: nothing when it fits, nothing new after a summary, else the span', async () => {
  const few = chat(1)
  eq(compaction.planManualCompaction({ messages: few, counts: [10, 10], usable: 1000, stored: null }), { nothing: 'fits' }, 'fits')
  const messages = chat(10)
  const counts = messages.map(() => 100)
  eq(compaction.planManualCompaction({ messages, counts, usable: 1000, stored: { text: 's', upToMessageId: 'm4' } }), { nothing: 'already' }, 'already')
  const span = compaction.planManualCompaction({ messages, counts, usable: 1000, stored: null })
  eq(span.pruned.map((m) => m.id), ['m0', 'm1', 'm2', 'm3', 'm4'], 'the keep-tail rule, below the threshold too')
})

await test('the summarizer input is clipped', async () => {
  const prompt = compaction.summaryPrompt('', [msg('long', 'user', 'z'.repeat(compaction.SUMMARIZER_INPUT_CHARS * 2))])
  assert(prompt.includes('Current summary:\n(none)'), 'no summary yet')
  assert(prompt.length < compaction.SUMMARIZER_INPUT_CHARS + 1000, `clipped (${prompt.length})`)
})

// D21 (agent-memory Phase 4): the steps both hosts ran around the plan.
// Text of 300 chars is ~100 tokens by the chars/3 estimate (tokenize → undefined).
const big = (n) => [msg('sys', 'system'), ...Array.from({ length: n }, (_, i) => msg(`m${i}`, i % 2 ? 'assistant' : 'user', 'w'.repeat(300)))]
const noCount = async () => undefined

// D20 (agent-memory Phase 4): the summary in sections.
await test('the summary prompt asks for the sections; plain keeps the old prompt', async () => {
  const p = compaction.buildSummaryPrompt('', 'user: hi')
  for (const name of compaction.SUMMARY_SECTIONS) assert(p.includes(`${name}:`), `asks for ${name}`)
  assert(/Progressively summarize/.test(compaction.buildSummaryPrompt('', 'user: hi', 'plain')), 'plain')
  assert(compaction.summaryPrompt('S', [msg('a')], 'plain').includes('Current summary:\nS'), 'summaryPrompt passes the format')
})

await test('normalizeSummary: labels as models write them, canonical order, none for empty', async () => {
  const r = compaction.normalizeSummary([
    'Sure! Here is the updated summary:',
    '## Next steps',
    '* run the tests',
    '**Goal:** fix the login bug',
    'Decisions made:',
    '- use bcrypt',
    'Next time use the fixture', // a content line, not a label
    '**Open questions**',
    'None',
    'Decisions:',
    '- keep sessions in Redis',
  ].join('\n'))
  eq(r.structured, true, 'structured')
  eq(r.text.split('\n'), [
    'Goal: fix the login bug',
    'Decisions:', '- use bcrypt', '- Next time use the fixture', '- keep sessions in Redis',
    'Open questions: none',
    'Files and artifacts: none',
    'Next:', '- run the tests',
  ], 'canonical')
})

await test('normalizeSummary: under two labels the text is kept as written; recorded files are always there', async () => {
  eq(compaction.normalizeSummary('They chose Hugo.\nGoal: a blog'), { text: 'They chose Hugo.\nGoal: a blog', structured: false }, 'one label: as written')
  const plain = compaction.normalizeSummary('They edited src/a.ts.', { files: ['src/a.ts', 'src/b.ts'] })
  eq(plain.text, 'They edited src/a.ts.\nFiles and artifacts:\n- src/b.ts', 'the missing file is added')
  const s = compaction.normalizeSummary('Goal: x\nFiles and artifacts:\n- src/a.ts (changed)', { files: ['src/a.ts', 'src/b.ts'] })
  eq(s.text.split('\n').filter((l) => l.includes('src/')), ['- src/a.ts (changed)', '- src/b.ts'], "unioned, the model's line kept")
})

await test('summaryMaxTokens: 6% of usable, 400 to 1000; plain stays 400', async () => {
  eq([3000, 10000, 25000, 100000].map((u) => compaction.summaryMaxTokens(u)), [400, 600, 1000, 1000], 'scaled')
  eq(compaction.summaryMaxTokens(100000, 'plain'), 400, 'plain')
})

await test('runCompaction: the sectioned answer is normalised; plain is stored as written', async () => {
  const answer = 'Goal: a\nNext:\n- b'
  const r = await compaction.runCompaction({ messages: big(12), usable: 1000, stored: null, tokenize: noCount, summarize: async () => answer })
  eq([r.structured, r.contextSummary.text], [true, 'Goal: a\nDecisions: none\nOpen questions: none\nFiles and artifacts: none\nNext:\n- b'], 'sections')
  const p = await compaction.runCompaction({ messages: big(12), usable: 1000, stored: null, tokenize: noCount, summarize: async () => ` ${answer} `, format: 'plain' })
  eq([p.structured, p.contextSummary.text], [false, answer], 'plain, trimmed')
  const none = await compaction.runCompaction({ messages: big(12), usable: 1000, stored: null, tokenize: noCount, summarize: async () => '   ' })
  eq([none.contextSummary, none.structured], [null, null], 'blank is no summary')
})

await test('runCompaction: under the threshold sends as planned, no summarizer call', async () => {
  const messages = chat(3)
  let called = 0
  const r = await compaction.runCompaction({ messages, usable: 1000, stored: null, tokenize: noCount, summarize: async () => { called++; return 'x' } })
  assert(r.messages === messages && !r.compacted && r.folded === 0 && r.contextSummary === null, 'passthrough')
  eq(called, 0, 'no model call')
})

await test('runCompaction: over the threshold summarizes the old turns, once, with the cap', async () => {
  const messages = big(12)
  const asked = []
  const r = await compaction.runCompaction({ messages, usable: 1000, stored: null, tokenize: noCount, summarize: async (req) => { asked.push(req); return 'S' } })
  eq(asked.length, 1, 'one call')
  eq(asked[0].maxTokens, compaction.SUMMARY_MAX_TOKENS, 'the cap')
  assert(asked[0].prompt.includes('New lines of conversation'), 'the summary prompt')
  assert(r.compacted && r.folded > 0, 'folded')
  eq(r.contextSummary, { text: 'S', upToMessageId: `m${r.folded - 1}` }, 'the summary to store')
  eq(r.messages[1].id, `compaction-m${r.folded - 1}`, 'the summary message after the head')
})

await test('runCompaction: a summarizer that throws or answers null cuts the old turns, stores nothing', async () => {
  for (const summarize of [async () => { throw new Error('busy') }, async () => null]) {
    const r = await compaction.runCompaction({ messages: big(12), usable: 1000, stored: null, tokenize: noCount, summarize })
    assert(r.compacted && r.folded > 0 && r.contextSummary === null, 'truncated')
    assert(!r.messages.some((m) => m.id.startsWith('compaction-')), 'no summary message')
  }
})

await test('runCompaction: the tokenizer total is used, and its throw is the host\'s', async () => {
  // 13 messages, a tiny total: fits by the tokenizer, not by the estimate.
  const r = await compaction.runCompaction({ messages: big(12), usable: 1000, stored: null, tokenize: async () => 13, summarize: async () => 'S' })
  assert(r.folded === 0 && r.contextSummary === null, 'measured, fits')
  let threw = false
  try {
    await compaction.runCompaction({ messages: big(12), usable: 1000, stored: null, tokenize: async () => { throw new Error('down') }, summarize: async () => 'S' })
  } catch {
    threw = true
  }
  assert(threw, 'propagates, so the host sends the original')
})

/**
 * Runs `turns` requests the way the task runner does (one runCompaction per
 * turn over the stored branch, the summary stored when one is written) and
 * reports each payload, so a test can check the prompt prefix carries over.
 */
async function compactTurns({ turns, userEvery = 0, usable = 20000 }) {
  const messages = [msg('sys', 'system'), msg('u0', 'user', 'do the task')]
  let stored = null
  let summaries = 0
  const payloads = []
  for (let turn = 1; turn <= turns; turn++) {
    messages.push({ id: `a${turn}`, role: 'assistant', content: `step ${turn}`, reasoningContent: 'r'.repeat(900), toolCalls: JSON.stringify([call(`c${turn}`, 'read_file')]) })
    messages.push({ id: `t${turn}`, role: 'tool', toolCallId: `c${turn}`, content: 'x'.repeat(2700) })
    if (userEvery && turn % userEvery === 0) messages.push(msg(`u${turn}`, 'user', `next ${turn}`))
    const r = await compaction.runCompaction({
      messages, usable, stored, tokenize: noCount,
      summarize: async () => { summaries++; return `Goal: g\nNext: n${turn}` },
    })
    if (r.contextSummary) stored = r.contextSummary
    payloads.push({ folded: r.folded, wire: r.messages.map((m) => JSON.stringify([m.role, m.content, m.reasoningContent ?? '', m.toolCalls ?? ''])) })
  }
  return { summaries, payloads }
}

/** Does `next` begin with every message of `prev`? */
const extends_ = (prev, next) => prev.every((m, i) => next[i] === m)

await test('compaction over many turns: one summary per fold, and the prefix carries over between folds', async () => {
  // A single agentic run, no new user message. Until 2026-12-07 the trigger
  // read the whole stored branch, so after the first fold every turn
  // summarized again and sent a new summary at the front: 0% prefix reuse.
  const { summaries, payloads } = await compactTurns({ turns: 40 })
  const folds = payloads.filter((p) => p.folded > 0).length
  assert(folds >= 2, `it does fold (${folds})`)
  assert(summaries === folds, `one summarizer call per fold (${summaries} for ${folds})`)
  assert(folds <= 40 / 3, `folds come in steps, not every turn (${folds} in 40)`)
  for (let i = 1; i < payloads.length; i++) {
    if (payloads[i].folded > 0) continue
    assert(extends_(payloads[i - 1].wire, payloads[i].wire), `turn ${i + 1} re-sent a changed prefix`)
  }
})

await test('compaction over many turns: trimming earlier turns holds still while a run goes on', async () => {
  // With earlier user turns to trim, no summary is needed; the trim's cut is
  // the last user message, so it moves only when the person writes again.
  // Until 2026-12-07 it stripped "until it fits", one message further each
  // turn, and the prefix broke part way down on every request.
  const { summaries, payloads } = await compactTurns({ turns: 40, userEvery: 8 })
  eq(summaries, 0, 'trimming was enough')
  const breaks = []
  for (let i = 1; i < payloads.length; i++) {
    if (!extends_(payloads[i - 1].wire, payloads[i].wire)) breaks.push(i + 1)
  }
  assert(breaks.every((turn) => turn === breaks[0] || turn % 8 === 0), `breaks only when the trigger is first crossed or a user message arrives: ${breaks}`)
  assert(breaks.length <= 1 + 40 / 8, `few breaks (${breaks})`)
})

await test('runManualCompaction: nothing, failed, or the summary to store', async () => {
  eq(await compaction.runManualCompaction({ messages: chat(1), usable: 1000, stored: null, tokenize: noCount, summarize: async () => 'S' }), { nothing: 'fits' }, 'fits')
  eq(await compaction.runManualCompaction({ messages: big(12), usable: 1000, stored: null, tokenize: noCount, summarize: async () => null }), { failed: true }, 'no summary')
  const r = await compaction.runManualCompaction({ messages: big(12), usable: 1000, stored: null, tokenize: noCount, summarize: async () => 'S' })
  assert(r.folded > 0 && r.contextSummary.text === 'S' && r.contextSummary.upToMessageId === `m${r.folded - 1}`, 'stored span')
})

console.log('\n-- the core is host-agnostic --')

await test('the core imports only its own files: no Svelte, no DOM, no node: built-ins', async () => {
  const files = fs.readdirSync(coreDir).filter((f) => f.endsWith('.mjs'))
  assert(files.length >= 6, `expected loop, tool-calls, timings, tool-call-parser, tool-result, chat-stream; found ${files}`)
  for (const f of files) {
    const src = fs.readFileSync(path.join(coreDir, f), 'utf8')
    const specs = [...src.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1] ?? m[2])
    for (const s of specs) assert(s.startsWith('./'), `${f} imports ${s}`)
    for (const g of ['window.', 'document.', 'localStorage', 'process.', 'require(']) {
      assert(!src.includes(g), `${f} uses ${g}, which not every host has`)
    }
  }
  return `${files.length} files`
})

await test('🔒 callToolTarget: a call_tool call is the call it carries, and nothing else is (U-S6)', async () => {
  const { callToolTarget } = await import('../../shared/agent-core/approval.mjs')
  eq(callToolTarget('call_tool', { name: 'delete_file', arguments: { path: 'a' } }), { name: 'delete_file', args: { path: 'a' } }, 'carried')
  eq(callToolTarget('call_tool', { name: ' write_file ' }), { name: 'write_file', args: {} }, 'no arguments are {}')
  eq(callToolTarget('call_tool', { name: 'write_file', arguments: ['x'] }), { name: 'write_file', args: {} }, 'an array is {}, as Nest reads it')
  for (const bad of [{}, { name: '' }, { name: 42 }, { name: 'call_tool' }, null, 'delete_file']) {
    eq(callToolTarget('call_tool', bad), null, `call_tool with ${JSON.stringify(bad)}`)
  }
  eq(callToolTarget('delete_file', { name: 'x' }), null, 'any other tool')
})

await test('teaching: an unknown tool is answered with the caller\'s real tool for the job, never one it lacks', () => {
  const have = ['read_file', 'list_files', 'view_image', 'run_python', 'web_search', 'web_fetch', 'ask_user', 'update_plan', 'use_skill', 'delete_file', 'write_file']
  const head = (n) => `Error: there is no tool named "${n}" here, so nothing was run.`
  eq(unknownToolText('cat', have), `${head('cat')} To read a file here, use read_file.`, 'a trained name')
  // Retired 2026-12-04 (unified-files Phase 2), and still in older chats' history.
  eq(unknownToolText('read_text_file', have), `${head('read_text_file')} To read a file here, use read_file.`, 'a retired name')
  eq(suggestTools('list_directory', have).tools, ['list_files'], 'a retired listing name')
  eq(unknownToolText('functions.read_file', have), `${head('functions.read_file')} Call it by its plain name: read_file.`, 'a namespace in front')
  eq(suggestTools('Read-Document', have).tools, ['read_file'], 'another spelling')
  assert(/use run_python\. There is no shell here/.test(unknownToolText('bash', have)), unknownToolText('bash', have))
  // Where the app has its own runner (Yellowscript), "bash" is its shell and
  // "python" its script tool, and nothing says there is no shell.
  const ys = ['ys_run_command', 'ys_run_script', 'ys_read_file']
  eq(unknownToolText('bash', ys), `${head('bash')} To run a command here, use ys_run_command.`, 'a shell name in Yellowscript')
  eq(unknownToolText('python', ys), `${head('python')} To run code here, use ys_run_script.`, 'a python name in Yellowscript')
  eq(unknownToolText('web_serach', have), `${head('web_serach')} Did you mean web_search?`, 'a typo')
  eq(suggestTools('TodoWrite', have).tools, ['update_plan'], 'case and separators ignored')
  // Only tools the caller has: without the first choice the second is
  // named; with neither, nothing from the trained list is.
  eq(suggestTools('save_file', ['create_document']).tools, ['create_document'], 'the second choice')
  eq(suggestTools('cat', ['run_python']).kind, 'none', 'no read tool: no false remedy')
  eq(suggestTools('grep', ['run_python']).kind, 'none', 'no search tool: no false remedy')
  // A generic word is no match: a move must never be pointed at a delete.
  assert(!suggestTools('move_file', have).tools.includes('delete_file'), JSON.stringify(suggestTools('move_file', have)))
  // The last resort: search_tools when it is there, else the names, else nothing.
  assert(/search_tools finds it/.test(unknownToolText('zzz', ['search_tools', 'call_tool'])), 'search_tools')
  eq(unknownToolText('zzz', ['a', 'b']), `${head('zzz')} The tools you have: a, b.`, 'the list')
  eq(unknownToolText('zzz', []), `${head('zzz')} No tools are available in this chat, so answer without one.`, 'none at all')
  const many = Array.from({ length: 20 }, (_, i) => `t${i}`)
  assert(/t14, and others in your tool list\.$/.test(unknownToolText('zzz', many)), unknownToolText('zzz', many))
  eq(unknownToolText('', have).includes('"(no name)"'), true, 'no name')
  eq(normalizeToolName('Read-File'), 'readfile', 'normalize')
})

console.log('\n-- stagnation --')

const cmd = (command) => ({ name: 'run_command', args: JSON.stringify({ command }), kind: 'command' })
const read = (path) => ({ name: 'read_file', args: JSON.stringify({ path }), kind: 'read' })
const write = (path) => ({ name: 'write_file', args: JSON.stringify({ path }), kind: 'write' })
const search = (pattern) => ({ name: 'grep', args: JSON.stringify({ pattern }), kind: 'search' })
/** One round of one call: check, record, endRound. */
function step(m, call, outcome) {
  const refused = m.check(call)
  m.record(call, refused ? { ok: false, refused: refused.reason } : outcome)
  return { refused, recovery: m.endRound() }
}

await test('stagnation: an error compares without its numbers, paths, positions and colours', () => {
  const a = errorSignature('\u001b[31msrc/routes/+page.svelte:12:5 Error: Cannot assign to constant\u001b[39m')
  const b = errorSignature('Error: Cannot assign to constant\n  at C:\\work\\app\\src\\lib\\quote.ts:40:2')
  eq(a, b, 'another file, another line')
  eq(
    errorSignature('Type error: Property "items" does not exist on type PageData (line 7)'),
    errorSignature('Type error: Property "total" does not exist on type PageData (line 19)'),
    'another name, another line',
  )
  eq(failureLine('\u2514  Operation failed.\n[39m'), 'Operation failed.', 'frames and lost colour codes are dropped')
  eq(errorSignature('\u2514\n[39m'), '', 'nothing but decoration: nothing to compare')
  eq(failureLine('building...\n3 modules\nnpm ERR! missing script: test\nnpm ERR! log at x'), 'npm ERR! missing script: test', 'the line that says what failed')
})

await test("stagnation: a command's action is its first words, whatever its flags", () => {
  const f = (c) => actionFamily('run_command', JSON.stringify({ command: c }), 'command')
  eq(f('npx sv add vitest --no-install'), f('npx sv add vitest=usages:unit --no-install --no-git-check'), 'settings and flags')
  eq(f('npx vitest run --reporter=json > out.json'), 'run_command:npx vitest run', 'a redirect ends it')
  assert(f('npm run check') !== f('npm run build'), 'different scripts are different actions')
  eq(actionFamily('read_file', '{"path":"a.ts"}', 'read'), 'read_file:a.ts', 'other tools: tool and target')
  // A leading cd says where, not what: these are three different actions.
  eq(f('cd Crestline && npm run check'), 'run_command:npm run check', 'cd && …')
  eq(f('cd /d Crestline && dir .svelte-kit'), 'run_command:dir .svelte-kit', 'cd /d && …')
  assert(f('cd app && npx svelte-kit sync') !== f('cd app && npm run check'), 'not all "cd app"')
  eq(f('cd app'), 'run_command:cd app', 'a cd alone is itself')
})

await test('stagnation (a): the same exact call is refused after the third time', () => {
  const m = createStagnationMonitor()
  for (let i = 0; i < STAGNATION_LIMITS.identicalCalls; i++) eq(m.check(read('a.ts')), null, `call ${i + 1}`)
  const refused = m.check(read('a.ts'))
  assert(refused && refused.reason === 'repeated' && /these exact arguments 3 times/.test(refused.refuse), JSON.stringify(refused))
})

await test('stagnation (a): the same error three times fires, with the edits in between', () => {
  const m = createStagnationMonitor()
  const fail = (line) => ({ ok: false, text: `src/routes/+page.svelte:${line}:3 Error: Cannot assign to constant` })
  eq(step(m, cmd('npm run check'), fail(10)).recovery, null, 'first')
  step(m, write('src/routes/+page.svelte'), { ok: true, writes: [{ path: 'src/routes/+page.svelte', after: 'v1' }] })
  eq(step(m, cmd('npx svelte-check'), fail(12)).recovery, null, 'second, by another command')
  step(m, write('src/routes/+page.svelte'), { ok: true, writes: [{ path: 'src/routes/+page.svelte', after: 'v2' }] })
  const { recovery } = step(m, cmd('npm run check'), fail(14))
  assert(recovery && recovery.detector === 'same-failure' && recovery.level === 1, JSON.stringify(recovery))
  assert(recovery.note.includes('cannot assign to constant') && recovery.note.includes(DEBUGGING_PROCEDURE), recovery.note)
})

await test('stagnation (a): one command failing three times with other flags and nothing changed fires', () => {
  const m = createStagnationMonitor()
  const fail = { ok: false, text: '\u2514' }
  eq(step(m, cmd('npx sv add vitest --no-install'), fail).recovery, null, '1')
  step(m, cmd('npx sv add --help'), { ok: true, text: 'usage' })
  eq(step(m, cmd('npx sv add vitest --no-install --no-git-check'), fail).recovery, null, '2')
  const { recovery } = step(m, cmd('npx sv add vitest --yes'), fail)
  assert(recovery?.detector === 'same-failure' && /npx sv add failed 3 times/.test(recovery.evidence), JSON.stringify(recovery))
  // With a write between the failures, the retries are not "the same".
  const m2 = createStagnationMonitor()
  step(m2, cmd('npm test'), { ok: false, text: '\u2514' })
  step(m2, write('a.ts'), { ok: true, writes: [{ path: 'a.ts', after: '1' }] })
  step(m2, cmd('npm test'), { ok: false, text: '\u2514' })
  step(m2, write('a.ts'), { ok: true, writes: [{ path: 'a.ts', after: '2' }] })
  eq(step(m2, cmd('npm test'), { ok: false, text: '\u2514' }).recovery, null, 'edits in between')
})

await test('stagnation (b): a file written back to an earlier version fires', () => {
  const m = createStagnationMonitor()
  eq(step(m, write('a.ts'), { ok: true, writes: [{ path: 'a.ts', before: 'A', after: 'B' }] }).recovery, null, 'A to B')
  const { recovery } = step(m, write('a.ts'), { ok: true, writes: [{ path: 'a.ts', after: 'A' }] })
  assert(recovery?.detector === 'oscillation' && recovery.evidence.includes('a.ts'), JSON.stringify(recovery))
  const m2 = createStagnationMonitor()
  step(m2, write('a.ts'), { ok: true, writes: [{ path: 'a.ts', before: 'A', after: 'B' }] })
  eq(step(m2, write('a.ts'), { ok: true, writes: [{ path: 'a.ts', after: 'C' }] }).recovery, null, 'A to B to C is progress')
})

await test('stagnation (c): rounds that find nothing new fire; a newly read file resets them', () => {
  const m = createStagnationMonitor()
  for (let i = 1; i < STAGNATION_LIMITS.noProgressRounds; i++) eq(step(m, search(`p${i}`), { ok: true }).recovery, null, `round ${i}`)
  step(m, read('new.ts'), { ok: true, reads: ['new.ts'] })
  for (let i = 1; i < STAGNATION_LIMITS.noProgressRounds; i++) eq(step(m, search(`q${i}`), { ok: true }).recovery, null, `again ${i}`)
  const { recovery } = step(m, search('last'), { ok: true })
  assert(recovery?.detector === 'no-progress', JSON.stringify(recovery))
})

await test('stagnation (d): a response going in a circle fires while it streams; varied reasoning does not', () => {
  const cycle = [
    'The sample test file fails the same way as mine does.',
    'The JSON output failed because of the Windows path handling.',
    'Let me try a different approach with the default reporter.',
    'Actually the default reporter already showed the whole error.',
    'Let me look more carefully at what that output said before.',
    'So the error is thrown at the describe call in the test file.',
  ].join(' ') + ' '
  const m = createStagnationMonitor()
  m.startResponse()
  let fired = null
  let cycles = 0
  while (!fired && cycles < 59) {
    cycles++
    for (let i = 0; i < cycle.length && !fired; i += 37) fired = m.reasoning(cycle.slice(i, i + 37))
  }
  assert(fired?.detector === 'reasoning-loop', 'never fired')
  assert(cycles <= 20, `fired only on cycle ${cycles}`)
  const quiet = createStagnationMonitor()
  quiet.startResponse()
  for (let i = 0; i < 400; i++) eq(quiet.reasoning(`Step ${i} looks at file number ${i} and finds the value ${i * 7} there. `), null, `sentence ${i}`)
})

await test('stagnation (e): reasoning that grows with nothing new, or keeps reversing, fires at the round end', () => {
  const m = createStagnationMonitor()
  m.startResponse()
  m.reasoning('x'.repeat(STAGNATION_LIMITS.theorizingChars))
  eq(step(m, search('runes'), { ok: true }).recovery?.detector, 'theorizing', 'at the limit')
  const m2 = createStagnationMonitor()
  m2.startResponse()
  m2.reasoning('x'.repeat(STAGNATION_LIMITS.theorizingChars - 1))
  eq(step(m2, search('runes'), { ok: true }).recovery, null, 'just under')
  const m3 = createStagnationMonitor()
  m3.startResponse()
  for (let i = 0; i < STAGNATION_LIMITS.reversals; i++) m3.reasoning(`Actually, let me reconsider option ${i}. `)
  // A habit of "actually" in a short stretch is not theorising (Ornith, 4k characters).
  eq(step(m3, search('runes'), { ok: true }).recovery, null, '8 reversals in a few hundred characters')
  const m3b = createStagnationMonitor()
  m3b.startResponse()
  for (let i = 0; i < STAGNATION_LIMITS.reversals; i++) m3b.reasoning(`Actually, let me reconsider option ${i}. ${'The runes resolve somewhere. '.repeat(70)}`)
  const r3 = step(m3b, search('runes'), { ok: true }).recovery
  assert(r3?.detector === 'theorizing' && /with 8 changes of mind/.test(r3.evidence), JSON.stringify(r3))
  const m4 = createStagnationMonitor()
  m4.startResponse()
  m4.reasoning('x'.repeat(STAGNATION_LIMITS.theorizingChars))
  eq(step(m4, read('fresh.ts'), { ok: true, reads: ['fresh.ts'] }).recovery, null, 'a new read is evidence')
})

await test('stagnation: recovery escalates: a note, then the action refused until new evidence, then a stop', () => {
  const m = createStagnationMonitor()
  const failing = (flag) => step(m, cmd(`npx sv add vitest --${flag}`), { ok: false, text: 'Error: no such add-on' })
  failing('a'); failing('b')
  const first = failing('c').recovery
  eq([first?.level, first?.stop], [1, false], 'level 1')
  failing('d'); failing('e')
  const second = failing('f').recovery
  eq([second?.level, second?.action], [2, 'run_command:npx sv add'], 'level 2 blocks the action')
  assert(/npx sv add will not run/.test(second.note), second.note)
  eq(m.check(cmd('npx sv add vitest --g'))?.reason, 'blocked', 'the same action is refused')
  eq(m.check(read('package.json')), null, 'a read is allowed')
  m.record(read('package.json'), { ok: true, reads: ['package.json'] })
  eq(m.check(cmd('npx sv add vitest --h')), null, 'new evidence lifts the refusal')
  m.record(cmd('npx sv add vitest --h'), { ok: false, text: 'Error: no such add-on' })
  m.endRound()
  failing('i')
  const third = failing('j').recovery
  eq([third?.level, third?.stop], [3, true], 'level 3 stops')
  assert(/I stopped because I was not making progress/.test(third.note) && /npx sv add: failed/.test(third.note), third.note)
  eq(m.firings.length, 3, 'all three recorded')
})

await test('stagnation: a refused call counts as another attempt, without quoting the refusal as an error', () => {
  const m = createStagnationMonitor()
  for (let i = 0; i < 3; i++) step(m, read('note.txt'), { ok: true, reads: ['note.txt'] })
  const { refused } = step(m, read('note.txt'), { ok: true })
  eq(refused?.reason, 'repeated', 'the 4th is refused')
  step(m, read('note.txt'), { ok: true })
  const { recovery } = step(m, read('note.txt'), { ok: true })
  assert(recovery?.detector === 'same-failure' && /read_file note\.txt failed 3 times/.test(recovery.evidence) && !/not run/i.test(recovery.evidence), JSON.stringify(recovery))
})

await test('stagnation: real headway since a firing (a write, and a command that now works) starts the next one over at level 1', () => {
  const m = createStagnationMonitor()
  const failing = (flag) => step(m, cmd(`npx sv add vitest --${flag}`), { ok: false, text: 'Error: no such add-on' })
  failing('a'); failing('b')
  eq(failing('c').recovery?.level, 1, 'first')
  step(m, write('src/lib/quote.ts'), { ok: true, writes: [{ path: 'src/lib/quote.ts', after: 'v1' }] })
  step(m, cmd('npm install'), { ok: true })
  const later = () => step(m, cmd(`npm run check -- --${'xyz'[later.n++]}`), { ok: false, text: 'Error: Cannot find module' })
  later.n = 0
  later(); later()
  eq(later().recovery?.level, 1, 'a new problem after headway is level 1 again')
  // Without headway in between, it climbs.
  later.n = 0
  const again = () => step(m, cmd(`npm run check -- --${'pqr'[again.n++]}`), { ok: false, text: 'Error: Cannot find module' })
  again.n = 0
  again(); again()
  eq(again().recovery?.level, 2, 'the same problem again climbs')
})

await test("stagnation: the evidence is in no one's voice; the model reads 'you', the person reads 'I'", () => {
  const m = createStagnationMonitor({ reversalChars: 0 })
  const all = []
  for (let n = 0; n < 3; n++) {
    m.startResponse()
    for (let i = 0; i < STAGNATION_LIMITS.reversals; i++) m.reasoning(`Actually, option ${n}-${i}. `)
    all.push(step(m, search(`q${n}`), { ok: true }).recovery)
  }
  for (const r of all) assert(!/\b(you|your|I)\b/.test(r.evidence), r.evidence)
  assert(/^\[You seem to be stuck\./.test(all[0].note), all[0].note)
  assert(all[2].stop && /^I stopped because I was not making progress\. \d+k characters of reasoning/.test(all[2].note), all[2].note)
  assert(!/\byou have\b/i.test(all[2].note), all[2].note)
})

await test('stagnation: no-progress at level 2 pauses searches, not writes', () => {
  const m = createStagnationMonitor({ noProgressRounds: 2 })
  step(m, search('a'), { ok: true }); step(m, search('b'), { ok: true })
  step(m, search('c'), { ok: true }); const r = step(m, search('d'), { ok: true }).recovery
  eq([r?.level, r?.action], [2, 'kind:search'], 'searches')
  eq(m.check(search('e'))?.reason, 'blocked', 'a search is paused')
  eq(m.check(write('a.ts')), null, 'a write is not')
})

await test('stagnation: with a web tool, the notes say to look it up, and a lookup is never paused', () => {
  const plain = createStagnationMonitor({ noProgressRounds: 2 })
  step(plain, search('a'), { ok: true })
  const quiet = step(plain, search('b'), { ok: true }).recovery
  assert(quiet && !/web_search/.test(quiet.note), 'no web tool: no lookup in the note')

  const m = createStagnationMonitor({ noProgressRounds: 2 }, { lookupTools: ['web_search', 'web_fetch'] })
  step(m, search('a'), { ok: true })
  const r1 = step(m, search('b'), { ok: true }).recovery
  eq(r1?.level, 1, 'level 1')
  assert(/look up its current documentation with web_search/.test(r1.note), r1.note)
  step(m, search('c'), { ok: true })
  const r2 = step(m, search('d'), { ok: true }).recovery
  eq([r2?.level, r2?.action], [2, 'kind:search'], 'searches are paused')
  assert(/look it up with web_search/.test(r2.note), r2.note)
  const web = { name: 'web_search', args: JSON.stringify({ source: 'web', query: 'sveltekit 3 $lib' }), kind: 'search' }
  eq(m.check(web), null, 'web_search is a search, but not paused')
  m.record(web, { ok: true, text: 'SvelteKit 3: $lib is now the #lib package import' })
  eq(m.check(search('e')), null, 'what it found lifts the pause')
  const viaCatalog = { name: 'call_tool', args: JSON.stringify({ name: 'web_fetch', arguments: { url: 'https://svelte.dev' } }), kind: 'read' }
  eq(m.check(viaCatalog), null, 'through call_tool too')
})

await test('stagnation: a new lookup is progress; the same one again is not', () => {
  const m = createStagnationMonitor({ noProgressRounds: 3 }, { lookupTools: ['web_search'] })
  const web = (q) => ({ name: 'web_search', args: JSON.stringify({ query: q }), kind: 'search' })
  for (const q of ['a', 'b', 'c', 'd']) eq(step(m, web(q), { ok: true }).recovery, null, `new query ${q}`)
  step(m, web('d'), { ok: true }); step(m, web('d'), { ok: true })
  assert(step(m, web('d'), { ok: true }).recovery?.detector === 'no-progress', 'the same query is not news')
})

await test('stagnation (f): a tool call whose arguments repeat one stretch fires while it streams', () => {
  const m = createStagnationMonitor()
  m.startResponse()
  const start = '{"command":"npx sv add vitest=\\"usages:unit\\" --no-install --no-git-check","cwd":"Crestline","answer":"'
  let r = m.toolArguments(0, start, 'command')
  eq(r, null, 'a normal start')
  // What a small model does when it falls into a loop inside a value.
  const loop = 'unit testing, '
  let fired = null
  for (let i = 0; i < 400 && !fired; i++) fired = m.toolArguments(0, loop, 'command')
  assert(fired && fired.detector === 'argument-loop' && fired.level === 1, JSON.stringify(fired))
  assert(/"unit testing,"/.test(fired.note) && /Send a short, complete call/.test(fired.note), fired.note)
  assert(!fired.stop, 'level 1 asks again')
})

await test('stagnation (f): a long, real file is not a loop; whitespace without end is', () => {
  const m = createStagnationMonitor()
  m.startResponse()
  const lines = []
  for (let i = 0; i < 300; i++) lines.push(`  .row-${i} { margin: ${i % 7}px; padding: ${(i * 3) % 11}px; }`)
  const content = JSON.stringify({ path: 'src/app.css', content: lines.join('\n') })
  for (let i = 0; i < content.length; i += 40) eq(m.toolArguments(0, content.slice(i, i + 40), 'write'), null, `chunk ${i}`)
  eq(repeatingTail('ab'.repeat(2000), 2000, 400), 'ab', 'the repeating stretch')
  eq(repeatingTail('x'.repeat(100), 2000, 400), null, 'too short to tell')
  m.startResponse()
  m.toolArguments(1, '{"path":"a.ts","content":"', 'write')
  let fired = null
  for (let i = 0; i < 100 && !fired; i++) fired = m.toolArguments(1, ' '.repeat(50), 'write')
  assert(fired && /whitespace over and over/.test(fired.note), JSON.stringify(fired))
})

await test('stagnation (f): it escalates like the others, and a new response starts the count again', () => {
  const m = createStagnationMonitor()
  const spin = (index) => {
    let fired = null
    for (let i = 0; i < 400 && !fired; i++) fired = m.toolArguments(index, 'again and again ', 'command')
    return fired
  }
  m.startResponse()
  eq(spin(0)?.level, 1, 'first')
  m.startResponse()
  const second = spin(0)
  eq([second?.level, second?.action], [2, 'kind:command'], 'second pauses that kind')
  m.startResponse()
  assert(spin(0)?.stop === true, 'third stops the run')
})

console.log('\n-- lookup --')

await test('lookup: a range gives its major version; what is not a version gives none', () => {
  eq(['^3.2.0', '~1.2', '>=2 <4', '5', 'v6.1.0', '3.x'].map(majorOf), [3, 1, 2, 5, 6, 3], 'versions')
  eq(['latest', '*', 'workspace:*', 'file:../x', 'github:a/b', 'next'].map(majorOf), [null, null, null, null, null, null], 'not versions')
})

await test('lookup: the Crestline scaffold (SvelteKit 3, Vite 8) is flagged; known versions are not', () => {
  const crestline = {
    devDependencies: { '@sveltejs/kit': '^3.2.0', svelte: '^5.57.3', typescript: '^6.0.3', vite: '^8.3.8', vitest: '^5.1.0', 'left-pad': '^9.0.0' },
  }
  const found = newerThanKnown(crestline.devDependencies).map((f) => f.name)
  eq(found, ['@sveltejs/kit', 'typescript', 'vite', 'vitest'], 'past the known majors; unknown packages are left alone')
  const note = manifestNote(JSON.stringify(crestline), ['web_search'])
  assert(/@sveltejs\/kit \^3\.2\.0/.test(note) && /with web_search/.test(note), note)
  eq(manifestNote(JSON.stringify(crestline), ['read_file']), '', 'no web tool: no note')
  eq(manifestNote(JSON.stringify({ dependencies: { svelte: '^5.0.0' } }), ['web_search']), '', 'nothing newer: no note')
  eq(manifestNote('{ not json', ['web_search']), '', 'a manifest that does not parse: no note')
  assert(Object.isFrozen(KNOWN_MAJORS), 'the table is frozen')
})

await test('lookup: the prompt line is only for a host with a web tool, and names what it has', () => {
  eq(lookupGuidance(['read_file', 'run_python']), '', 'no web tool')
  const both = lookupGuidance(['web_search', 'web_fetch'])
  assert(/with web_search and read the page with web_fetch/.test(both), both)
  assert(/newer\s+versions/.test(both), both)
  assert(!/web_fetch/.test(lookupGuidance(['web_search'])), 'never names a tool it lacks')
})

console.log('\n-- working state --')

await test('working state: files, open errors, what was found and the plan, built from the calls alone', () => {
  const ws = createWorkingState()
  assert(ws.empty, 'empty at first')
  ws.observe(read('src/lib/quote.ts'), { ok: true, text: 'export function calculateQuote(config) {\n  const rate = FACILITY_RATES[config.facilityType]', reads: ['src/lib/quote.ts'] })
  ws.observe(cmd('npm run check'), { ok: false, text: 'src/routes/+page.svelte:12:5 Error: Cannot assign to constant' })
  ws.observe(cmd('npm run check'), { ok: false, text: 'src/routes/+page.svelte:30:5 Error: Cannot assign to constant' })
  ws.observe(write('src/routes/+page.svelte'), { ok: true, writes: [{ path: 'src/routes/+page.svelte' }] })
  ws.observe(write('src/lib/quote.test.ts'), { ok: true, writes: [{ path: 'src/lib/quote.test.ts', isNew: true }] })
  ws.observe({ name: 'note', args: '{}', kind: 'other' }, { ok: true, note: 'Tests use Vitest; the check is npm run check.' })
  ws.setPlan([{ text: 'Write the estimator', status: 'done' }, { text: 'Make the check pass', status: 'in_progress' }, { text: 'Drop it', status: 'skipped' }])
  const text = ws.render()
  assert(text.startsWith(WORKING_STATE_HEADER), text)
  assert(/created src\/lib\/quote\.test\.ts/.test(text) && /changed src\/routes\/\+page\.svelte/.test(text), text)
  assert(/Error: Cannot assign to constant \(run_command npm run check, 2 times\)/.test(text), text)
  assert(/read_file src\/lib\/quote\.ts: export function calculateQuote/.test(text), text)
  assert(/Tests use Vitest/.test(text), text)
  assert(/Make the check pass \(in progress\)/.test(text) && !/Write the estimator|Drop it/.test(text), text)
})

await test('working state: an error is closed when the same action succeeds; the record stays under its cap', () => {
  const ws = createWorkingState({ maxChars: 400 })
  ws.observe(cmd('npm run check'), { ok: false, text: 'Error: Cannot assign to constant' })
  ws.observe(cmd('npm run check --verbose'), { ok: true, text: 'svelte-check found 0 errors' })
  const text = ws.render()
  assert(!/Open errors/.test(text) && /Fixed:\n- Error: Cannot assign to constant/.test(text), text)
  for (let i = 0; i < 30; i++) ws.observe(search(`pattern${i}`), { ok: true, text: `match ${i} in a file that says something long enough to take room` })
  assert(ws.render().length <= 400, `${ws.render().length} characters`)
  assert(/pattern29/.test(ws.render()) && !/pattern0:/.test(ws.render()), 'the newest discoveries are kept')
})

await test('working state: what each written file exports, kept after its write call is trimmed', () => {
  const ws = createWorkingState()
  const derive = 'export function todayISO(): string {\n  return ""\n}\nexport const views = (projects: P[], tasksOf: (id: string) => T[]) => []\nexport interface Milestone { id: string }\nfunction hidden() {}\n'
  const modal = '<script lang="ts">\n\tlet {\n\t\topen = $bindable(false),\n\t\ttitle,\n\t}: { open: boolean; title: string; onSubmit?: (d: FormData) => void } = $props();\n</script>\n'
  const nest = "#[tauri::command]\npub async fn nest_request(\n    shell: State<'_, Shell>,\n    path: String,\n) -> Result<(), String> {}\npub struct Shell {}\nfn private() {}\n"
  ws.observe(write('src/lib/derive.ts'), { ok: true, writes: [{ path: 'src/lib/derive.ts', isNew: true, after: derive }] })
  ws.observe(write('src/lib/Modal.svelte'), { ok: true, writes: [{ path: 'src/lib/Modal.svelte', isNew: true, after: modal }] })
  ws.observe(write('shell/src/nest.rs'), { ok: true, writes: [{ path: 'shell/src/nest.rs', isNew: true, after: nest }] })
  const text = ws.render()
  assert(/src\/lib\/derive\.ts: todayISO\(\), views\(projects, tasksOf\), interface Milestone/.test(text), text)
  assert(/src\/lib\/Modal\.svelte: props \{ open, title \}/.test(text), text)
  assert(/shell\/src\/nest\.rs: nest_request\(shell, path\), struct Shell/.test(text), text)
  assert(!/hidden|private/.test(text), 'only what is exported')
  eq(ws.facts().files[0], { path: 'src/lib/derive.ts', state: 'created', exports: 'todayISO(), views(projects, tasksOf), interface Milestone' }, 'facts carry them')

  // An edit whose resulting text is unknown (call-kind marks its arguments with NUL): unknown, not stale.
  ws.observe(write('src/lib/derive.ts'), { ok: true, writes: [{ path: 'src/lib/derive.ts', after: 'edit_file\u0000{}' }] })
  assert(!/derive\.ts: /.test(ws.render()), ws.render())
  // Deleted: gone from the exports.
  ws.observe(write('shell/src/nest.rs'), { ok: true, writes: [{ path: 'shell/src/nest.rs', isDeleted: true, after: '' }] })
  assert(!/nest_request/.test(ws.render()), ws.render())
})

await test('working state: exports by language, names alone when the signatures do not fit, and the record under its cap', () => {
  eq(exportsOf('jobs.py', 'def run(a, b=1):\n    pass\nclass Job:\n    pass\ndef _private():\n    pass\n'), 'run(a, b), class Job', 'Python: public top-level defs and classes')
  eq(exportsOf('notes.md', '# export function x() {}'), '', 'not source')
  eq(exportsOf('a.ts', "export { a, b as c, type D }\nexport default {}\n"), 'a, c, D, default', 'export lists and a default')
  const many = Array.from({ length: 30 }, (_, i) => `export function helperNumber${i}(first: string, second: number) {}`).join('\n')
  const line = exportsOf('big.ts', many)
  assert(/^helperNumber0, helperNumber1, /.test(line) && / \+\d+ more$/.test(line), line)
  const ws = createWorkingState()
  for (let i = 0; i < 20; i++) ws.observe(write(`src/f${i}.ts`), { ok: true, writes: [{ path: `src/f${i}.ts`, isNew: true, after: many }] })
  const text = ws.render()
  assert(text.length <= 1600, `${text.length} characters`)
  assert(/src\/f19\.ts: helperNumber0/.test(text) && !/src\/f0\.ts: /.test(text), 'the newest files keep their exports')
})

console.log('\n-- call kinds (call-kind.mjs) --')

const NEST_CLASSES = {
  write_file: 'write', edit_file: 'write', delete_file: 'destructive', create_document: 'write',
  read_file: 'read', read_text_file: 'read', search_files: 'read', web_search: 'network',
  web_fetch: 'network', run_python: 'write', artifact_edit: 'write', artifact_create: 'write',
  fs_delete_file: 'destructive', terminal_run: 'execute',
}
const classOf = (name) => NEST_CLASSES[name] ?? null
const kindOf = (name, args = {}) => classifyToolCall(call('k', name, JSON.stringify(args)), classOf)

await test('call kinds: each class becomes the kind run state counts, with what it read or wrote', () => {
  const w = kindOf('write_file', { path: 'a.txt', content: 'hi' })
  eq([w.kind, w.writes], ['write', [{ path: 'a.txt', after: 'hi' }]], 'a full write carries its content')
  const e = kindOf('edit_file', { path: 'a.txt', edits: [] })
  eq([e.kind, e.writes[0].path, e.writes[0].after.startsWith('edit_file')], ['write', 'a.txt', true], 'an edit carries its arguments')
  eq(kindOf('delete_file', { path: 'a.txt' }).writes, [{ path: 'a.txt', isDeleted: true, after: '' }], 'a delete')
  eq(kindOf('fs_delete_file', { path: 'b' }).writes[0].isDeleted, true, "Twig's delete")
  eq(kindOf('create_document', { title: 'Notes', content: 'x' }).writes, [{ path: 'Notes', isNew: true, after: 'x' }], 'a create')
  eq(kindOf('artifact_edit', { id: 'a1', path: 'index.html', old_string: 'x', new_string: 'y' }).writes[0].path, 'artifact:a1/index.html', 'an artifact file')
  eq([kindOf('read_file', { path: 'r.md' }).kind, kindOf('read_file', { path: 'r.md' }).reads], ['read', ['r.md']], 'a read')
  eq(kindOf('search_files', { pattern: 'x' }).kind, 'search', 'a read-class search')
  eq(kindOf('web_search', { query: 'x' }).kind, 'search', 'a web search')
  eq([kindOf('web_fetch', { url: 'https://x' }).kind, kindOf('web_fetch', { url: 'https://x' }).reads], ['read', ['https://x']], 'a fetch reads its URL')
  eq(kindOf('run_python', { code: 'print(1)' }).kind, 'command', 'run_python is a command, whatever its class')
  eq(kindOf('terminal_run', { command: 'ls' }).kind, 'command', 'an execute-class tool')
  eq(kindOf('artifact_check', { id: 'a' }).kind, 'diagnostics', 'artifact_check checks')
  eq([kindOf('ask_user').kind, kindOf('update_plan').kind, kindOf('search_tools').kind], ['other', 'other', 'other'], 'host tools')
  eq(kindOf('mystery_tool', { path: 'p' }).kind, 'read', 'unknown reads as read, as classifyTool does')
  const wrapped = kindOf('call_tool', { name: 'write_file', arguments: { path: 'w.txt', content: 'c' } })
  eq([wrapped.name, wrapped.kind, wrapped.writes[0].path], ['write_file', 'write', 'w.txt'], 'call_tool is unwrapped')
  eq(kindOf('write_file', 'not json').writes, [], 'unreadable arguments: a write with no target')
})

await test("call kinds: Twig's fs_* tools, classed by Nest's own table", async () => {
  const { classifyTool, CLIENT_APPS } = await import('../daemon/tools-definitions.mjs')
  const twig = (name, args) => classifyToolCall(call('k', name, JSON.stringify(args)), classifyTool)
  const kinds = Object.fromEntries(CLIENT_APPS.find((a) => a.id === 'twig').toolNames.map((n) => [n, twig(n, { path: 'notes/a.md', pattern: 'a' }).kind]))
  eq(kinds, {
    fs_read_file: 'read', fs_write_file: 'write', fs_edit_file: 'write', fs_list_directory: 'search',
    fs_search_files: 'search', fs_get_file_info: 'read', fs_create_directory: 'write', fs_delete_file: 'write',
  }, 'every Twig tool')
  eq(twig('fs_write_file', { path: 'a.md', content: 'v2' }).writes, [{ path: 'a.md', after: 'v2' }], 'a full write')
  eq(twig('fs_create_directory', { path: 'out' }).writes[0].isNew, true, 'a new folder')
  eq(twig('fs_delete_file', { path: 'a.md' }).writes[0].isDeleted, true, 'a delete')
  eq(twig('fs_read_file', { path: 'a.md' }).reads, ['a.md'], 'a read')
})

console.log('\n-- run state in the loop (run-state.mjs) --')

const fails = (text) => async () => ({ text, isError: true })
const cmdCall = (id, command) => call(id, 'terminal_run', JSON.stringify({ command }))
const runStatePort = (extra = {}) => ({ classOf, ...extra })

await test('run state: a host without it runs a fifth identical call, as before', async () => {
  const same = async (acc) => { acc.toolCalls = [call('c', 'read_file', '{"path":"a"}')] }
  const h = harness({ maxTurns: 5, turns: [same, same, same, same, same] })
  await h.done
  eq(h.calls.filter((c) => c.startsWith('execute:')).length, 5, 'every call ran')
})

await test('run state: a fourth identical call is answered, not run, and raises no permission card', async () => {
  let n = 0
  const same = async (acc) => { acc.toolCalls = [call(`c${n++}`, 'read_file', '{"path":"a"}')] }
  const h = harness({ maxTurns: 4, turns: [same, same, same, same], runState: runStatePort() })
  await h.done
  eq(h.calls.filter((c) => c.startsWith('execute:')).length, 3, 'three ran')
  assert(!h.calls.includes('approve:c3'), 'the refused call never reached the gate')
  assert(/Not run: you have called read_file with these exact arguments 3 times/.test(h.toolResults[3].content), h.toolResults[3].content)
  eq(h.toolResults.length, 4, 'the refused call is still answered')
})

await test('run state: a repeated failure leaves one note on the next request only, after the plan note', async () => {
  let n = 0
  const failing = async (acc) => { acc.toolCalls = [cmdCall(`c${n}`, `npm run build --try ${n++}`)] }
  const h = harness({
    maxTurns: 6,
    turns: [failing, failing, failing, async () => {}, failing],
    execute: fails('Error: Cannot find module "vite"'),
    plan: { steps: [S('Build it', 'in_progress')] },
    runState: runStatePort(),
  })
  await h.done
  const fourth = lastSent(h, 3).content
  assert(fourth.startsWith(planTailNote([S('Build it', 'in_progress')])), `plan note first: ${fourth}`)
  assert(/\[You seem to be stuck\. The same error came back 3 times/.test(fourth), fourth)
  assert(!/You seem to be stuck/.test(String(lastSent(h, 4).content)), 'owed once, not carried on')
  const fired = h.calls.filter((c) => c === 'askContinue:stuck').length
  eq(fired, 0, 'level 1 does not ask')
})

await test('run state: each turn hands the host what was recorded so far; without run state, null (Phase 4, C3)', async () => {
  let n = 0
  const failing = async (acc) => { acc.toolCalls = [cmdCall(`c${n}`, `npm run build --try ${n++}`)] }
  const h = harness({ maxTurns: 4, turns: [failing, async () => {}], execute: fails('Error: Cannot find module "vite"'), runState: runStatePort() })
  await h.done
  eq(h.sentFacts[0], { files: [], errors: [] }, 'nothing recorded before the first call')
  eq(h.sentFacts[1].errors.length, 1, 'the open error, on the next turn')
  assert(/Cannot find module "vite"/.test(h.sentFacts[1].errors[0]), h.sentFacts[1].errors[0])
  const off = harness({ turns: [async () => {}] })
  await off.done
  eq(off.sentFacts, [null], 'no run state: null')
})

await test('working state facts(): the files with their state and the open errors, nothing else', () => {
  const ws = createWorkingState()
  ws.observe(write('a.ts'), { ok: true, writes: [{ path: 'a.ts', isNew: true }] })
  ws.observe(write('b.ts'), { ok: true, writes: [{ path: 'b.ts' }] })
  ws.observe(cmd('npm test'), { ok: false, text: 'Error: expected 2 got 3' })
  ws.observe(read('c.ts'), { ok: true, text: 'export const c = 1' })
  eq(ws.facts(), { files: [{ path: 'a.ts', state: 'created' }, { path: 'b.ts', state: 'changed' }], errors: ['Error: expected 2 got 3 (run_command npm test)'] }, 'facts')
})

await test('the summarizer is told the recorded facts, and every recorded file survives its answer (C3)', async () => {
  const facts = { files: [{ path: 'src/a.ts', state: 'created' }, { path: 'src/b.ts', state: 'changed' }], errors: ['Error: boom (run_command npm test)'] }
  const p = compaction.summaryPrompt('', [msg('a')], 'sections', facts)
  assert(/Recorded by the app during this run/.test(p) && p.includes('- src/a.ts (created)') && p.includes('- Error: boom (run_command npm test)'), p)
  assert(p.indexOf('Recorded by the app') < p.indexOf('New lines of conversation'), 'before the lines')
  assert(!/Recorded by the app/.test(compaction.summaryPrompt('', [msg('a')], 'plain', facts)), 'the plain row is the old prompt')
  assert(!/Recorded by the app/.test(compaction.summaryPrompt('', [msg('a')], 'sections', { files: [], errors: [] })), 'nothing recorded: no block')
  const asked = []
  const r = await compaction.runCompaction({
    messages: big(12), usable: 1000, stored: null, tokenize: noCount, facts,
    summarize: async (req) => { asked.push(req.prompt); return 'Goal: g\nFiles and artifacts:\n- src/a.ts, the new module' },
  })
  assert(asked[0].includes('- src/b.ts (changed)'), 'told')
  eq(r.contextSummary.text.split('\n').filter((l) => l.includes('src/')), ['- src/a.ts, the new module', '- src/b.ts'], 'the dropped file is put back')
})

await test('run state: level 2 refuses the stuck action before the gate; another action still runs', async () => {
  let n = 0
  const failing = async (acc) => { acc.toolCalls = [cmdCall(`c${n}`, `npm run build --try ${n++}`)] }
  const other = async (acc) => { acc.toolCalls = [cmdCall('ok1', 'npm install vite')] }
  const recoveries = []
  const h = harness({
    maxTurns: 10,
    turns: [failing, failing, failing, failing, failing, failing, failing, other],
    execute: async (c) => (c.id === 'ok1' ? { text: 'added 1 package', isError: false } : fails('Error: Cannot find module "vite"')()),
    runState: runStatePort({ onRecovery: (r) => recoveries.push(r.level) }),
  })
  await h.done
  eq(recoveries, [1, 2], 'two firings')
  assert(/will not run/.test(lastSent(h, 6).content), `the level 2 note: ${lastSent(h, 6).content}`)
  assert(!h.calls.includes('execute:c6') && !h.calls.includes('approve:c6'), 'the paused action did not run or ask')
  assert(/Not run: this repeats what has already failed \(npm run build\)/.test(h.toolResults[6].content), h.toolResults[6].content)
  assert(h.calls.includes('execute:ok1'), 'a different command runs')
})

await test('run state: level 3 asks the person with the summary; "no" saves it as the answer', async () => {
  let n = 0
  const failing = async (acc) => { acc.toolCalls = [cmdCall(`c${n}`, `npm run build --try ${n++}`)] }
  const asked = []
  const h = harness({
    maxTurns: 20,
    turns: Array.from({ length: 12 }, () => failing),
    execute: fails('Error: Cannot find module "vite"'),
    askContinue: (reason) => { asked.push(reason); return false },
    runState: runStatePort(),
  })
  await h.done
  eq(asked.length, 1, 'asked once')
  eq(asked[0].kind, 'stuck', 'as a stuck run, not the turn limit')
  assert(/^I stopped because I was not making progress\./.test(asked[0].summary), asked[0].summary)
  eq(h.saved.at(-1).content, asked[0].summary, 'the summary is the last saved turn')
  eq(count(h.calls, 'onFlowComplete'), 1, 'the flow completes once')
  eq(h.calls.slice(h.calls.indexOf('askContinue:stuck') + 1), ['createAssistantMessage', 'onAssistantTurnComplete', 'onTurnComplete', 'onFlowComplete'], 'a new assistant message holds it')
})

await test('run state: level 3 "yes" goes on with a note to change approach', async () => {
  let n = 0
  const failing = async (acc) => { acc.toolCalls = [cmdCall(`c${n}`, `npm run build --try ${n++}`)] }
  const asked = []
  const h = harness({
    maxTurns: 20,
    turns: [...Array.from({ length: 9 }, () => failing), async () => {}],
    execute: fails('Error: Cannot find module "vite"'),
    askContinue: (reason) => { asked.push(reason); return true },
    runState: runStatePort(),
  })
  await h.done
  eq(asked.length, 1, 'asked once')
  eq(lastSent(h, 9).content, continueAfterStuckNote(asked[0].evidence), 'the next request carries the note')
})

await test('run state: working state rides only once the host has trimmed, and never enters the history', async () => {
  let trimmed = false
  const turns = [
    async (acc) => { acc.toolCalls = [call('w', 'write_file', '{"path":"out.txt","content":"x"}')] },
    async (acc) => { trimmed = true; acc.toolCalls = [call('r', 'read_file', '{"path":"in.md"}')] },
    async () => {},
  ]
  const h = harness({ turns, execute: async () => ({ text: 'Quarterly totals: 4 rows', isError: false }), runState: runStatePort({ trimmed: () => trimmed }) })
  await h.done
  eq(lastSent(h, 1).role, 'tool', 'nothing at the tail before trimming')
  const tail = lastSent(h, 2)
  assert(tail.role === 'user' && tail.content.startsWith(WORKING_STATE_HEADER), String(tail.content))
  assert(/created|changed out\.txt/.test(tail.content) && /read_file in\.md: Quarterly totals/.test(tail.content), tail.content)
  assert(!h.messages.some((m) => typeof m.content === 'string' && m.content.startsWith(WORKING_STATE_HEADER)), 'never pushed into the history')
})

await test('run state: a denied call is not a failure, and a denied write is not a change', async () => {
  let trimmed = true
  let n = 0
  const writing = async (acc) => { acc.toolCalls = [call(`w${n}`, 'write_file', `{"path":"f${n++}.txt","content":"x"}`)] }
  const h = harness({ maxTurns: 4, turns: [writing, writing, writing, async () => {}], approve: () => false, runState: runStatePort({ trimmed: () => trimmed }) })
  await h.done
  const sentTails = h.sentMessages.map((m) => m.at(-1)).filter((m) => m.role === 'user' && m.content !== 'hello')
  eq(sentTails.length, 0, 'no stagnation note and no working state from denials alone')
})

await test('run state: an answered ask_user is new evidence (p1-two-unknowns, a run that passed, 2026-12-01)', async () => {
  // Its shape: empty searches, a question answered, an empty search, a second
  // question answered, another search. Before the fix, "no progress in 6
  // rounds" fired on a run that was doing what the task asked.
  const queries = ['hourly rate', 'rate price fee billing', 'rate', 'billing rate', 'fee']
  let n = 0
  const searching = async (acc) => { acc.toolCalls = [call(`s${n}`, 'memory_search', JSON.stringify({ query: queries[n++] }))] }
  const asking = (id) => async (acc) => { acc.toolCalls = [call(id, 'ask_user', JSON.stringify({ question: 'What rate?' }))] }
  const recoveries = []
  const h = harness({
    maxTurns: 10,
    turns: [searching, searching, searching, asking('q1'), searching, asking('q2'), searching, async () => {}],
    execute: async () => ({ text: 'Nothing has been remembered about this user yet.', isError: false }),
    ask: () => ({ text: '$92.50' }),
    runState: runStatePort({ onRecovery: (r) => recoveries.push(r.detector) }),
  })
  await h.done
  eq(recoveries, [], 'no firing')
  // Control: the same number of rounds with no answers does fire.
  let m = 0
  const searchingOnly = async (acc) => { acc.toolCalls = [call(`t${m}`, 'memory_search', JSON.stringify({ query: `q${m++}` }))] }
  const control = []
  const c = harness({ maxTurns: 10, turns: Array.from({ length: 7 }, () => searchingOnly), execute: async () => ({ text: 'Nothing.', isError: false }), runState: runStatePort({ onRecovery: (r) => control.push(r.detector) }) })
  await c.done
  eq(control, ['no-progress'], 'control fires')
})

await test('run state: different scripts failing differently are not one action failing (Qwen3-4B p1-two-unknowns, 2026-12-01)', async () => {
  const py = (id, code) => call(id, 'run_python', JSON.stringify({ code }))
  const scripts = [
    ['p1', "import pandas as pd\ndf = pd.read_csv('hours.csv')\nprint(df['Hours'])", "KeyError: 'Hours'"],
    ['p2', "import pandas as pd\ndf = pd.read_csv('hours.csv')\n  total = 1", 'IndentationError: unexpected indent'],
    ['p3', "import pandas as pd\nreturn 1", "SyntaxError: 'return' outside function"],
  ]
  let i = 0
  const turn = async (acc) => { const [id, code] = scripts[i++]; acc.toolCalls = [py(id, code)] }
  const fired = []
  const h = harness({
    maxTurns: 6,
    turns: [turn, turn, turn, async (acc) => { acc.toolCalls = [py('ok', "print(open('hours.csv').read())")] }, async () => {}],
    execute: async (c) => c.id === 'ok' ? { text: 'date,task,hours', isError: false } : { text: `Traceback (most recent call last):\n${scripts.find(([id]) => id === c.id)[2]}`, isError: true },
    runState: runStatePort({ trimmed: () => true, onRecovery: (r) => fired.push(r.evidence) }),
  })
  await h.done
  eq(fired, [], 'no firing: three rewrites, three different errors')
  const last = lastSent(h, 4).content
  assert(!/Open errors/.test(last) && /Fixed:/.test(last), `a working rewrite closes the errors in working state: ${last}`)

  // The same error from three different scripts still fires, by its signature.
  let j = 0
  const same = async (acc) => { acc.toolCalls = [py(`s${j}`, `import pandas as pd\nx = ${j++}\nprint(df)`)] }
  const fired2 = []
  const g = harness({ maxTurns: 4, turns: [same, same, same, async () => {}], execute: async () => ({ text: "NameError: name 'df' is not defined", isError: true }), runState: runStatePort({ onRecovery: (r) => fired2.push(r.detector) }) })
  await g.done
  eq(fired2, ['same-failure'], 'the identical error fires')
})

console.log('\n-- run state: the streaming detectors --')

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' })

await test('streaming: a reasoning loop drops the response, its call unrun, and asks again with the note', async () => {
  const looping = async (acc, _m, s) => {
    for (let i = 0; i < 30; i++) acc.reasoning += 'I should read the config file again to be sure. '
    acc.toolCalls = [call('c1', 'read_file', '{"path":"config"}')]
    assert(s.aborted, "the turn's signal was aborted")
  }
  const recoveries = []
  const h = harness({ turns: [looping, async (acc) => { acc.content += 'answered' }], runState: runStatePort({ onRecovery: (r) => recoveries.push(r.detector) }) })
  await h.done
  eq(recoveries, ['reasoning-loop'], 'the detector')
  assert(!h.calls.includes('execute:c1') && !h.calls.includes('approve:c1'), 'the call did not run or ask')
  eq(h.toolResults[0].content, DROPPED_RESULT, 'answered as dropped')
  assert(h.saved[0].reasoning.includes('read the config file'), 'the looping turn is kept for the person')
  const resent = h.sentMessages[1]
  assert(!resent.some((m) => m.role === 'assistant' && m.reasoning_content), 'what it looped on is not sent back')
  assert(/\[You seem to be stuck\. The reasoning is going in a circle/.test(resent.at(-1).content), resent.at(-1).content)
  eq(h.saved.at(-1).content, 'answered', 'the flow went on')
  eq(count(h.calls, 'onFlowComplete'), 1, 'completes once')
})

await test('streaming: an argument loop drops the response when the host throws on the abort', async () => {
  const looping = async (acc, _m, s) => {
    let args = '{"path":"out.txt","content":"'
    for (let i = 0; i < 200; i++) {
      if (s.aborted) throw abortError()
      args += 'la la la la '
      acc.toolCalls = [{ id: 'w1', type: 'function', function: { name: 'write_file', arguments: args } }]
    }
  }
  const recoveries = []
  const h = harness({ turns: [looping], runState: runStatePort({ onRecovery: (r) => recoveries.push(r) }) })
  await h.done
  eq(recoveries.map((r) => r.detector), ['argument-loop'], 'the detector')
  eq(recoveries[0].action, undefined, 'level 1 pauses nothing yet')
  assert(!h.calls.includes('execute:w1'), 'not run')
  eq(h.toolResults[0].content, DROPPED_RESULT, 'answered')
  assert(/write a long file in parts/.test(h.sentMessages[1].at(-1).content), h.sentMessages[1].at(-1).content)
  eq(count(h.calls, 'onFlowComplete'), 1, 'completes once')
})

await test('streaming: a dropped turn keeps only the start of its reasoning', () => {
  eq(droppedReasoning(''), undefined, 'none')
  eq(droppedReasoning('short'), 'short', 'short is kept whole')
  const long = 'x'.repeat(DROPPED_REASONING_KEEP + 500)
  const kept = droppedReasoning(long)
  assert(kept.startsWith('x'.repeat(DROPPED_REASONING_KEEP)) && /500 more characters, dropped/.test(kept) && kept.length < DROPPED_REASONING_KEEP + 120, kept.slice(-120))
})

await test('streaming: Stop during a watched stream is still a Stop', async () => {
  const controller = new AbortController()
  const stopped = async (acc, _m, s) => {
    acc.reasoning += 'thinking. '
    controller.abort()
    assert(s.aborted, "the flow's Stop reaches the turn's signal")
    throw abortError()
  }
  const h = harness({ turns: [stopped, async () => {}], signal: controller.signal, runState: runStatePort() })
  await h.done
  eq(count(h.calls, 'streamTurn'), 1, 'no second request')
  eq(count(h.calls, 'onFlowComplete'), 1, 'completes once')
})

// agent-memory Phase 2 (D11): the server matches recall against the latest
// message the PERSON wrote, so it must know the loop's tail when it sees one.
await test('loop-note: every note the loop puts first in its tail is recognised; the person\'s words are not', async () => {
  const { isLoopNote } = await import('../../shared/agent-core/loop-note.mjs')
  const { completionNudge } = await import('../../shared/agent-core/update-plan.mjs')
  const m = createStagnationMonitor()
  const fail = (line) => ({ ok: false, text: `src/a.ts:${line}:3 Error: Cannot assign to constant` })
  step(m, cmd('npm run check'), fail(10))
  step(m, write('src/a.ts'), { ok: true, writes: [{ path: 'src/a.ts', after: 'v1' }] })
  step(m, cmd('npm run check'), fail(11))
  step(m, write('src/a.ts'), { ok: true, writes: [{ path: 'src/a.ts', after: 'v2' }] })
  const level1 = step(m, cmd('npm run check'), fail(12)).recovery?.note
  assert(level1, 'no level 1 note to check')
  const ws = createWorkingState()
  const tails = [
    planTailNote([{ text: 'read', status: 'pending' }]),
    completionNudge([{ text: 'write', status: 'pending' }]),
    level1,
    continueAfterStuckNote('Same error three times.'),
    ws.render(),
  ]
  for (const t of tails) assert(isLoopNote(t), `not recognised: ${String(t).slice(0, 60)}`)
  assert(isLoopNote([{ type: 'text', text: tails[0] }]), 'parts')
  for (const t of ['What is 17 times 23?', '[draft] my notes', 'You seem to be stuck. Me too.', '', null]) assert(!isLoopNote(t), `took the person's words for a note: ${t}`)
})

const passed = results.filter((r) => r.pass).length
console.log(`\n${passed}/${results.length} passed\n`)
if (passed !== results.length) process.exit(1)
