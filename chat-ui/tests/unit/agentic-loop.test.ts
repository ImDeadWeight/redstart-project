import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sendMessage = vi.fn();

vi.mock('$lib/services/chat.service', () => ({
	ChatService: {
		get sendMessage() {
			return sendMessage;
		}
	}
}));

const { agenticStore } = await import('$lib/stores/agentic.svelte');
const { mcpStore } = await import('$lib/stores/mcp.svelte');

// The flows below call a tool named "t". It has to be one an MCP server
// holds, or the gate treats it as a name nothing owns and lets it through
// without the permission card these tests park on (see the last describe).
const realHasTool = mcpStore.hasTool.bind(mcpStore);
vi.spyOn(mcpStore, 'hasTool').mockImplementation(
	(name: string) => name === 't' || realHasTool(name)
);

/**
 * agentic-loop - the exit paths of executeAgenticLoop
 *
 * The characterization item 4½ never wrote. It covered `mcpStore` and
 * `conversationsStore`; `agenticStore` was left with none, and seams 7d and 7e
 * are the two that need it most.
 *
 * §4.5 states the guarantee this file exists to pin:
 *
 *   > Extracting agentic-turn must preserve `onAssistantTurnComplete` firing
 *   > *before* `onFlowComplete` on both the abort and error paths — losing that
 *   > ordering silently drops the user's partial response.
 *
 * That matters because 7d and 7e are not move-and-delegate seams. Between them
 * they lift nine `return`s out of the loop body, and a function cannot return
 * from its caller: each one becomes a sentinel the loop has to interpret. Get
 * one wrong and the flow ends early, or never ends, or ends without saving what
 * the model had already produced. None of those are type errors.
 *
 * So the assertions here are deliberately about **call order and arity**, not
 * values. They are the contract the extraction has to keep.
 *
 * `executeAgenticLoop` is private; it is reached through a cast rather than
 * through runAgenticFlow, so the test drives the loop itself and not the
 * settings, tools and MCP guards wrapped around it. Everything the loop needs
 * is a parameter — that is what makes this possible at all.
 */

type Loop = (params: Record<string, unknown>) => Promise<void>;

/** Records which callbacks fired, in order. Values are asserted separately. */
function recorder() {
	const calls: string[] = [];
	const track =
		(name: string) =>
		(...args: unknown[]) => {
			calls.push(name);
			return args.length >= 0 ? undefined : undefined;
		};

	return {
		calls,
		callbacks: {
			onChunk: track('onChunk'),
			onReasoningChunk: track('onReasoningChunk'),
			onToolCallsStreaming: track('onToolCallsStreaming'),
			onAttachments: track('onAttachments'),
			onModel: track('onModel'),
			onCompletionId: track('onCompletionId'),
			onAssistantTurnComplete: vi.fn(async (...args: unknown[]) => {
				calls.push('onAssistantTurnComplete');
				return args.length >= 0 ? undefined : undefined;
			}),
			createToolResultMessage: vi.fn(async () => {
				calls.push('createToolResultMessage');
			}),
			createAssistantMessage: vi.fn(async () => {
				calls.push('createAssistantMessage');
			}),
			onFlowComplete: vi.fn((...args: unknown[]) => {
				calls.push('onFlowComplete');
				return args.length >= 0 ? undefined : undefined;
			}),
			onTimings: track('onTimings'),
			onTurnComplete: track('onTurnComplete'),
			onError: track('onError')
		}
	};
}

function runLoop(overrides: Record<string, unknown> = {}) {
	const rec = recorder();
	const loop = (agenticStore as unknown as Record<string, Loop>).executeAgenticLoop.bind(
		agenticStore
	);

	return {
		rec,
		done: loop({
			conversationId: 'conv-loop',
			messages: [{ role: 'user', content: 'hello' }],
			options: {},
			tools: [{ type: 'function', function: { name: 't', description: '', parameters: {} } }],
			agenticConfig: { enabled: true, maxTurns: 4 },
			callbacks: rec.callbacks,
			...overrides
		})
	};
}

