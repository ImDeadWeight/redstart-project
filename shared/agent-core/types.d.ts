/**
 * agent-core types — the loop's messages, timings and ports.
 *
 * The core is plain ESM with JSDoc types so one file runs in the browser
 * (chat-ui bundles it), under plain Node (the benchmark and
 * scripts/test-agent-core.mjs) and, from Phase 3, in the daemon. These types
 * are structural on purpose: chat-ui's richer types (ApiChatMessageData,
 * ChatMessageTimings, DatabaseMessage) are assignable to them, so the host
 * passes its own objects through without converting.
 *
 * A host adapts the ports; it never branches the loop (plan D2).
 */

export interface AgentToolCall {
	id: string;
	type: 'function';
	function: { name: string; arguments: string };
}

/** What a model stream reports before normalisation: every field optional. */
export interface RawToolCall {
	id?: string;
	type?: string;
	function?: { name?: string; arguments?: string };
}

export interface AgentContentPart {
	type: string;
	text?: string;
	image_url?: { url: string };
}

export interface AgentMessage {
	role: string;
	content?: string | AgentContentPart[] | unknown;
	reasoning_content?: string;
	tool_calls?: AgentToolCall[];
	tool_call_id?: string;
}

export interface LlmStats {
	predicted_n: number;
	predicted_ms: number;
	prompt_n: number;
	prompt_ms: number;
}

export interface ToolCallTiming {
	name: string;
	duration_ms: number;
	success: boolean;
}

export interface TurnStats {
	turn: number;
	llm: LlmStats;
	toolCalls: ToolCallTiming[];
	toolsMs: number;
}

export interface AgenticTimings {
	turns: number;
	toolCallsCount: number;
	toolsMs: number;
	toolCalls?: ToolCallTiming[];
	perTurn?: TurnStats[];
	llm: LlmStats;
}

/** One completion's timings, as llama-server reports them. */
export interface Timings {
	predicted_n?: number;
	predicted_ms?: number;
	prompt_n?: number;
	prompt_ms?: number;
	cache_n?: number;
	agentic?: AgenticTimings;
}

/**
 * Per-turn state, owned by the loop so it survives a throw: when the stream
 * fails mid-turn the loop still saves what had arrived. `captured` spans turns
 * (seeded from the previous one, read back after this one).
 */
export interface TurnAccumulator {
	content: string;
	reasoning: string;
	toolCalls: RawToolCall[];
	timings: Timings | undefined;
	captured: Timings | undefined;
}

/**
 * The `store` port: how the loop records what happened. chat-ui's
 * AgenticFlowCallbacks are this shape (the streaming callbacks are the model
 * port's business, not the loop's).
 */
export interface AgentStoreCallbacks<A = unknown> {
	onAssistantTurnComplete?: (
		content: string,
		reasoningContent: string | undefined,
		timings: Timings | undefined,
		toolCalls: AgentToolCall[] | undefined
	) => Promise<void>;
	createToolResultMessage?: (
		toolCallId: string,
		content: string,
		extras?: A[]
	) => Promise<{ id: string } | undefined | void>;
	createAssistantMessage?: () => Promise<unknown>;
	onAttachments?: (messageId: string, extras: A[]) => void;
	onFlowComplete?: (timings?: Timings) => void;
	onTurnComplete?: (intermediateTimings: Timings) => void;
}

/** One question of an ask_user call. */
export interface AskQuestion {
	/** The tab label on a several-question card (D44). Absent: "Question N". */
	header?: string;
	question: string;
	/** 2 to 4, distinct. Absent: a free-text question. */
	options?: string[];
	multiSelect: boolean;
}

/**
 * An ask_user call, checked (ask-user.mjs parseAskArguments). Always a list,
 * 1 to 4, whichever form the model wrote (D43).
 */
export interface AskRequest {
	questions: AskQuestion[];
}

