/**
 * agent-core/run-state — the stagnation monitor and the working state, as the
 * loop runs them for a host that opts in (agent-memory plan Phase 1, D6-D8).
 *
 * Until 2026-12-01 both were wired only in Yellowscript. Chat-ui and the task
 * runner, which run long tool chains on small models, had neither: a run
 * that repeated itself was stopped by nothing but the turn limit, and once
 * compaction had folded the oldest results into a 400-token summary the
 * model lost which files it had changed and which errors were still open.
 *
 * The loop owns one of these per flow (one user message and all it leads
 * to); the host supplies only its tool class lookup (call-kind.mjs). Per
 * round:
 *
 *   startResponse()   before each request
 *   streamReasoning(chunk), streamArguments(index, chunk, name)
 *                     as the response streams: a recovery means drop it
 *   before(call)      before a call goes to the gate: a refusal, or null
 *   after(call, …)    once it has an answer
 *   endRound()        after the round's calls: a recovery, or null
 *   tail(trimmed)     the notes the next request carries at its tail
 *
 * The tail is never pushed into the history, so the prefix the server has
 * cached is unchanged (plan D3, D7). Working state rides only once the host
 * reports that something was trimmed: before that the results it stands in
 * for are all still there.
 *
 * Pure: no I/O. Pinned by redstart-nest/scripts/test-agent-core.mjs.
 */

import { classifyToolCall } from './call-kind.mjs';
import { createStagnationMonitor, DEBUGGING_PROCEDURE } from './stagnation.mjs';
import { createWorkingState } from './working-state.mjs';

/**
 * @typedef {import('./stagnation.mjs').Recovery} Recovery
 * @typedef {import('./call-kind.mjs').CallClassification} CallClassification
 * @typedef {{ id: string, function: { name: string, arguments: string } }} Call
 */

/**
 * The note the model reads when the person chose to go on after a level 3
 * stop: the run was stuck, and going on the same way will not help.
 *
 * @param {string} evidence
 */
export function continueAfterStuckNote(evidence) {
	return `[The run was paused because it was not making progress. ${evidence} The person chose to continue: change approach rather than repeat what failed. ${DEBUGGING_PROCEDURE}]`;
}

/**
 * @param {{
 *   classOf: (name: string) => string | null | undefined,
 *   lookupTools?: readonly string[] | (() => readonly string[]),
 *   limits?: Partial<typeof import('./stagnation.mjs').STAGNATION_LIMITS>
 * }} options
 */
export function createRunState(options) {
	const monitor = createStagnationMonitor(options.limits ?? {}, { lookupTools: options.lookupTools ?? [] });
	const working = createWorkingState();
	/** @type {Map<string, CallClassification>} */
	const classified = new Map();
	/** @type {string | null} owed to the next request only */
	let pendingNote = null;

	/** @param {Call} call */
	const classify = (call) => {
		let c = classified.get(call.id);
		if (!c) {
			c = classifyToolCall(call, options.classOf);
			classified.set(call.id, c);
		}
		return c;
	};

	/** What the monitor counts: a script is its own action (call-kind.mjs). @param {CallClassification} c */
	const info = (c) => ({ name: c.name, args: c.args, kind: c.kind, ...(c.family ? { family: c.family } : {}) });
	/**
	 * What working state keeps: for code, the tool, so a failed script is
	 * closed by the next one that works (a rewrite, not a rerun).
	 * @param {CallClassification} c
	 */
	const stateInfo = (c) => ({ name: c.name, args: c.args, kind: c.kind, ...(c.family ? { family: c.name } : {}) });

	/**
	 * A level 1 or 2 recovery's note is owed to the next request; a level 3
	 * one is the host's to put to the person (the loop asks through
	 * limit.askContinue).
	 *
	 * @param {Recovery | null} recovery
	 */
	const owed = (recovery) => {
		if (recovery && !recovery.stop) pendingNote = recovery.note;
		return recovery;
	};

	return {
		startResponse() {
			monitor.startResponse();
		},

		/**
		 * Before the gate: the text to answer the call with instead of running
		 * it (an exact repeat, or an action paused at level 2), or null.
		 *
		 * @param {Call} call
		 * @returns {{ text: string, reason: 'repeated' | 'blocked' } | null}
		 */
		before(call) {
			const refused = monitor.check(info(classify(call)));
			return refused ? { text: refused.refuse, reason: refused.reason } : null;
		},

		/**
		 * What came of a call. `refused` when before() refused it, `rejected`
		 * when the person denied it.
		 *
		 * @param {Call} call
		 * @param {{ ok: boolean, text: string, rejected?: boolean, refused?: 'repeated' | 'blocked' }} outcome
		 */
		after(call, outcome) {
			const c = classify(call);
			classified.delete(call.id);
			const ok = outcome.ok && !outcome.rejected && !outcome.refused;
			const writes = ok ? c.writes : [];
			monitor.record(info(c), {
				ok,
				...(outcome.rejected ? { rejected: true } : {}),
				...(outcome.refused ? { refused: outcome.refused } : {}),
				text: outcome.text,
				reads: ok ? c.reads : [],
				writes: writes.map((w) => ({ path: w.path, after: w.after }))
			});
			working.observe(stateInfo(c), {
				ok,
				// A refused call ran nothing: no error of its own to keep.
				rejected: !!(outcome.rejected || outcome.refused),
				text: outcome.text,
				writes
			});
		},

		/**
		 * The round's calls are done: does a pattern show?
		 *
		 * @returns {Recovery | null}
		 */
		endRound() {
			return owed(monitor.endRound());
		},

		/**
		 * A chunk of the reasoning as it streams (detector d, and e's count).
		 * A recovery means the loop drops this response.
		 *
		 * @param {string} chunk
		 * @returns {Recovery | null}
		 */
		streamReasoning(chunk) {
			return owed(monitor.reasoning(chunk));
		},

		/**
		 * A chunk of one tool call's arguments as they stream (detector f).
		 * A recovery means the loop drops this response.
		 *
		 * @param {number} index the call's place in the response
		 * @param {string} chunk
		 * @param {string} name the tool, when the stream has named it
		 * @returns {Recovery | null}
		 */
		streamArguments(index, chunk, name) {
			const kind = name ? classifyToolCall({ function: { name, arguments: '{}' } }, options.classOf).kind : undefined;
			return owed(monitor.toolArguments(index, chunk, kind));
		},

		/** The person answered an ask_user question: new evidence. */
		heard() {
			monitor.heard();
		},

		/** The person chose to go on after a level 3 stop. @param {{ evidence: string }} recovery */
		continued(recovery) {
			pendingNote = continueAfterStuckNote(recovery.evidence);
		},

		/**
		 * The notes for the next request's tail, in order: the stagnation note
		 * owed (once), then working state when trimming has started.
		 *
		 * @param {boolean} trimmed
		 * @returns {string[]}
		 */
		tail(trimmed) {
			/** @type {string[]} */
			const notes = [];
			if (pendingNote) notes.push(pendingNote);
			pendingNote = null;
			if (trimmed && !working.empty) notes.push(working.render());
			return notes;
		},

		/** Files changed and open errors so far (working-state facts()). */
		facts() {
			return working.facts();
		},

		/** Every recovery so far, oldest first. */
		get firings() {
			return monitor.firings;
		}
	};
}
