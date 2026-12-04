/**
 * agent-core/attachment-note — the line that tells the model where the files
 * attached to a message were saved, and how each offered tool reaches them.
 *
 * chat-ui uploads a message's attachments to `chats/<conversationId>/` in the
 * caller's documents space (utils/workspace-upload.ts) and appends this note;
 * the agent bench appends the same note to a task with fixtures. One builder,
 * here, so the two cannot drift: the bench measures what a chat user gets.
 *
 * Why it names tools. The first version said only "saved to the Python
 * workspace (run_python's working directory)". In the 2026-11-11 baseline both
 * models then went looking with the File System tools, which work on a
 * different folder that never holds attachments, or called read_document with
 * the bare name, which then needed `chats/<id>/<name>` (read_document has
 * since learned to look in the conversation's workspace). About 45 of the 35B's 57
 * tool errors were that, and it cost the 4B docs-rename and multi-chain. So
 * the note now says, for each tool family that is OFFERED, how it reaches the
 * files. Until 2026-12-03 it said the File System tools could not; they work
 * in the same folder since (unified-files plan D1), and the note gives them
 * the chat folder's path. Tools that are not offered are not named: a small
 * model calls what it is told about.
 */

// How each block of the note opens. It was exported for tool retrieval, which
// left the note out of its query; that query went with per-turn selection
// (master plan 3.3), and so did stripAttachmentNote.
const ATTACHMENT_NOTE_MARKERS = Object.freeze([
	"[Attached file saved to this chat's workspace:",
	"[Attached files saved to this chat's workspace:",
	"[Could not save to this chat's workspace:"
]);

/**
 * @param {{
 *   saved: string[],
 *   failed?: string[],
 *   conversationId: string,
 *   hasTool: (name: string) => boolean,
 *   fileSystemTools?: string[]
 * }} params `saved`: workspace-relative paths that were saved; `failed`:
 *   "name (reason)" for each upload that failed; `fileSystemTools`: the File
 *   System capability's tool names, in the order the host lists them. The
 *   host knows which they are (chat-ui by each tool's `redstart/capability`,
 *   the bench from tool-metadata), so the core keeps no copy of the list to
 *   drift (master plan Phase 3.1). Only the offered ones are named.
 * @returns {string | null} the text to append to the user's message, or null
 *   when there is nothing to say
 */
export function attachmentNote({ saved, failed = [], conversationId, hasTool, fileSystemTools = [] }) {
	/** @type {string[]} */
	const parts = [];
	if (saved.length > 0) {
		const plural = saved.length > 1;
		const first = saved[0];
		const lines = [`${ATTACHMENT_NOTE_MARKERS[plural ? 1 : 0]} ${saved.join(', ')}`];
		if (hasTool('run_python')) {
			lines.push(
				// The explicit "not chats/..." is for small models: shown the
				// read_document path below, Qwen3-4B copied it into run_python
				// (agent bench, 2026-11-11).
				`- run_python runs in that folder: open ${plural ? 'them' : 'it'} by name, e.g. open(${JSON.stringify(first)}), not open(${JSON.stringify(`chats/${conversationId}/${first}`)}). To rename, move or delete ${plural ? 'them' : 'it'}, use run_python (os.rename, os.remove).`
			);
		}
		if (hasTool('read_document')) {
			// By name alone: read_document looks in the conversation's
			// workspace when the documents folder has no such path. Until
			// 2026-11-11 this line gave the full "chats/<id>/<name>" path;
			// both bench models called it with the bare name anyway.
			lines.push(`- read_document opens ${plural ? 'them' : 'it'} by name too: read_document(${JSON.stringify(first)}).`);
		}
		const fsOffered = fileSystemTools.filter((t) => hasTool(t));
		if (fsOffered.length > 0) {
			const named = fsOffered.slice(0, 3).join(', ');
			// The same folder since 2026-12-03 (unified-files plan D1): they
			// reach the files by the chat folder's path, not by name.
			lines.push(`- The File System tools (${named}${fsOffered.length > 3 ? ', ...' : ''}) reach ${plural ? 'them' : 'it'} under this chat's folder: ${JSON.stringify(`chats/${conversationId}/${first}`)}.`);
		}
		parts.push(`${lines.join('\n')}]`);
	}
	if (failed.length > 0) parts.push(`${ATTACHMENT_NOTE_MARKERS[2]} ${failed.join('; ')}]`);
	return parts.length > 0 ? parts.join('\n') : null;
}