/** The model answers with prose and calls nothing. */
function respondsWithText(text = 'the answer') {
	sendMessage.mockImplementation(async (_messages: unknown, opts: Record<string, () => void>) => {
		(opts.onChunk as (c: string) => void)?.(text);
		return undefined;
	});
}

beforeEach(() => {
	sendMessage.mockReset();
	agenticStore.session.clearSession('conv-loop');
	agenticStore.session.clearSteeringMessage('conv-loop');
});

afterEach(() => {
	agenticStore.session.clearSession('conv-loop');
	agenticStore.session.clearSteeringMessage('conv-loop');
});

/** Waits for the loop to park on a permission prompt, then answers it. */
async function answerPermission(decision: string, tries = 200) {
	for (let i = 0; i < tries; i++) {
		if (agenticStore.session.pendingPermissionRequest('conv-loop')) {
			agenticStore.session.resolvePermission('conv-loop', decision as never);
			return true;
		}
		await new Promise((r) => setTimeout(r, 0));
	}
	return false;
}

/** Turn 1 asks for a tool; every later turn answers with prose. */
function respondsWithToolCallThenText() {
	let turn = 0;
	sendMessage.mockImplementation(
		async (_messages: unknown, opts: Record<string, (s: string) => void>) => {
			turn += 1;
			if (turn === 1) {
				opts.onToolCallChunk?.(
					JSON.stringify([
						{ id: 'call_1', type: 'function', function: { name: 't', arguments: '{}' } }
					])
				);
				return undefined;
			}
			opts.onChunk?.('done with tools');
			return undefined;
		}
	);
}

