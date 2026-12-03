/**
 * agent-core/loop — the agentic loop, hosted by whoever supplies the ports.
 *
 * One loop, three hosts (agent-runtime plan D1): chat-ui in the browser
 * (stores/agentic.svelte.ts builds the ports from its stores), the benchmark
 * under Node (scripts/agent-bench), and from Phase 3 the daemon's task
 * runtime. A new pause, nudge or exit path is written here and reaches every
 * host (D2). Moved from chat-ui's executeAgenticLoop without changing what it
 * does.
 *
 * No Svelte, no DOM, no Node built-ins: only globals every host has
 * (setTimeout, performance, AbortSignal).
 *
 * **The exit paths are the contract.** Every way out calls onFlowComplete
 * exactly once, and every way out after a turn streamed first saves that turn
 * through onAssistantTurnComplete (abort and stream error included: losing
 * that save silently drops the user's partial answer). A stream error is
 * rethrown after both, so the host can report it; an abort is not.
 */

import {
	buildFinalTimings,
	createAgenticTimings,
	createTurnStats,
	foldTurnTimings
} from './timings.mjs';
import {
	answerRemaining,
	normalizeToolCalls,
	runToolCalls,
	STOPPED_RESULT,
	STREAM_ERROR_RESULT
} from './tool-calls.mjs';
import { createApiToolCalls, parseToolCallsFromTurn } from './tool-call-parser.mjs';
import { completionNudge, endsInQuestion, openSteps, planTailNote } from './update-plan.mjs';
import { createRunState } from './run-state.mjs';

/** @typedef {import('./types').Timings} Timings */
/** @typedef {import('./types').TurnAccumulator} TurnAccumulator */

/**
 * @param {Timings | undefined} captured
 * @returns {TurnAccumulator}
 */
export function createTurnAccumulator(captured) {
	return { content: '', reasoning: '', toolCalls: [], timings: undefined, captured };
}

/** @returns {Promise<void>} */
function macrotask() {
	return new Promise((r) => setTimeout(r, 0));
}

/**
 * The model narrated a call instead of emitting one: recover it from the
 * answer, then the reasoning, when the host gives a fallback parser.
 *
 * @param {TurnAccumulator} acc
 * @param {any} ports
 */
function recoverNarratedCalls(acc, ports) {
	if (acc.toolCalls.length > 0) return;
	const parserConfig = ports.fallbackParser?.() ?? null;
	if (!parserConfig) return;
	const parsed = parseToolCallsFromTurn(acc.content, acc.reasoning, parserConfig);
	if (parsed.length > 0) acc.toolCalls = createApiToolCalls(parsed);
}

/** The answer to a call in a response dropped as a loop (stagnation.mjs d, f). */
export const DROPPED_RESULT =
	'Not run: the reply was dropped while this call was being written, because it was going in a circle.';

/** How much of a dropped response's reasoning is saved. */
export const DROPPED_REASONING_KEEP = 2_000;

/**
 * The reasoning of a response dropped as a loop, as it is saved: its start,
 * and a line saying the rest went in a circle. Not all of it: a host that
 * rebuilds each request from storage (the task runner) sends stored
 * reasoning back, and Crestline's loop was 115k characters.
 *
 * @param {string} reasoning
 * @returns {string | undefined}
 */
export function droppedReasoning(reasoning) {
	if (!reasoning) return undefined;
	if (reasoning.length <= DROPPED_REASONING_KEEP) return reasoning;
	return `${reasoning.slice(0, DROPPED_REASONING_KEEP)}\n\n[… ${reasoning.length - DROPPED_REASONING_KEEP} more characters, dropped: the reasoning was going in a circle]`;
}

