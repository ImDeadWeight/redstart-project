/**
 * agent-core/tool-calls — running one turn's tool calls.
 *
 * For each call the model asked for: check the abort signal, honour a steering
 * interrupt, ask the gate, dispatch through the host's executor, record
 * timings, let the host lift out attachments, and append the result to the
 * history the next turn sends. Moved here from chat-ui's agentic-tool-exec.ts;
 * the executors (local FS, built-in, sandbox, MCP), the permission card and
 * the vision parts stay in the host behind `ports`.
 *
 * **The contract is the subtle part.** This body once sat inline in the loop
 * and used `return` to end the whole flow, four times. A function cannot
 * return from its caller, so those become the sentinel this returns:
 *
 *   'stopped' - the flow is over. onFlowComplete has ALREADY been called here,
 *               on the same timings the inline code used. The caller must
 *               return immediately and must not complete the flow again.
 *   'done'    - carry on. Either every call ran, or a steering message cut the
 *               remaining ones short (the inline `break`, still a `break`).
 *               Either way the caller proceeds to its turn-stats block and its
 *               own post-loop steering check.
 *
 * The accumulators (agenticTimings, turnStats, messages) are mutated in place,
 * because the caller reads them afterwards. capturedTimings is read but never
 * reassigned here, so it is passed by value.
 *
 * Pinned by chat-ui's tests/unit/agentic-loop.test.ts (through the browser
 * host) and redstart-nest/scripts/test-agent-core.mjs (under plain Node).
 */

import { buildFinalTimings } from './timings.mjs';
import { ASK_USER_TOOL } from './ask-user.mjs';
import { UPDATE_PLAN_TOOL } from './update-plan.mjs';
import { runAskUser, runUpdatePlan } from './host-tools.mjs';

/** @typedef {import('./types').AgentToolCall} AgentToolCall */
/** @typedef {import('./types').RawToolCall} RawToolCall */
/** @typedef {import('./types').AgentMessage} AgentMessage */
/** @typedef {import('./types').AgentContentPart} AgentContentPart */
/** @typedef {import('./types').AgenticTimings} AgenticTimings */
/** @typedef {import('./types').TurnStats} TurnStats */
/** @typedef {import('./types').Timings} Timings */
/** @typedef {import('./types').ToolCallTiming} ToolCallTiming */
/** @typedef {import('./types').ToolCallsOutcome} ToolCallsOutcome */

export const INTERRUPTED_RESULT = 'Tool execution was interrupted by a new user message.';

/**
 * Added to the hosts' "Failed to parse tool arguments as JSON" error. The
 * usual cause of arguments that start as an object and never close is the
 * reply hitting the per-reply token limit mid-call (a model writing a whole
 * program into one artifact_create), so the error says how to get under the
 * limit. Found 2026-11-30: Gemma 4 12B spent 9 and then 29 minutes writing
 * one call, which Stop then discarded.
 */
export const CUT_OFF_ARGS_HINT =
	'If your reply was cut off at the length limit while writing them, send large content in pieces: create the file with a short first version, then add the rest with several smaller edits or writes.';

/** The answer to a call that was still being written when the person pressed Stop. */
export const STOPPED_RESULT = 'Not run: the person stopped the reply while this call was still being written.';

/** The answer to a call that was still being written when the model's stream failed. */
export const STREAM_ERROR_RESULT = 'Not run: the reply failed while this call was still being written.';

// Says what a denial means for the rest of the task, not only that it
// happened. Until 2026-11-12 it was "Tool execution was denied by the user."
// and in the live test Ornith, denied one of three deletes, skipped the third
// and told the user the denied file was "recoverable from the Recycle Bin".
export const DENIED_RESULT =
	'The user refused this call, so it was not run. Do not try it again. Carry on with any other steps that do not depend on it, and say in your answer what was not done.';

/**
 * The most tool calls one reply may have run. The rest are answered, not run.
 *
 * A model can fall into a loop INSIDE one reply: Qwen3-4B answered
 * multi-recover with 58 calls in a single turn (agent bench, 2026-11-11,
 * results T19-49-58): 40 create_document calls with "[INSERT_RESULT_HERE]"
 * bodies, sqlite queries on a database it invented, and a delete_file, all
 * written before it had seen one result, and all run. The turn limit counts
 * replies, so it never saw them. The most any other reply made, across every
 * saved run of both models, was 4.
 */
export const MAX_TOOL_CALLS_PER_REPLY = 10;

/** @param {number} asked @param {number} limit */
export function overLimitResult(asked, limit) {
	return `Not run. This reply asked for ${asked} tool calls and only the first ${limit} are run. Read their results, then call what is still needed, a few calls at a time.`;
}

/**
 * Same test as chat-ui's isAbortError: an Error (or DOMException) named
 * AbortError. Duplicated rather than imported because the core cannot reach
 * into chat-ui.
 *
 * @param {unknown} error
 */