describe('executeAgenticLoop callback ordering', () => {
	// The terminal path: the model answered without calling a tool. This is the
	// ordinary end of almost every flow.
	it('saves the assistant turn before completing the flow', async () => {
		respondsWithText();

		const { rec, done } = runLoop();
		await done;

		expect(rec.calls).toContain('onAssistantTurnComplete');
		expect(rec.calls).toContain('onFlowComplete');
		expect(rec.calls.indexOf('onAssistantTurnComplete')).toBeLessThan(
			rec.calls.indexOf('onFlowComplete')
		);
	});

	it('completes the flow exactly once', async () => {
		respondsWithText();

		const { rec, done } = runLoop();
		await done;

		expect(rec.callbacks.onFlowComplete).toHaveBeenCalledTimes(1);
	});

	// §4.5's named hazard, and it turns out to be three guarantees, not one: on a
	// stream error the loop saves the partial turn, completes the flow, AND
	// rethrows so runAgenticFlow can raise the error dialog. A sentinel protocol
	// that swallowed the throw would leave the user with a half-answer and no
	// indication anything failed.
	it('saves partial output, completes, and rethrows when the stream errors', async () => {
		sendMessage.mockImplementation(
			async (_messages: unknown, opts: Record<string, (...a: unknown[]) => void>) => {
				opts.onTimings?.({ predicted_n: 7, predicted_ms: 70 });
				opts.onChunk?.('partial ');
				throw new Error('stream exploded');
			}
		);

		const { rec, done } = runLoop();

		await expect(done).rejects.toThrow('stream exploded');

		expect(rec.calls.indexOf('onAssistantTurnComplete')).toBeGreaterThanOrEqual(0);
		expect(rec.calls.indexOf('onAssistantTurnComplete')).toBeLessThan(
			rec.calls.indexOf('onFlowComplete')
		);

		const [content, , timings] = rec.callbacks.onAssistantTurnComplete.mock.calls[0] as [
			string,
			unknown,
			{ predicted_n?: number } | undefined
		];
		expect(content).toBe('partial ');
		// timings captured during the turn that then failed must not be lost — the
		// catch has to read the accumulator, not the pre-turn value.
		expect(timings?.predicted_n).toBe(7);
	});

	// The same catch block, the other branch: when the failure is an abort the
	// loop returns instead of rethrowing, because the user asked for it and there
	// is no error to report. Ordering is identical; the exit is not.
	it('saves and returns without rethrowing when the stream aborts', async () => {
		const controller = new AbortController();
		sendMessage.mockImplementation(
			async (_messages: unknown, opts: Record<string, (...a: unknown[]) => void>) => {
				opts.onTimings?.({ predicted_n: 5, predicted_ms: 50 });
				opts.onChunk?.('half an answer');
				controller.abort();
				throw new Error('aborted');
			}
		);

		const { rec, done } = runLoop({ signal: controller.signal });

		await expect(done).resolves.toBeUndefined();

		expect(rec.calls.indexOf('onAssistantTurnComplete')).toBeLessThan(
			rec.calls.indexOf('onFlowComplete')
		);
		const [content, , timings] = rec.callbacks.onAssistantTurnComplete.mock.calls[0] as [
			string,
			unknown,
			{ predicted_n?: number } | undefined
		];
		expect(content).toBe('half an answer');
		// same requirement as the error branch: read the accumulator, not the
		// pre-turn value, or timings measured during the aborted turn vanish
		expect(timings?.predicted_n).toBe(5);
	});

	// A user typed while the model was answering. The flow exits so chatStore can
	// re-send, but the turn in flight must not be thrown away first.
	//
	// The model must return *tool calls* here, or this proves nothing: with no
	// tool calls the loop reaches the terminal path anyway and fires the same two
	// callbacks in the same order, so disabling the steering check entirely would
	// still pass. Returning tool calls means only the steering exit can stop the
	// loop before it executes them. (Mutation-tested: the first version of this
	// test survived exactly that mutant.)
	it('exits before executing tools when a steering message arrives', async () => {
		sendMessage.mockImplementation(
			async (_messages: unknown, opts: Record<string, (s: string) => void>) => {
				opts.onChunk?.('interrupted answer');
				opts.onToolCallChunk?.(
					JSON.stringify([
						{ id: 'call_1', type: 'function', function: { name: 't', arguments: '{}' } }
					])
				);
				agenticStore.session.injectSteeringMessage('conv-loop', 'wait, actually', undefined);
			}
		);

		const { rec, done } = runLoop();
		await done;

		expect(rec.calls.indexOf('onAssistantTurnComplete')).toBeLessThan(
			rec.calls.indexOf('onFlowComplete')
		);
		// the tool was never run, and the queued message is still there for chatStore
		expect(rec.callbacks.createToolResultMessage).not.toHaveBeenCalled();
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(agenticStore.session.hasPendingSteeringMessage('conv-loop')).toBe(true);
	});

	// An already-aborted signal must still end the flow rather than hang, and
	// must not invent an assistant turn that never streamed.
	it('completes the flow when the signal is already aborted', async () => {
		respondsWithText();

		const controller = new AbortController();
		controller.abort();

		const { rec, done } = runLoop({ signal: controller.signal });
		await done;

		expect(rec.callbacks.onFlowComplete).toHaveBeenCalled();
	});

	it('reports the model timings it captured to onFlowComplete', async () => {
		respondsWithText();

		const { rec, done } = runLoop();
		await done;

		// No tool ran, so buildFinalTimings passes the captured timings through
		// untouched — including `undefined` when the stub reported none.
		expect(rec.callbacks.onFlowComplete).toHaveBeenCalledWith(undefined);
	});

	// Phase 9 — seam 7d's territory, and the reason these two exist: the first
	// version of this file never reached tool execution at all (the steering
	// check exits earlier), so both sentinel mutants for 7d survived it.

	// 'done': tools ran, so the loop must start another LLM turn rather than
	// treating tool execution as the end of the flow.
	it('continues to another turn after running tool calls', async () => {
		respondsWithToolCallThenText();

		const { rec, done } = runLoop();
		await answerPermission('once');
		await done;

		expect(sendMessage).toHaveBeenCalledTimes(2);
		expect(rec.callbacks.onFlowComplete).toHaveBeenCalledTimes(1);
		expect(rec.calls.indexOf('onAssistantTurnComplete')).toBeLessThan(
			rec.calls.lastIndexOf('onFlowComplete')
		);
	});

	// 'stopped': aborting during tool execution ends the flow there. If the
	// caller ignored the sentinel it would run on and start a second turn.
	it('stops without another turn when aborted during tool execution', async () => {
		const controller = new AbortController();
		respondsWithToolCallThenText();

		const { rec, done } = runLoop({ signal: controller.signal });
		const parked = await answerPermission('once');
		controller.abort();
		await done;

		expect(parked).toBe(true);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(rec.callbacks.onFlowComplete).toHaveBeenCalledTimes(1);
	});

	// Seam 7e moved timings capture into the turn module, where it lands in the
	// caller's accumulator. The caller has to carry that back across turns, or a
	// flow whose *later* turn reports nothing loses what the earlier one measured.
	// (Mutation-tested: dropping that one line is invisible without this test.)
	it('carries timings captured in an earlier turn through to the end', async () => {
		let turn = 0;
		sendMessage.mockImplementation(
			async (_messages: unknown, opts: Record<string, (...a: unknown[]) => void>) => {
				turn += 1;
				if (turn === 1) {
					opts.onTimings?.({ predicted_n: 42, predicted_ms: 100 });
					opts.onToolCallChunk?.(
						JSON.stringify([
							{ id: 'call_1', type: 'function', function: { name: 't', arguments: '{}' } }
						])
					);
					return undefined;
				}
				// second turn reports no timings at all
				opts.onChunk?.('done');
				return undefined;
			}
		);

		const { rec, done } = runLoop();
		await answerPermission('once');
		await done;

		const [finalTimings] = rec.callbacks.onFlowComplete.mock.calls.at(-1) as [
			{ predicted_n?: number } | undefined
		];
		expect(finalTimings?.predicted_n).toBe(42);
	});
});