/**
 * Watch a response as the model port writes it into `acc`, for the streaming
 * detectors (reasoning loop, argument loop). Every host fills `acc` the same
 * way, `acc.reasoning += chunk` and `acc.toolCalls = merged` on each delta,
 * so accessors on those two fields see every chunk without a host having to
 * forward them (plan D4).
 *
 * On a firing the turn's own signal is aborted, which ends the stream the
 * way Stop does, and `dropped` holds the recovery. The flow's signal still
 * aborts the turn's. `release()` once the stream is over.
 *
 * @param {TurnAccumulator} acc
 * @param {ReturnType<typeof createRunState>} runState
 * @param {AbortSignal | undefined} flowSignal
 */
function watchedStream(acc, runState, flowSignal) {
	const controller = new AbortController();
	const onFlowAbort = () => controller.abort();
	if (flowSignal?.aborted) controller.abort();
	else flowSignal?.addEventListener('abort', onFlowAbort, { once: true });

	const watch = {
		signal: controller.signal,
		/** @type {import('./types').StagnationRecovery | null} */
		dropped: null,
		release: () => flowSignal?.removeEventListener('abort', onFlowAbort)
	};
	/** @param {import('./types').StagnationRecovery | null} recovery */
	const fired = (recovery) => {
		if (!recovery || watch.dropped) return;
		watch.dropped = recovery;
		controller.abort();
	};

	let reasoning = acc.reasoning;
	let toolCalls = acc.toolCalls;
	/** How much of each call's arguments the monitor has seen. */
	/** @type {number[]} */
	const seen = [];
	Object.defineProperty(acc, 'reasoning', {
		enumerable: true,
		get: () => reasoning,
		set: (value) => {
			const before = reasoning.length;
			reasoning = value;
			// Appended to (the hosts only ever append): the new part is the chunk.
			if (!watch.dropped && typeof value === 'string' && value.length > before) {
				fired(runState.streamReasoning(value.slice(before)));
			}
		}
	});
	Object.defineProperty(acc, 'toolCalls', {
		enumerable: true,
		get: () => toolCalls,
		set: (value) => {
			toolCalls = value;
			if (watch.dropped || !Array.isArray(value)) return;
			value.forEach((call, index) => {
				const args = call?.function?.arguments ?? '';
				const had = seen[index] ?? 0;
				if (typeof args !== 'string' || args.length <= had) return;
				seen[index] = args.length;
				fired(runState.streamArguments(index, args.slice(had), call?.function?.name ?? ''));
			});
		}
	});
	return watch;
}

/**
 * The plan steps the completion check (update-plan.mjs) would nudge on, or
 * null: the model answered (no calls) with steps still open, the host has a
 * plan and has not turned the check off, it has not fired yet in this flow
 * (once, so it can never become a loop), and the reply does not end in a
 * question (then it waits for the person, who answers in the next message).
 *
 * @param {TurnAccumulator} acc
 * @param {any} ports
 * @param {boolean} nudged
 */
function planNudgeFor(acc, ports, nudged) {
	if (acc.toolCalls.length > 0 || !ports.plan || ports.plan.completionCheck === false || nudged) return null;
	if (endsInQuestion(acc.content)) return null;
	const steps = ports.plan.get();
	return steps && openSteps(steps).length > 0 ? steps : null;
}

/**
 * Run the flow to its end. Resolves when it is over (answered, stopped,
 * steered away, or refused at the turn limit); rejects only on a model stream
 * error, after saving the partial turn and completing the flow.
 *
 * @template A the host's attachment type (see AgentPorts)
 * @param {import('./types').AgentLoopParams<A>} params
 * @returns {Promise<void>}
 */
