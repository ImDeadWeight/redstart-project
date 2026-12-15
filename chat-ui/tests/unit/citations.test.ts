import { describe, expect, it } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import rehypeStringify from 'rehype-stringify';
import { parseSearchPassages, passagesIn, sourcesOnPath, isSearchTool } from '$lib/utils/citations';
import { rehypeCitations } from '$lib/components/app/content/MarkdownContent/plugins/rehype/citations';
import type { DatabaseMessage } from '$lib/types/database';

// The shape Nest's document-search-tool.mjs formatHits writes.
const RESULT = [
	'[1] policies/leave.pdf (part 3)\nStaff may carry over five days.\n\nCarry-over expires in March.',
	'[2] Shared: handbook/benefits.docx (part 1)\nDental is covered after 90 days.',
	'[3] Project: budget.xlsx (part 2)\nQ3 travel: $1,200.',
	'Cite each claim with its passage number and file name, e.g. [1] leave.pdf. Passages marked "Shared:" ...',
	'Searched 12 files.'
].join('\n\n');

describe('parseSearchPassages', () => {
	it('reads numbered passages, their origin, path, part and text', () => {
		const p = parseSearchPassages(RESULT);
		expect(p.map((x) => [x.n, x.origin, x.path, x.part])).toEqual([
			[1, 'own', 'policies/leave.pdf', 3],
			[2, 'shared', 'handbook/benefits.docx', 1],
			[3, 'project', 'budget.xlsx', 2]
		]);
		// A blank line inside a passage stays in it; the trailer is not part of the last one.
		expect(p[0].text).toBe('Staff may carry over five days.\n\nCarry-over expires in March.');
		expect(p[2].text).toBe('Q3 travel: $1,200.');
	});

	it('finds nothing in a no-match result', () => {
		expect(
			parseSearchPassages('No passage in your documents matches "x".\n\nSearched 3 files.')
		).toEqual([]);
	});

	it('knows the tool by name, namespaced or not', () => {
		expect(isSearchTool('search_documents')).toBe(true);
		expect(isSearchTool('redstart__search_documents')).toBe(true);
		expect(isSearchTool('web_search')).toBe(false);
	});
});

const msg = (id: string, role: string, extra: Partial<DatabaseMessage> = {}) =>
	({
		id,
		convId: 'c',
		type: 'text',
		timestamp: 0,
		role,
		content: '',
		parent: null,
		children: [],
		...extra
	}) as DatabaseMessage;

describe('passagesIn / sourcesOnPath', () => {
	const path = [
		msg('u1', 'user', { content: 'How much leave carries over?' }),
		msg('a1', 'assistant', {
			toolCalls: JSON.stringify([
				{ id: 'c1', function: { name: 'search_documents' } },
				{ id: 'c2', function: { name: 'web_fetch' } }
			])
		}),
		msg('t1', 'tool', { toolCallId: 'c1', content: RESULT }),
		msg('t2', 'tool', {
			toolCallId: 'c2',
			content: '[1] not/a/search.pdf (part 1)\nfrom another tool'
		}),
		msg('a2', 'assistant', { content: 'Five days [1].' }),
		msg('u2', 'user', { content: 'Thanks' }),
		msg('a3', 'assistant', { content: 'You are welcome.' })
	];

	it('takes only search_documents results', () => {
		expect(passagesIn(path).map((p) => p.path)).toEqual([
			'policies/leave.pdf',
			'handbook/benefits.docx',
			'budget.xlsx'
		]);
	});

	it('groups by reply, under the question, and skips replies that did not search', () => {
		const s = sourcesOnPath(path);
		expect(s).toHaveLength(1);
		expect(s[0].messageId).toBe('a1');
		expect(s[0].question).toBe('How much leave carries over?');
	});
});

async function render(md: string, nums: number[]) {
	const citations = new Map(nums.map((n) => [n, { title: `file ${n}` }]));
	const out = await unified()
		.use(remarkParse)
		.use(remarkRehype)
		.use(rehypeCitations, { citations })
		.use(rehypeStringify)
		.process(md);
	return String(out);
}

describe('rehypeCitations', () => {
	it('turns known [n] and [n, m] into chips', async () => {
		const html = await render('Five days [1], dental after 90 [2, 3].', [1, 2, 3]);
		expect(html.match(/data-cite="(\d)"/g)).toEqual([
			'data-cite="1"',
			'data-cite="2"',
			'data-cite="3"'
		]);
		expect(html).toContain('title="file 1"');
	});

	it('leaves unknown numbers, code and links alone', async () => {
		const html = await render('See [7], `arr[1]` and [a link [1]](https://x.test).', [1]);
		expect(html).not.toContain('data-cite');
	});

	it('does nothing without citations', async () => {
		const html = await render('Plain [1].', []);
		expect(html).toContain('[1]');
	});
});
