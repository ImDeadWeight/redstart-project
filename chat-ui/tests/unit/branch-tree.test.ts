import { describe, expect, it } from 'vitest';
import { buildBranchTree, branchLabel, countForks } from '$lib/utils/branch-tree';
import type { DatabaseMessage } from '$lib/types/database';

let t = 0;
function msg(
	id: string,
	role: string,
	parent: string | null,
	children: string[],
	extra: Partial<DatabaseMessage> = {}
): DatabaseMessage {
	return {
		id,
		convId: 'c',
		type: role === 'root' ? 'root' : 'text',
		timestamp: ++t,
		role,
		content: `${id} text`,
		parent,
		children,
		...extra
	} as DatabaseMessage;
}

// root → u1 → a1 (calls a tool) → tool → a1b (the reply)
//          ↘ a2 (a regenerated reply)            a1b → u2
const messages = [
	msg('root', 'root', null, ['u1']),
	msg('u1', 'user', 'root', ['a1', 'a2']),
	msg('a1', 'assistant', 'u1', ['t1'], { toolCalls: '[]' }),
	msg('t1', 'tool', 'a1', ['a1b']),
	msg('a1b', 'assistant', 't1', ['u2']),
	msg('u2', 'user', 'a1b', []),
	msg('a2', 'assistant', 'u1', [])
];

describe('buildBranchTree', () => {
	it('drops the root, tool results and tool-calling steps, and joins across them', () => {
		const tree = buildBranchTree(messages, new Set(['root', 'u1', 'a1', 't1', 'a1b', 'u2']));
		expect(tree.map((n) => n.message.id)).toEqual(['u1']);
		const [u1] = tree;
		expect(u1.children.map((n) => n.message.id)).toEqual(['a1b', 'a2']);
		expect(u1.children[0].children.map((n) => n.message.id)).toEqual(['u2']);
	});

	it('marks the shown path', () => {
		const tree = buildBranchTree(messages, new Set(['u1', 'a2']));
		expect(tree[0].onPath).toBe(true);
		expect(tree[0].children.map((n) => n.onPath)).toEqual([false, true]);
	});

	it('counts forks', () => {
		expect(countForks(buildBranchTree(messages, new Set()))).toBe(1);
	});

	it('survives a cycle in bad data', () => {
		const loop = [msg('x', 'user', null, ['y']), msg('y', 'assistant', 'x', ['x'])];
		expect(() => buildBranchTree(loop, new Set())).not.toThrow();
	});
});

describe('branchLabel', () => {
	it('takes the first line without markdown or thinking', () => {
		expect(
			branchLabel(
				msg('a', 'assistant', null, [], { content: '<think>hmm</think>\n\n## **Plan**\nmore' })
			)
		).toBe('Plan');
	});
	it('names attachments when there is no text', () => {
		expect(branchLabel(msg('u', 'user', null, [], { content: '', extra: [{}, {}] as never }))).toBe(
			'2 attachments'
		);
	});
});