/**
 * ask_user in a running flow (plan §4, 1.1): the browser's `ask` port is the
 * question card. The loop parks on session.pendingQuestion; the card, a typed
 * message, or an abort resolves it. The reload path is in ask-user.test.ts.
 */
describe('ask_user through the browser ask port', () => {
	/** Turn 1 asks; turn 2 answers with prose. Records what each request carried. */
	function asksThenAnswers(args: unknown = { question: 'Which unit?', options: ['C', 'F'] }) {
		const sent: unknown[][] = [];
		let turn = 0;
		sendMessage.mockImplementation(
			async (messages: unknown[], opts: Record<string, (s: string) => void>) => {
				sent.push(structuredClone(messages));
				turn += 1;
				if (turn === 1) {
					opts.onToolCallChunk?.(
						JSON.stringify([
							{ id: 'q1', type: 'function', function: { name: 'ask_user', arguments: JSON.stringify(args) } }
						])
					);
					return undefined;
				}
				opts.onChunk?.('converted');
				return undefined;
			}
		);
		return sent;
	}

	async function waitForQuestion(tries = 200) {
		for (let i = 0; i < tries; i++) {
			const q = agenticStore.session.pendingQuestion('conv-loop');
			if (q) return q;
			await new Promise((r) => setTimeout(r, 0));
		}
		return null;
	}

	const toolResultIn = (messages: unknown[]) =>
		(messages as Array<{ role: string; content: unknown }>).find((m) => m.role === 'tool')?.content;

	it('parks on the question, sends the chosen option as the result, and asks no permission', async () => {
		const sent = asksThenAnswers();
		const { rec, done } = runLoop();

		const q = await waitForQuestion();
		expect(q).toEqual({ questions: [{ question: 'Which unit?', options: ['C', 'F'], multiSelect: false }] });
		expect(agenticStore.session.pendingPermissionRequest('conv-loop')).toBeNull();
		agenticStore.session.resolveQuestion('conv-loop', { chosen: ['C'] });
		await done;

		expect(sent).toHaveLength(2);
		expect(toolResultIn(sent[1])).toBe('The user chose: C');
		expect(agenticStore.session.pendingQuestion('conv-loop')).toBeNull();
		expect(rec.callbacks.onFlowComplete).toHaveBeenCalledTimes(1);
	});

	it('a message typed while the question is open is the answer, not an interruption', async () => {
		const sent = asksThenAnswers({ question: 'Which unit?' });
		const { done } = runLoop();
		await waitForQuestion();

		agenticStore.session.injectSteeringMessage('conv-loop', 'Celsius');
		await done;

		expect(sent).toHaveLength(2);
		expect(toolResultIn(sent[1])).toBe('The user answered: Celsius');
		expect(agenticStore.session.hasPendingSteeringMessage('conv-loop')).toBe(false);
	});

	it('a typed message with attachments dismisses the question and goes out as its own message', async () => {
		const sent = asksThenAnswers({ question: 'Which unit?' });
		const { rec, done } = runLoop();
		await waitForQuestion();

		agenticStore.session.injectSteeringMessage('conv-loop', 'see this', [{ type: 'image' } as never]);
		await done;

		// The flow exits at the steering check; chat-send then sends the message.
		expect(sent).toHaveLength(1);
		expect(agenticStore.session.pendingSteeringMessageContent('conv-loop')).toBe('see this');
		const results = rec.callbacks.createToolResultMessage.mock.calls as unknown as Array<[string, string]>;
		expect(results.map(([, c]) => c)[0]).toMatch(/^The user did not answer/);
	});

	it('aborting while the question is open stops the flow and clears the card', async () => {
		const controller = new AbortController();
		const sent = asksThenAnswers();
		const { rec, done } = runLoop({ signal: controller.signal });
		await waitForQuestion();

		controller.abort();
		await done;

		expect(sent).toHaveLength(1);
		expect(agenticStore.session.pendingQuestion('conv-loop')).toBeNull();
		expect(rec.callbacks.onFlowComplete).toHaveBeenCalledTimes(1);
	});
});

