/**
 * Is this user-role message one the loop wrote itself?
 *
 * The loop sends its tail (plan D7: the plan note or the completion nudge,
 * a stagnation note, working state) as one user-role message at the end of
 * the request (loop.mjs). The person did not write it, so the server must
 * not treat it as "the latest user message": memory recall matches against
 * what the person last said (agent-memory plan D11), and a plan note that
 * changes every turn would move the recall note every turn.
 *
 * Recognised by how the tail starts, which is always one of the notes below.
 * A person's own message that starts with one of these exact phrases would
 * be skipped too; they are long, bracketed and written in the loop's voice.
 *
 * Pure. Pinned by redstart-nest/scripts/test-agent-core.mjs, which checks
 * every note the loop can put first in its tail.
 */

import { WORKING_STATE_HEADER } from './working-state.mjs';

export const LOOP_NOTE_PREFIXES = Object.freeze([
	// update-plan.mjs: the plan note and the completion nudge.
	'[Automatic note, not from the user]',
	// stagnation.mjs: the level 1 and level 2 notes.
	'[You seem to be stuck.',
	'[You are still stuck.',
	// run-state.mjs continueAfterStuckNote.
	'[The run was paused because it was not making progress.',
	// working-state.mjs render().
	WORKING_STATE_HEADER
]);

/**
 * @param {unknown} content a message's content: a string or an OpenAI parts array
 * @returns {boolean}
 */
export function isLoopNote(content) {
	const text =
		typeof content === 'string'
			? content
			: Array.isArray(content)
				? content.find((p) => p?.type === 'text' && typeof p.text === 'string')?.text ?? ''
				: '';
	const head = text.trimStart();
	return LOOP_NOTE_PREFIXES.some((p) => head.startsWith(p));
}