export async function runAgentLoop(params) {
	const { messages, maxTurns, ports, callbacks, signal } = params;
	const {
		onAssistantTurnComplete,
		createAssistantMessage,
		onFlowComplete,
		onTurnComplete
	} = callbacks;
	const yieldToHost = ports.yield ?? macrotask;

	/**
	 * Every way out but the tool path's (runToolCalls completes the flow
	 * itself when it stops): save the turn when there is one, then complete
	 * the flow, once. `answer` is the ordinary end, which also reports the
	 * turn, with the one timings object all three callbacks are given; the
	 * other exits build them for each callback, as they always did.
	 *
	 * @param {Timings | undefined} captured
	 * @param {{ acc?: TurnAccumulator, toolCalls?: any[], answer?: boolean }} [turn]
	 */
	const finishFlow = async (captured, { acc, toolCalls, answer = false } = {}) => {
		if (answer && acc) {
			const finalTimings = buildFinalTimings(captured, agenticTimings);
			await onAssistantTurnComplete?.(acc.content, acc.reasoning || undefined, finalTimings, undefined);
			if (finalTimings) onTurnComplete?.(finalTimings);
			onFlowComplete?.(finalTimings);
			return;
		}
		if (acc) {
			await onAssistantTurnComplete?.(
				acc.content,
				acc.reasoning || undefined,
				buildFinalTimings(captured, agenticTimings),
				toolCalls
			);
		}
		onFlowComplete?.(buildFinalTimings(captured, agenticTimings));
	};

	/**
	 * A turn ended by Stop or a stream error. Save what it wrote, INCLUDING
	 * any tool call still being written: before 2026-11-30 those calls were
	 * dropped, so a model 15,000 tokens into one artifact_create left nothing
	 * behind. Each saved call is answered (a call with no result is a
	 * malformed transcript), and wireSafeToolCalls sends cut-off arguments
	 * back as "{}", so the half-written content is kept for the person
	 * without being replayed to the model.
	 *
	 * @param {TurnAccumulator} acc
	 * @param {string} resultText
	 */
	const finishInterrupted = async (acc, resultText) => {
		const calls = acc.toolCalls.length > 0 ? normalizeToolCalls(acc.toolCalls) : [];
		if (calls.length === 0) return finishFlow(acc.captured, { acc });
		await onAssistantTurnComplete?.(
			acc.content,
			acc.reasoning || undefined,
			buildFinalTimings(acc.captured, agenticTimings),
			calls
		);
		await answerRemaining(calls, 0, resultText, messages, callbacks.createToolResultMessage);
		onFlowComplete?.(buildFinalTimings(acc.captured, agenticTimings));
	};

	/** @type {Timings | undefined} */
	let capturedTimings;
	let totalToolCallCount = 0;
	const agenticTimings = createAgenticTimings();

	/**
	 * Stagnation monitor and working state, when the host opts in
	 * (run-state.mjs). One per flow: a new user message starts clean.
	 */
	const runState = ports.runState
		? createRunState({
				classOf: ports.runState.classOf,
				lookupTools: ports.runState.lookupTools,
				limits: ports.runState.limits
			})
		: null;

	/**
	 * The run is stuck (a round ended, or a response was dropped as a loop).
	 * Levels 1 and 2 left a note for the next request (and level 2 refuses
	 * the repeated action from here on, in runToolCalls). Level 3 asks the
	 * person, with what was tried, through the turn-limit prompt (plan D8,
	 * U1): going on carries a note to change approach; stopping saves the
	 * summary as the answer and ends the flow ('stopped').
	 *
	 * @param {import('./types').StagnationRecovery} recovery
	 * @returns {Promise<'stopped' | 'go'>}
	 */
	const afterRecovery = async (recovery) => {
		ports.log?.(`Stagnation (${recovery.detector}, level ${recovery.level}): ${recovery.evidence}`);
		ports.runState?.onRecovery?.(recovery);
		if (!recovery.stop) return 'go';
		const goOn = await ports.limit.askContinue(signal, {
			kind: 'stuck',
			summary: recovery.note,
			evidence: recovery.evidence
		});
		await yieldToHost();
		if (signal?.aborted) {
			await finishFlow(capturedTimings);
			return 'stopped';
		}
		if (!goOn) {
			if (createAssistantMessage) await createAssistantMessage();
			const stopAcc = createTurnAccumulator(capturedTimings);
			stopAcc.content = recovery.note;
			await finishFlow(capturedTimings, { acc: stopAcc, answer: true });
			return 'stopped';
		}
		runState?.continued(recovery);
		return 'go';
	};

	/** The completion check has fired in this flow (it fires at most once). */
	let nudged = false;
	/** @type {string | null} the nudge owed to the next request */
	let pendingNudge = null;

	let turn = 0;
	while (true) {
		if (turn >= maxTurns) {
			const shouldContinue = await ports.limit.askContinue(signal);

			// Let the host repaint (the browser hides the continue prompt here).
			await yieldToHost();

			if (!shouldContinue || signal?.aborted) return finishFlow(capturedTimings);

			// The user chose to go on: a fresh allowance of turns.
			turn = 0;
		}

		ports.progress?.({ currentTurn: turn + 1 });
		agenticTimings.turns = turn + 1;

		if (signal?.aborted) return finishFlow(capturedTimings);

		// The first turn's assistant message already exists (the host made it
		// before starting the flow); every later turn needs a new one.
		if (turn > 0 && createAssistantMessage) {
			await createAssistantMessage();
		}

		// One mutable object the model port fills as chunks arrive, so the catch
		// below still sees the partial answer if the stream throws. Copies read
		// out afterwards would be stale on exactly that path.
		const acc = createTurnAccumulator(capturedTimings);
		const turnStats = createTurnStats(turn + 1);

		// The tail rides on THIS request only: never pushed into `messages`, so
		// the history, and the prompt prefix the server has cached, stay as they
		// were (plan D7). In order: the plan's note (update-plan.mjs), or the
		// completion nudge for the one turn it is owed; the stagnation note when
		// one fired; working state once the host has trimmed. The plan is not
		// fed to working state: its note already carries it.
		const planNote = pendingNudge ?? (ports.plan ? planTailNote(ports.plan.get()) : null);
		pendingNudge = null;
		const notes = [planNote, ...(runState?.tail(ports.runState?.trimmed?.() ?? false) ?? [])].filter(Boolean);
		const sent = notes.length > 0 ? [...messages, { role: 'user', content: notes.join('\n\n') }] : messages;
		runState?.startResponse();

		// With run state, the stream is watched as it arrives (a reasoning or
		// argument loop), and a firing drops this response: the turn gets its
		// own signal, so the loop can end the stream without the flow's Stop.
		const stream = runState ? watchedStream(acc, runState, signal) : null;

		try {
			await ports.model.streamTurn({ acc, messages: sent, signal: stream?.signal ?? signal, runFacts: runState?.facts() ?? null });
			// Inside the try because it ran inside the browser's turn before it
			// moved here.
			recoverNarratedCalls(acc, ports);
		} catch (error) {
			const aborted = signal?.aborted;
			if (aborted || !stream?.dropped) {
				// Keep the partial output either way; on an error the host reports
				// it separately.
				await finishInterrupted(acc, aborted ? STOPPED_RESULT : STREAM_ERROR_RESULT);
				if (aborted) return;
				throw error instanceof Error ? error : new Error('LLM stream error');
			}
		} finally {
			stream?.release();
		}

		// A reader may end quietly on abort rather than throw: the same Stop.
		// Without this, a call still being written was saved with no result
		// (a malformed transcript) and its arguments counted as an answer.
		if (signal?.aborted) return finishInterrupted(acc, STOPPED_RESULT);

		// The response was dropped as a loop: keep it for the person, answer
		// its calls unrun, and ask again with the note (or, at level 3, ask the
		// person). What it looped on is not sent back: only its calls, which
		// wireSafeToolCalls reduces to "{}" when cut off.
		if (stream?.dropped) {
			const recovery = stream.dropped;
			capturedTimings = acc.captured;
			const calls = acc.toolCalls.length > 0 ? normalizeToolCalls(acc.toolCalls) : [];
			agenticTimings.perTurn?.push(turnStats);
			await onAssistantTurnComplete?.(
				acc.content,
				droppedReasoning(acc.reasoning),
				buildFinalTimings(capturedTimings, agenticTimings),
				calls.length > 0 ? calls : undefined
			);
			messages.push({
				role: 'assistant',
				content: acc.content || undefined,
				...(calls.length > 0 ? { tool_calls: calls } : {})
			});
			await answerRemaining(calls, 0, DROPPED_RESULT, messages, callbacks.createToolResultMessage);
			const intermediateTimings = buildFinalTimings(capturedTimings, agenticTimings);
			if (intermediateTimings) onTurnComplete?.(intermediateTimings);
			if ((await afterRecovery(recovery)) === 'stopped') return;
			turn++;
			continue;
		}

		foldTurnTimings(acc.timings, agenticTimings, turnStats);

		// Carry this turn's captured timings to the next, which seeds a fresh
		// accumulator from this variable.
		capturedTimings = acc.captured;

		// A user message was queued during this turn: save the turn and exit, and
		// the host sends that message as an ordinary one.
		if (ports.steering.pending()) {
			ports.log?.('Steering message detected after turn, exiting agentic flow');
			return finishFlow(capturedTimings, {
				acc,
				toolCalls: acc.toolCalls.length > 0 ? normalizeToolCalls(acc.toolCalls) : undefined
			});
		}

		// The one completion check (planNudgeFor): save this turn, then give it
		// one more with the nudge at the tail.
		const planSteps = planNudgeFor(acc, ports, nudged);
		if (planSteps) {
			nudged = true;
			ports.log?.('Plan steps still open after an answer: one more turn');
			agenticTimings.perTurn?.push(turnStats);
			await onAssistantTurnComplete?.(
				acc.content,
				acc.reasoning || undefined,
				buildFinalTimings(capturedTimings, agenticTimings),
				undefined
			);
			const intermediateTimings = buildFinalTimings(capturedTimings, agenticTimings);
			if (intermediateTimings) onTurnComplete?.(intermediateTimings);
			messages.push({
				role: 'assistant',
				content: acc.content || undefined,
				reasoning_content: acc.reasoning || undefined
			});
			pendingNudge = completionNudge(planSteps);
			turn++;
			continue;
		}

		// No tool calls: this is the answer.
		if (acc.toolCalls.length === 0) {
			agenticTimings.perTurn?.push(turnStats);
			return finishFlow(capturedTimings, { acc, answer: true });
		}

		const calls = normalizeToolCalls(acc.toolCalls);
		if (calls.length === 0) return finishFlow(capturedTimings, { acc });

		totalToolCallCount += calls.length;
		ports.progress?.({ totalToolCalls: totalToolCallCount });

		await onAssistantTurnComplete?.(acc.content, acc.reasoning || undefined, acc.timings, calls);

		messages.push({
			role: 'assistant',
			content: acc.content || undefined,
			reasoning_content: acc.reasoning || undefined,
			tool_calls: calls
		});

		const toolOutcome = await runToolCalls({
			calls,
			messages,
			agenticTimings,
			turnStats,
			capturedTimings,
			ports,
			callbacks,
			signal,
			runState
		});

		// 'stopped' means runToolCalls already called onFlowComplete; completing
		// again would fire it twice.
		if (toolOutcome === 'stopped') return;

		if (turnStats.toolCalls.length > 0) {
			agenticTimings.perTurn?.push(turnStats);

			const intermediateTimings = buildFinalTimings(capturedTimings, agenticTimings);
			if (intermediateTimings) onTurnComplete?.(intermediateTimings);
		}

		// Steering interrupted the tools: exit instead of starting another turn.
		if (ports.steering.pending()) {
			ports.log?.('Steering message detected after tool execution, exiting agentic flow');
			return finishFlow(capturedTimings);
		}

		// The round is over: is the run stuck?
		const recovery = runState?.endRound() ?? null;
		if (recovery && (await afterRecovery(recovery)) === 'stopped') return;

		turn++;
	}
}
