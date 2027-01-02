import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/stores/models.svelte', () => ({
	modelsStore: { modelSupportsVision: () => true }
}));
vi.mock('$lib/stores/settings.svelte', () => ({
	settingsStore: { getConfig: () => 1024 },
	config: () => ({})
}));

const { ChatService } = await import('$lib/services/chat.service');
const { preEncode } = await import('$lib/services/chat/chat-slots');
const { NEXT_MESSAGE_STAND_IN } = await import('$lib/agent-core');
const { isLoopNote } = await import('../../../shared/agent-core/loop-note.mjs');

/**
 * The pre-fill is only worth its request if the next turn's prompt starts the
 * same way: llama-server reuses its cache up to the first token that differs.
 * So everything the prompt is made from must match a real turn.
 */

const row = (id: string, fields: Record<string, unknown>) =>
	({ id, convId: 'c1', timestamp: 0, parent: null, children: [], type: 'text', ...fields }) as never;

const history = [
	row('u1', { role: 'user', content: 'what is in a.txt?' }),
	row('a1', {
		role: 'assistant',
		content: '',
		reasoningContent: 'look',
		toolCalls: JSON.stringify([
			{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }
		])
	}),
	row('r1', { role: 'tool', content: 'hello', toolCallId: 't1' }),
	row('a2', { role: 'assistant', content: 'It says hello.', reasoningContent: 'done' })
];

const options = {
	model: 'm',
	tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }],
	enableThinking: true,
	promptMode: 'research',
	projectId: 'p1',
	max_tokens: 4096,
	custom: '{"max_tokens":50,"stream":true,"chat_template_kwargs":{"x":1}}'
} as unknown as SettingsChatServiceOptions;

describe('preEncode', () => {
	const bodies: Record<string, unknown>[] = [];

	beforeEach(() => {
		bodies.length = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: string, init: RequestInit) => {
				bodies.push(JSON.parse(String(init.body)));
				return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
					headers: { 'Content-Type': 'application/json' }
				});
			})
		);
	});
	afterEach(() => vi.unstubAllGlobals());

	it.each([false, true])(
		'sends what a real turn sends (reasoning excluded: %s)',
		async (excludeReasoningFromContext) => {
			const opts = { ...options, excludeReasoningFromContext };
			const next = row('u2', { role: 'user', content: NEXT_MESSAGE_STAND_IN });
			await ChatService.sendMessage([...history, next], { ...opts, stream: false });
			await preEncode(history, opts);

			const LIMITS = ['max_tokens', 'n_predict', 'stream'];
			const prompt = (body: Record<string, unknown>) =>
				Object.fromEntries(Object.entries(body).filter(([k]) => !LIMITS.includes(k)));
			expect(prompt(bodies[1])).toEqual(prompt(bodies[0]));
			expect(bodies[1].tools).toHaveLength(1);
			expect(bodies[1].messages).toHaveLength(5);
		}
	);

	it('ends on a stand-in Nest does not take for the person, and only after an answer', async () => {
		expect(isLoopNote(NEXT_MESSAGE_STAND_IN)).toBe(true);
		await preEncode(history.slice(0, 3), options);
		expect(bodies[0].messages).toHaveLength(3);
	});

	it('generates nothing, whatever the token settings say', async () => {
		await preEncode(history, options);
		expect(bodies[0].n_predict).toBe(0);
		expect(bodies[0].stream).toBe(false);
		expect(bodies[0]).not.toHaveProperty('max_tokens');
	});
});