export function isAbortError(error) {
	if (
		typeof DOMException !== 'undefined' &&
		error instanceof DOMException &&
		error.name === 'AbortError'
	) {
		return true;
	}
	return error instanceof Error && error.name === 'AbortError';
}

/**
 * Fill in what a stream may leave out, so every call has an id, a type, a
 * name and an argument string.
 *
 * @param {RawToolCall[] | undefined} toolCalls
 * @returns {AgentToolCall[]}
 */
export function normalizeToolCalls(toolCalls) {
	if (!toolCalls) return [];
	return toolCalls.map((call, index) => ({
		id: call?.id ?? `tool_${index}`,
		type: /** @type {'function'} */ (call?.type ?? 'function'),
		function: {
			name: call?.function?.name ?? '',
			arguments: call?.function?.arguments ?? ''
		}
	}));
}

/**
 * Earlier tool calls as they may be SENT back to the model: any whose
 * arguments are not a JSON object go as "{}".
 *
 * llama-server parses the `arguments` string of every tool call in the
 * request history (common/chat.cpp, func_args_not_string) to render the chat
 * template, and fails the WHOLE request with HTTP 500 when one does not
 * parse. So one malformed call (a small model writing
 * `<parameter=code>...</parameter>` or a bare string) used to kill the
 * conversation: that turn's call errored, as it should, and then every later
 * request carried it and was refused. Found by the agent bench, 2026-11-11
 * (Qwen3-4B: 15 of 24 runs died on turn 2). The call's own error result
 * already tells the model what was wrong, so nothing it needs is lost.
 *
 * Applied where a host builds the request, not to stored messages: the UI
 * still shows what the model actually wrote.
 *
 * @template {{ function?: { name?: string, arguments?: string } }} T
 * @param {T[] | undefined} toolCalls
 * @returns {T[] | undefined}
 */
export function wireSafeToolCalls(toolCalls) {
	if (!Array.isArray(toolCalls)) return toolCalls;
	return toolCalls.map((call) => {
		const args = call?.function?.arguments;
		if (typeof args !== 'string') return call;
		let ok = false;
		try {
			const parsed = JSON.parse(args.trim() === '' ? '{}' : args);
			ok = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
		} catch {
			ok = false;
		}
		if (ok && args.trim() !== '') return call;
		return { ...call, function: { ...call.function, arguments: '{}' } };
	});
}

/** @returns {Promise<void>} */
function macrotask() {
	return new Promise((r) => setTimeout(r, 0));
}

/**
 * Answer calls[from..] with one text, unrun: a call with no result is a
 * malformed transcript. The over-limit and steering paths.
 *
 * @param {AgentToolCall[]} calls
 * @param {number} from
 * @param {string} text
 * @param {AgentMessage[]} messages
 * @param {((toolCallId: string, content: string) => Promise<unknown>) | undefined} createToolResultMessage
 */
export async function answerRemaining(calls, from, text, messages, createToolResultMessage) {
	for (let j = from; j < calls.length; j++) {
		if (createToolResultMessage) await createToolResultMessage(calls[j].id, text);
		messages.push({ role: 'tool', tool_call_id: calls[j].id, content: text });
	}
}

/**
 * @template A the host's attachment type (see AgentPorts)
 * @param {{
 *   calls: AgentToolCall[],
 *   messages: AgentMessage[],
 *   agenticTimings: AgenticTimings,
 *   turnStats: TurnStats,
 *   capturedTimings: Timings | undefined,
 *   ports: import('./types').AgentPorts<A>,
 *   callbacks: import('./types').AgentStoreCallbacks<A>,
 *   signal?: AbortSignal,
 *   maxToolCalls?: number,
 *   runState?: ReturnType<typeof import('./run-state.mjs').createRunState> | null
 * }} params `maxToolCalls`: default MAX_TOOL_CALLS_PER_REPLY. `runState`: the
 *   loop's, when the host opted in: it may refuse a call before the gate (an
 *   exact repeat, or an action paused while the run is stuck), and is told
 *   what came of every call the host does not answer itself.
 * @returns {Promise<ToolCallsOutcome>}
 */
