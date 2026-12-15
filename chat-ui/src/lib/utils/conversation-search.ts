/**
 * Search across conversations: their titles and the text of their messages.
 *
 * Client-side on purpose: Nest's GET /conversations already returns every
 * conversation of the account with its messages, and the app keeps that list,
 * so there is nothing to ask the server for. Every branch is searched, not
 * only the one each chat shows; choosing a hit on another branch switches to
 * it (message-jump store).
 */

import type { DatabaseConversation, DatabaseMessage } from '$lib/types/database';

export interface MessageHit {
	messageId: string;
	role: 'user' | 'assistant';
	/** Text around the match, with the match at [matchStart, matchEnd). */
	snippet: string;
	matchStart: number;
	matchEnd: number;
}

export interface ConversationHit {
	conversation: DatabaseConversation;
	titleMatch: boolean;
	/** The best message match, when the words are in a message. */
	hit: MessageHit | null;
	/** How many messages match. */
	count: number;
}

const BEFORE = 40;
const AFTER = 90;

/** A message as it reads: no thinking, and no Markdown marks around the words. */
export function searchable(m: Pick<DatabaseMessage, 'content'>): string {
	return (m.content ?? '')
		.replace(/<think>[\s\S]*?(<\/think>|$)/g, ' ')
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // [text](url) -> text
		.replace(/\s?\[\d{1,3}(?:\s*,\s*\d{1,3})*\]/g, '') // citation numbers
		.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '') // headings, quotes, list marks
		.replace(/(\*\*|__|\*|_|`|~~)(?=\S)([^]*?\S)\1/g, '$2') // emphasis and code
		.replace(/\|/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

export function snippetAround(
	text: string,
	at: number,
	length: number
): { snippet: string; matchStart: number; matchEnd: number } {
	const start = Math.max(0, at - BEFORE);
	const end = Math.min(text.length, at + length + AFTER);
	const lead = start > 0 ? '…' : '';
	const tail = end < text.length ? '…' : '';
	const snippet = lead + text.slice(start, end) + tail;
	const matchStart = lead.length + (at - start);
	return { snippet, matchStart, matchEnd: matchStart + length };
}

/** Pure: the conversations that match, best first. Case-insensitive, whole query as typed. */
export function searchConversations(
	conversations: readonly DatabaseConversation[],
	query: string,
	limit = 50
): ConversationHit[] {
	const q = query.trim().toLowerCase();
	if (!q) return [];
	const out: ConversationHit[] = [];
	for (const conversation of conversations) {
		const titleMatch = conversation.name.toLowerCase().includes(q);
		let hit: MessageHit | null = null;
		let count = 0;
		// Newest first, so the snippet is the latest mention.
		const msgs = [...(conversation.messages ?? [])].sort((a, b) => b.timestamp - a.timestamp);
		for (const m of msgs) {
			if (m.role !== 'user' && m.role !== 'assistant') continue;
			const text = searchable(m);
			const at = text.toLowerCase().indexOf(q);
			if (at < 0) continue;
			count++;
			if (!hit) hit = { messageId: m.id, role: m.role, ...snippetAround(text, at, q.length) };
		}
		if (titleMatch || hit) out.push({ conversation, titleMatch, hit, count });
	}
	out.sort(
		(a, b) =>
			Number(b.titleMatch) - Number(a.titleMatch) ||
			b.conversation.lastModified - a.conversation.lastModified
	);
	return out.slice(0, limit);
}
