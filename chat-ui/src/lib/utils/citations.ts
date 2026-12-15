/**
 * Citations from knowledge search (search_documents), for the chips in a
 * reply and the workspace pane's Sources tab.
 *
 * Nest's tool numbers its passages and asks the model to cite them as [n]
 * (document-search-tool.mjs formatHits):
 *
 *   [1] Shared: policies/leave.pdf (part 3)
 *   <passage text>
 *
 *   [2] notes/q3.docx (part 1)
 *   ...
 *
 *   Cite each claim with its passage number and file name, ...
 *
 * Everything here reads that text; nothing new is asked of Nest. Numbers
 * restart with every search, so within one reply a later search's [n] wins.
 */

import type { DatabaseMessage } from '$lib/types/database';

export type PassageOrigin = 'own' | 'shared' | 'project';

export interface CitedPassage {
	n: number;
	origin: PassageOrigin;
	/** As Nest gave it, without the "Shared: " / "Project: " label. */
	path: string;
	part: number;
	text: string;
}

export interface ReplySources {
	/** The assistant message the reply's text is in (the first of its turn). */
	messageId: string;
	/** The question the reply answers, when there is one. */
	question: string | null;
	passages: CitedPassage[];
}

const HEADER = /^\[(\d{1,3})\] (Shared: |Project: )?(.+?) \(part (\d+)\)$/gm;
const TRAILER = /\n\nCite each claim with its passage number/;

export function isSearchTool(name: string | undefined | null): boolean {
	return !!name && (name === 'search_documents' || name.endsWith('__search_documents'));
}

/** Pure: the passages in one search_documents result. */
export function parseSearchPassages(text: string | null | undefined): CitedPassage[] {
	if (!text) return [];
	const body = text.split(TRAILER)[0];
	const heads = [...body.matchAll(HEADER)];
	return heads.map((h, i) => {
		const start = (h.index ?? 0) + h[0].length + 1;
		const end = i + 1 < heads.length ? (heads[i + 1].index ?? body.length) : body.length;
		const label = h[2];
		return {
			n: Number(h[1]),
			origin: label === 'Shared: ' ? 'shared' : label === 'Project: ' ? 'project' : 'own',
			path: h[3],
			part: Number(h[4]),
			text: body.slice(start, end).trim()
		};
	});
}

interface ToolCallLike {
	id?: string;
	function?: { name?: string };
}

function toolCallsOf(m: DatabaseMessage): ToolCallLike[] {
	if (!m.toolCalls) return [];
	try {
		const parsed = JSON.parse(m.toolCalls);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

/**
 * The passages found in one stretch of a reply: its assistant messages and
 * tool results, in order. Later searches replace earlier numbers.
 */
export function passagesIn(messages: readonly DatabaseMessage[]): CitedPassage[] {
	const searchCalls = new Set<string>();
	for (const m of messages) {
		if (m.role !== 'assistant') continue;
		for (const tc of toolCallsOf(m))
			if (tc.id && isSearchTool(tc.function?.name)) searchCalls.add(tc.id);
	}
	const byN = new Map<number, CitedPassage>();
	for (const m of messages) {
		if (m.role !== 'tool' || !m.toolCallId || !searchCalls.has(m.toolCallId)) continue;
		for (const p of parseSearchPassages(m.content)) byN.set(p.n, p);
	}
	return [...byN.values()].sort((a, b) => a.n - b.n);
}

/**
 * Every reply on the shown path that searched, with what it found, for the
 * Sources tab. A reply runs from an assistant message to the next user one.
 */
export function sourcesOnPath(path: readonly DatabaseMessage[]): ReplySources[] {
	const out: ReplySources[] = [];
	let question: string | null = null;
	let i = 0;
	while (i < path.length) {
		const m = path[i];
		if (m.role === 'user') {
			question = m.content;
			i++;
			continue;
		}
		if (m.role !== 'assistant') {
			i++;
			continue;
		}
		let j = i;
		while (j < path.length && path[j].role !== 'user') j++;
		const passages = passagesIn(path.slice(i, j));
		if (passages.length) out.push({ messageId: m.id, question, passages });
		i = j;
	}
	return out;
}

/** The file name of a passage's path. */
export function passageFileName(p: Pick<CitedPassage, 'path'>): string {
	return p.path.split('/').pop() || p.path;
}
