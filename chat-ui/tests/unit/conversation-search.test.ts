import { describe, expect, it } from 'vitest';
import { searchConversations } from '$lib/utils/conversation-search';
import type { DatabaseConversation, DatabaseMessage } from '$lib/types/database';

const m = (id: string, role: string, content: string, timestamp: number) =>
	({
		id,
		convId: 'x',
		type: 'text',
		role,
		content,
		timestamp,
		parent: null,
		children: []
	}) as DatabaseMessage;
const c = (id: string, name: string, lastModified: number, messages: DatabaseMessage[] = []) =>
	({ id, name, lastModified, currNode: null, messages }) as unknown as DatabaseConversation;

const convs = [
	c('a', 'Printer lease quotes', 3, [
		m('a1', 'user', 'Which printer is cheapest?', 1),
		m('a2', 'assistant', '<think>toner math</think>Copyline is cheapest over 36 months.', 2)
	]),
	c('b', 'Board minutes', 5, [m('b1', 'assistant', 'The board approved the Copyline lease.', 1)]),
	c('d', 'Copyline renewal', 1)
];

describe('searchConversations', () => {
	it('finds message text and titles, title matches first', () => {
		const hits = searchConversations(convs, 'copyline');
		expect(hits.map((h) => h.conversation.id)).toEqual(['d', 'b', 'a']);
		expect(hits[1].hit?.messageId).toBe('b1');
	});

	it('marks the match inside the snippet', () => {
		const [hit] = searchConversations(convs, 'APPROVED');
		const h = hit.hit!;
		expect(h.snippet.slice(h.matchStart, h.matchEnd)).toBe('approved');
	});

	it('does not search thinking', () => {
		expect(searchConversations(convs, 'toner')).toEqual([]);
	});

	it('counts every matching message', () => {
		expect(searchConversations(convs, 'cheapest')[0].count).toBe(2);
	});

	it('returns nothing for an empty query', () => {
		expect(searchConversations(convs, '  ')).toEqual([]);
	});
});

describe('searchable', () => {
	it('reads Markdown as plain words', async () => {
		const { searchable } = await import('$lib/utils/conversation-search');
		expect(
			searchable({
				content:
					'## Totals\n\n- Only **OfficeWorks** includes `toner` [3]. See [the quote](https://x.test).'
			})
		).toBe('Totals Only OfficeWorks includes toner. See the quote.');
	});
});