/** What the person said to one question. Both may be set: a choice plus a note. */
export interface AskReply {
	chosen?: string[];
	text?: string;
}

/**
 * What the person said. `answers`, one per question in order (null: that one
 * not answered), is how a card answers several questions. Without it, the
 * top-level reply answers a one-question request, or, for several, is one
 * message meant for all of them (a steering message typed instead).
 */
export interface AskAnswer extends AskReply {
	answers?: Array<AskReply | null>;
}

/** One update_plan step (update-plan.mjs). */
export interface PlanStep {
	text: string;
	status: 'pending' | 'in_progress' | 'done' | 'skipped';
	note?: string;
}

export interface ToolCallParserConfig {
	/** Any of 'braces', 'xml', 'fn', 'json', tried in order. */
	patterns: string[];
	/** Only these names are recognised as calls. */
	availableTools: Array<{ name: string }>;
}

export interface ParsedToolCall {
	name: string;
	arguments: string;
}

export interface ToolExecution {
	text: string;
	isError: boolean;
}

/**
 * `A` is the host's attachment type: the core never looks inside one, it only
 * carries what `extractAttachments` returned to the store callbacks and to
 * `extraParts`.
 */
/** working-state.mjs facts(): what a run recorded, for the compaction summary. */
export interface RunFacts {
	/** `exports`: what the file offers others (working-state.mjs exportsOf), when its text was known. */
	files: { path: string; state: 'created' | 'changed' | 'deleted'; exports?: string }[];
	errors: string[];
}

