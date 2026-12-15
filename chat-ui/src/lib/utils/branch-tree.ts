/**
 * The conversation as a tree of turns, for the workspace pane's Branches tab.
 *
 * Messages are stored as a tree already (parent/children), but most of its
 * nodes are not turns a person would recognise: the root, tool results, and
 * the assistant messages that only called tools before the reply went on.
 * This keeps the user prompts and the assistant messages a person reads,
 * and joins each to the nearest kept descendants.
 */

import type { DatabaseMessage } from '$lib/types/database';

export interface BranchNode {
	message: DatabaseMessage;
	children: BranchNode[];
	/** On the path the chat is showing now. */
	onPath: boolean;
}

function isHidden(m: DatabaseMessage, byId: Map<string, DatabaseMessage>): boolean {
	if (m.type === 'root' || m.role === 'tool' || m.role === 'system') return true;
	if (m.role === 'assistant' && m.children.length > 0) {
		// An assistant step whose only follow-ups are tool results: the reply
		// carries on after them, so this step is part of that reply.
		const kids = m.children.map((id) => byId.get(id)).filter(Boolean) as DatabaseMessage[];
		if (kids.length > 0 && kids.every((k) => k.role === 'tool')) return true;
	}
	return false;
}

export function buildBranchTree(
	messages: readonly DatabaseMessage[],
	pathIds: ReadonlySet<string>
): BranchNode[] {
	const byId = new Map(messages.map((m) => [m.id, m]));

	const visibleChildren = (m: DatabaseMessage, seen: Set<string>): DatabaseMessage[] => {
		const out: DatabaseMessage[] = [];
		for (const id of m.children) {
			const child = byId.get(id);
			if (!child || seen.has(id)) continue;
			seen.add(id);
			if (isHidden(child, byId)) out.push(...visibleChildren(child, seen));
			else out.push(child);
		}
		return out;
	};

	const seen = new Set<string>();
	const toNode = (m: DatabaseMessage): BranchNode => ({
		message: m,
		onPath: pathIds.has(m.id),
		children: visibleChildren(m, seen).map(toNode)
	});

	const roots = messages.filter((m) => m.parent === null || !byId.has(m.parent));
	const top: DatabaseMessage[] = [];
	for (const r of roots) {
		if (seen.has(r.id)) continue;
		seen.add(r.id);
		if (isHidden(r, byId)) top.push(...visibleChildren(r, seen));
		else top.push(r);
	}
	return top.map(toNode);
}

/** How many places the conversation forks. */
export function countForks(nodes: readonly BranchNode[]): number {
	let n = nodes.length > 1 ? 1 : 0;
	for (const node of nodes) n += countForks(node.children);
	return n;
}

/** A one-line label for a message: its first line of text, or what it holds. */
export function branchLabel(m: DatabaseMessage, max = 90): string {
	const text = (m.content ?? '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
	const line =
		text
			.split('\n')
			.find((l) => l.trim().length > 0)
			?.trim() ?? '';
	const clean = line.replace(/^#+\s*/, '').replace(/[*_`]/g, '');
	if (clean) return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
	if (m.extra?.length) return `${m.extra.length} attachment${m.extra.length === 1 ? '' : 's'}`;
	return m.role === 'assistant' ? '(no text)' : '(empty)';
}