/**
 * update_plan through the browser plan port (plan §4, 1.2): saved on the
 * conversation through conversationsStore, the open steps at the tail of each
 * request, one completion nudge. The store's persistence is spied: what is
 * pinned here is the loop's use of it.
 */
describe('update_plan through the browser plan port', () => {
	it('saves the steps on the conversation, sends them at the tail, and nudges once', async () => {
		const { conversationsStore } = await import('$lib/stores/conversations.svelte');
		let stored: unknown[] | null = null;
		const save = vi
			.spyOn(conversationsStore, 'setConversationPlan')
			.mockImplementation(async (_id, steps) => void (stored = steps));
		const get = vi.spyOn(conversationsStore, 'getPlanSteps').mockImplementation(() => stored as never);

		const sent: Array<Array<{ role: string; content: unknown }>> = [];
		let turn = 0;
		sendMessage.mockImplementation(
			async (messages: Array<{ role: string; content: unknown }>, opts: Record<string, (s: string) => void>) => {
				sent.push(structuredClone(messages));
				turn += 1;
				if (turn === 1) {
					opts.onToolCallChunk?.(
						JSON.stringify([
							{
								id: 'p1',
								type: 'function',
								function: {
									name: 'update_plan',
									arguments: JSON.stringify({ steps: [{ text: 'read', status: 'done' }, { text: 'write', status: 'pending' }] })
								}
							}
						])
					);
					return undefined;
				}
				opts.onChunk?.(turn === 2 ? 'Read it.' : 'Wrote it.');
				return undefined;
			}
		);

		try {
			const { rec, done } = runLoop();
			await done;

			expect(save).toHaveBeenCalledWith('conv-loop', [
				{ text: 'read', status: 'done' },
				{ text: 'write', status: 'pending' }
			]);
			expect(agenticStore.session.pendingPermissionRequest('conv-loop')).toBeNull();
			expect(sent).toHaveLength(3);
			expect(String(sent[1].at(-1)?.content)).toContain('Current plan');
			expect(String(sent[2].at(-1)?.content)).toMatch(/^\[Automatic note, not from the user\] These steps are still open:\n- write/);
			expect(rec.callbacks.onFlowComplete).toHaveBeenCalledTimes(1);
		} finally {
			save.mockRestore();
			get.mockRestore();
		}
	});
});