export interface AgentPorts<A = unknown> {
	model: {
		/**
		 * Stream one turn. Fill `acc` as chunks arrive (never replace it), and
		 * throw on a stream error or abort. The loop folds `acc.timings` into its
		 * totals afterwards.
		 */
		streamTurn(req: {
			acc: TurnAccumulator;
			messages: AgentMessage[];
			signal?: AbortSignal;
			/**
			 * What the run state has recorded so far (files changed, open
			 * errors), when the host opted in. A host that compacts inside the
			 * turn hands it to the summarizer (agent-memory Phase 4, C3).
			 */
			runFacts?: RunFacts | null;
		}): Promise<void>;
	};
	tools: {
		/** Run one call. Throw an AbortError to stop the flow; any other throw becomes an error result. */
		execute(call: AgentToolCall, signal?: AbortSignal): Promise<ToolExecution>;
		/** Lift inline payloads out of a result before it is stored. Default: none. */
		extractAttachments?(text: string): { text: string; attachments: A[] };
		/** Extra content parts (images for a vision model) sent with this result. Default: none. */
		extraParts?(text: string, attachments: A[]): Promise<AgentContentPart[]>;
	};
	gate: {
		/** Authorise one call. `false` means denied. Resolve `false` on abort. */
		approve(call: AgentToolCall, signal?: AbortSignal): Promise<boolean>;
	};
	/**
	 * The person behind the flow, for `ask_user` (ask-user.mjs). Omitted: the
	 * call goes through the gate and the executor like any other tool (Nest
	 * answers it with an error, since only a host can ask).
	 */
	ask?: {
		/**
		 * Put the question to the person and resolve with their answer, or
		 * null when they dismiss it. Resolve null on abort. A message the
		 * person types while the question is open is their answer: resolve
		 * with it as `text` and consume it, so the steering check that follows
		 * does not also treat it as an interruption.
		 */
		user(request: AskRequest, signal?: AbortSignal, call?: AgentToolCall): Promise<AskAnswer | null>;
		/**
		 * An ask_user call whose arguments were malformed: the loop answered it
		 * with `error` and asked nobody. For a host that records every call
		 * (the bench). Optional.
		 */
		invalid?(call: AgentToolCall, error: string): void;
	};
	/**
	 * Where the conversation's plan lives, for `update_plan` (update-plan.mjs).
	 * Omitted: the call goes through the gate and the executor like any other
	 * tool, there is no tail note and no completion check.
	 */
	plan?: {
		/** The current steps, or null with no plan. Read before every turn. */
		get(): readonly PlanStep[] | null;
		/** Store the whole new list. A throw becomes an error result. */
		save(steps: PlanStep[], call?: AgentToolCall): Promise<void> | void;
		/** A malformed update_plan the loop answered with `error`. Optional. */
		invalid?(call: AgentToolCall, error: string): void;
		/**
		 * The one completion check (a turn that answers with steps open gets
		 * one more). Default on; the bench turns it off to measure the tool
		 * alone (plan U5).
		 */
		completionCheck?: boolean;
	};
	limit: {
		/**
		 * May the flow go on? Resolve `false` on abort. Asked when the turn
		 * limit is reached (no `reason`), and, for a host with `runState`, when
		 * the run is stuck (`reason.kind === 'stuck'`: show `summary`, which
		 * says what was tried and ends in a question). Declining a stuck run
		 * saves the summary as the flow's answer.
		 */
		askContinue(signal?: AbortSignal, reason?: ContinueReason): Promise<boolean>;
	};
	/**
	 * Run state (run-state.mjs): the stagnation monitor and the working state,
	 * one per flow. Omitted: the loop behaves exactly as before, with no
	 * refusals and no notes.
	 */
	runState?: {
		/** A tool's security class (read, write, destructive, network, execute); unknown reads as 'read'. */
		classOf(name: string): string | null | undefined;
		/** True once the host has trimmed this conversation (compaction folded something). Default false. */
		trimmed?(): boolean;
		/**
		 * The web tools the model has (web_search, web_fetch): the notes say to
		 * look a failure up. A function is asked each time, for a host whose
		 * tool list loads after the flow starts.
		 */
		lookupTools?: readonly string[] | (() => readonly string[]);
		/** Threshold overrides (stagnation.mjs STAGNATION_LIMITS). */
		limits?: Partial<Record<string, number>>;
		/** A recovery fired, any level: for a host that shows it in the chat or logs it. */
		onRecovery?(recovery: StagnationRecovery): void;
	};
	steering: {
		/** True while a user message typed mid-flow is waiting to be sent. */
		pending(): boolean;
	};
	/**
	 * The fallback parser's settings for this turn, or null when it is off.
	 * Asked once per turn that ends with no structured tool_calls; the loop
	 * then looks for a call the model wrote out as text. Omitted: off.
	 */
	fallbackParser?(): ToolCallParserConfig | null;
	/** Turn and call counters, for a host that shows them live. */
	progress?(patch: { currentTurn?: number; totalToolCalls?: number }): void;
	/** Wall clock for tool timings, in ms. Default: performance.now. */
	now?(): number;
	/** Yield to the host between a prompt resolving and the loop going on. Default: one macrotask. */
	yield?(): Promise<void>;
	log?(message: string): void;
}

/** Why the loop asks to continue, when it is not the turn limit. */
export interface ContinueReason {
	kind: 'stuck';
	/** For the person: what was seen and tried, ending in a question. */
	summary: string;
	/** What was seen, in one or two sentences. */
	evidence: string;
}

/** stagnation.mjs's Recovery, as a host receives it. */
export interface StagnationRecovery {
	detector: string;
	level: 1 | 2 | 3;
	evidence: string;
	note: string;
	stop: boolean;
	action?: string;
}

export interface AgentLoopParams<A = unknown> {
	/** The conversation so far. Appended to in place as the flow runs. */
	messages: AgentMessage[];
	maxTurns: number;
	ports: AgentPorts<A>;
	callbacks: AgentStoreCallbacks<A>;
	signal?: AbortSignal;
}

/**
 * runToolCalls' result. 'stopped': the flow is over and onFlowComplete has
 * ALREADY been called; the caller returns without completing again. 'done':
 * carry on (every call ran, or steering cut the rest short).
 */
export type ToolCallsOutcome = 'done' | 'stopped';