export async function runToolCalls(params) {
	const { calls, messages, agenticTimings, turnStats, capturedTimings, ports, callbacks, signal } =
		params;
	const runState = params.runState ?? null;
	const { onFlowComplete, createToolResultMessage, onAttachments } = callbacks;
	const now = ports.now ?? (() => performance.now());
	const yieldToHost = ports.yield ?? macrotask;

	const limit = params.maxToolCalls ?? MAX_TOOL_CALLS_PER_REPLY;

	/** Every abort: complete the flow here, on these timings, and tell the caller. */
	const stopped = () => {
		onFlowComplete?.(buildFinalTimings(capturedTimings, agenticTimings));
		return /** @type {const} */ ('stopped');
	};

	for (let i = 0; i < calls.length; i++) {
		const toolCall = calls[i];

		if (signal?.aborted) return stopped();

		// Past the limit: answer every remaining call (a call with no result is
		// a malformed transcript) and go on to the next turn, where the model
		// sees what the first ones returned.
		if (i >= limit) {
			ports.log?.(`Reply asked for ${calls.length} tool calls; ${calls.length - i} not run`);
			await answerRemaining(calls, i, overLimitResult(calls.length, limit), messages, createToolResultMessage);
			break;
		}

		// A user message is waiting: skip the remaining calls, but answer each
		// one, because a tool call with no result is a malformed transcript.
		if (ports.steering.pending()) {
			ports.log?.(
				`Steering message detected, skipping ${calls.length - i} remaining tool call(s)`
			);
			await answerRemaining(calls, i, INTERRUPTED_RESULT, messages, createToolResultMessage);
			break;
		}

		// ask_user and update_plan, when the host has the port: answered by the
		// host (host-tools.mjs), never the gate or an executor.
		const asking = !!ports.ask && toolCall.function.name === ASK_USER_TOOL;
		const planning = !!ports.plan && toolCall.function.name === UPDATE_PLAN_TOOL;
		const hostResolved = asking || planning;

		// Run state may refuse it before the person is asked about it: a call
		// that will not run should not raise a permission card. The refusal is
		// its result; the call is still answered.
		const refusal = hostResolved || !runState ? null : runState.before(toolCall);
		if (refusal) ports.log?.(`Not run (${refusal.reason}): ${toolCall.function.name}`);

		const allowed = hostResolved || refusal ? true : await ports.gate.approve(toolCall, signal);

		// Let the host repaint (the browser hides the permission card here).
		if (!hostResolved && !refusal) await yieldToHost();

		if (signal?.aborted) return stopped();

		let toolStartTime = now();

		/** @type {string} */
		let result;
		let toolSuccess = true;

		if (refusal) {
			result = refusal.text;
			toolSuccess = false;
		} else if (asking) {
			const asked = await runAskUser(
				toolCall,
				/** @type {NonNullable<typeof ports.ask>} */ (ports.ask),
				signal,
				yieldToHost
			);
			if (asked.stopped) return stopped();
			result = asked.result;
			toolSuccess = asked.success;
			if (asked.answered) runState?.heard();
			// The time the person took to answer is not tool time.
			if (asked.answered) toolStartTime = now();
		} else if (planning) {
			const planned = await runUpdatePlan(toolCall, /** @type {NonNullable<typeof ports.plan>} */ (ports.plan));
			result = planned.result;
			toolSuccess = planned.success;
		} else if (!allowed) {
			result = DENIED_RESULT;
			toolSuccess = false;
		} else {
			try {
				const execution = await ports.tools.execute(toolCall, signal);
				result = execution.text;
				if (execution.isError) toolSuccess = false;
			} catch (error) {
				if (isAbortError(error)) return stopped();
				result = `Error: ${error instanceof Error ? error.message : String(error)}`;
				toolSuccess = false;
			}
		}

		const toolDurationMs = now() - toolStartTime;
		/** @type {ToolCallTiming} */
		const toolTiming = {
			name: toolCall.function.name,
			duration_ms: Math.round(toolDurationMs),
			success: toolSuccess
		};

		agenticTimings.toolCalls?.push(toolTiming);
		agenticTimings.toolCallsCount++;
		agenticTimings.toolsMs += Math.round(toolDurationMs);
		turnStats.toolCalls.push(toolTiming);
		turnStats.toolsMs += Math.round(toolDurationMs);

		if (signal?.aborted) return stopped();

		if (runState && !hostResolved) {
			runState.after(toolCall, {
				ok: toolSuccess,
				text: result,
				...(refusal ? { refused: refusal.reason } : {}),
				...(!allowed ? { rejected: true } : {})
			});
		}

		const { text: cleanedResult, attachments } = ports.tools.extractAttachments
			? ports.tools.extractAttachments(result)
			: { text: result, attachments: [] };

		const toolResultMessage = createToolResultMessage
			? await createToolResultMessage(
					toolCall.id,
					cleanedResult,
					attachments.length > 0 ? attachments : undefined
				)
			: undefined;

		if (attachments.length > 0 && toolResultMessage) {
			onAttachments?.(toolResultMessage.id, attachments);
		}

		const extra = ports.tools.extraParts
			? await ports.tools.extraParts(cleanedResult, attachments)
			: [];
		/** @type {AgentContentPart[]} */
		const contentParts = [{ type: 'text', text: cleanedResult }, ...extra];

		messages.push({
			role: 'tool',
			tool_call_id: toolCall.id,
			content: contentParts.length === 1 ? cleanedResult : contentParts
		});
	}

	return 'done';
}