/**
 * A tool name nothing here owns, usually a habit from training (read_file):
 * no permission card, nothing run, and the result names the real tool
 * (shared/agent-core/teaching.mjs).
 */
describe('a call to a tool that does not exist', () => {
	it('is answered with the teaching text, without asking the person', async () => {
		const sent: unknown[][] = [];
		let turn = 0;
		sendMessage.mockImplementation(
			async (messages: unknown[], opts: Record<string, (s: string) => void>) => {
				sent.push(structuredClone(messages));
				turn += 1;
				if (turn === 1) {
					opts.onToolCallChunk?.(
						JSON.stringify([
							{
								id: 'u1',
								type: 'function',
								function: { name: 'read_file', arguments: '{"path":"a.txt"}' }
							}
						])
					);
					return undefined;
				}
				opts.onChunk?.('done');
				return undefined;
			}
		);
		const { done } = runLoop();
		await done;

		expect(agenticStore.session.pendingPermissionRequest('conv-loop')).toBeNull();
		expect(sent).toHaveLength(2);
		const result = (sent[1] as Array<{ role: string; content: unknown }>).find(
			(m) => m.role === 'tool'
		)?.content;
		expect(result).toMatch(
			/^Error: there is no tool named "read_file" here, so nothing was run\./
		);
	});
});

/**
 * Run state (agent-memory plan Phase 1): the browser host turns on the
 * stagnation monitor and working state (shared/agent-core/run-state.mjs).
 * The core's own suite pins what it does; this pins that chat-ui wires it.
 */
describe('run state in the browser host', () => {
	it('answers a fourth identical call without a permission card, and says the run looked stuck', async () => {
		const sent: unknown[][] = [];
		let turn = 0;
		sendMessage.mockImplementation(
			async (messages: unknown[], opts: Record<string, (s: string) => void>) => {
				sent.push(structuredClone(messages));
				turn += 1;
				if (turn <= 4) {
					opts.onToolCallChunk?.(
						JSON.stringify([
							{ id: `call_${turn}`, type: 'function', function: { name: 't', arguments: '{"x":1}' } }
						])
					);
					return undefined;
				}
				opts.onChunk?.('giving up');
				return undefined;
			}
		);

		const { rec, done } = runLoop({ agenticConfig: { enabled: true, maxTurns: 8 } });
		let cards = 0;
		let finished = false;
		void done.then(() => (finished = true));
		while (!finished) {
			if (agenticStore.session.pendingPermissionRequest('conv-loop')) {
				cards++;
				agenticStore.session.resolvePermission('conv-loop', 'once' as never);
			}
			await new Promise((r) => setTimeout(r, 0));
		}
		await done;

		expect(cards).toBe(3);
		const results = (sent[4] as Array<{ role: string; content: unknown }>).filter((m) => m.role === 'tool');
		expect(String(results[3].content)).toMatch(/^Not run: you have called t with these exact arguments 3 times/);
		expect(rec.callbacks.onFlowComplete).toHaveBeenCalledTimes(1);
		// The same failure three times (t has no server here) fired level 1.
		expect(agenticStore.session.stuckNotice('conv-loop')).toMatch(/came back 3 times/);
	});

	it('a stuck run raises the continue card with its summary', async () => {
		agenticStore.session.pendingContinueRequests.set('conv-loop', false);
		const asking = (agenticStore as unknown as {
			requestContinue: (id: string, s?: AbortSignal, r?: unknown) => Promise<boolean>;
		}).requestContinue('conv-loop', undefined, { kind: 'stuck', summary: 'I stopped. How next?', evidence: 'x' });
		expect(agenticStore.session.pendingContinueRequest('conv-loop')).toBe(true);
		expect(agenticStore.session.pendingContinueReason('conv-loop')).toEqual({
			kind: 'stuck',
			summary: 'I stopped. How next?',
			evidence: 'x'
		});
		agenticStore.session.resolveContinue('conv-loop', false);
		await expect(asking).resolves.toBe(false);
	});
});
