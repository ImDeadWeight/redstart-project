import { describe, expect, it } from 'vitest';

import { parseErrorResponse } from '$lib/services/chat/chat-errors';
import { TOOL_CALL_PARSE_MESSAGE } from '../../../shared/agent-core/chat-stream.mjs';

const response = (message: string, extra: object = {}, status = 500) =>
	new Response(JSON.stringify({ error: { code: status, message, type: 'server_error', ...extra } }), {
		status
	});

describe('parseErrorResponse', () => {
	it('does not put a cut-off tool call in the dialog: it says what happened and what to do', async () => {
		const report = 'my whole report '.repeat(900);
		const error = await parseErrorResponse(
			response(`Failed to parse tool call arguments as JSON: missing closing quote; last read: '"${report}'`)
		);
		expect(error.message).toBe(TOOL_CALL_PARSE_MESSAGE);
	});

	it('keeps an ordinary message, and the context numbers the dialog shows', async () => {
		const error = await parseErrorResponse(
			response('the request exceeds the available context size', { n_prompt_tokens: 9000, n_ctx: 8192 }, 400)
		);
		expect(error.message).toBe('the request exceeds the available context size');
		expect(error.contextInfo).toEqual({ n_prompt_tokens: 9000, n_ctx: 8192 });
	});
});
