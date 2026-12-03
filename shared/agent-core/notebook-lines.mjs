/**
 * agent-core/notebook-lines — the `[notebook: …]` line in a tool result.
 *
 * Every notebook_write / notebook_edit result that changed a page ends with
 *
 *   [notebook: <project id> <page> <undo>]
 *
 * where <undo> is the history version that puts the page back as it was, or
 * `new` when the write created the page (undo deletes it). Hosts turn it into
 * a chip with Undo (agent-memory plan N6), the artifact-card pattern
 * (artifact-lines.mjs).
 *
 * The line is DATA from a tool result: the Undo goes through Nest's routes,
 * which answer only for a project the caller may write. A forged line can at
 * worst show a chip whose Undo fails.
 *
 * Pure: no I/O. Pinned by redstart-nest/scripts/test-notebook.mjs.
 */

/** @typedef {{ projectId: string, page: string, undo: string }} NotebookRef */

const LINE = /^\[notebook: ([A-Za-z0-9-]{1,64}) ([a-z0-9][a-z0-9-]{0,47}) (new|\d{13}(?:-\d+)?-(?:user|assistant)(?:-web)?)\]$/gm

/**
 * @param {string} projectId
 * @param {string} page
 * @param {string | null} undo the history version, or null for a page the write created
 */
export function formatNotebookLine(projectId, page, undo) {
	return `[notebook: ${projectId} ${page} ${undo ?? 'new'}]`;
}

/**
 * Every notebook line in a text, in order.
 * @param {string} text
 * @returns {NotebookRef[]}
 */
export function parseNotebookLines(text) {
	if (typeof text !== 'string' || !text.includes('[notebook: ')) return [];
	return [...text.matchAll(LINE)].map((m) => ({ projectId: m[1], page: m[2], undo: m[3] }));
}

/**
 * The text without its notebook lines, for a host that shows the chip instead.
 * @param {string} text
 */
export function stripNotebookLines(text) {
	return typeof text === 'string' ? text.replace(LINE, '').replace(/\n{3,}/g, '\n\n').trimEnd() : text;
}
