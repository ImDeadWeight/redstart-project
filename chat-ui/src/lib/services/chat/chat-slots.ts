/**
 * chat-slots - server slot control and pre-encoding
 *
 * Owns slot-idle checks, reasoning-stop requests, and prompt pre-encoding.
 * Does not know about the streaming pipeline or message conversion.
 */

import { getJsonHeaders } from '$lib/utils/api-headers';
import { resolveApiPath } from '$lib/utils/api-fetch';
import { isAbortError } from '$lib/utils/abort';
import { MessageRole } from '$lib/enums';
import {
	API_CHAT,
	API_SLOTS,
	CONTROL_ACTION
} from '$lib/constants';
import { ChatService } from '$lib/services/chat.service';

export async function areAllSlotsIdle(model?: string | null, signal?: AbortSignal): Promise<boolean> {
	try {
		const basePath = resolveApiPath(API_SLOTS.LIST);
		const url = model ? `${basePath}?model=${encodeURIComponent(model)}` : basePath;
		const res = await fetch(url, { signal });
		if (!res.ok) return true;

		const slots: { is_processing: boolean }[] = await res.json();
		return slots.every((s) => !s.is_processing);
	} catch {
		return true;
	}
}

export async function stopReasoning(completionId: string, model?: string | null): Promise<boolean> {
	if (!completionId) {
		console.error(
			'stopReasoning: no completion id for the active message, cannot target the running completion'
		);
		return false;
	}

	const body: Record<string, unknown> = {
		id: completionId,
		action: CONTROL_ACTION.END_REASONING
	};
	if (model) body.model = model;

	try {
		const res = await fetch(resolveApiPath(API_CHAT.CONTROL), {
			method: 'POST',
			headers: getJsonHeaders(),
			body: JSON.stringify(body)
		});

		const data = await res.json().catch(() => null);
		if (!res.ok || data?.success !== true) {
			console.error('stopReasoning: control request failed', {
				status: res.status,
				completionId,
				response: data
			});
			return false;
		}
		return true;
	} catch (error) {
		console.error('stopReasoning: control request threw', { completionId, error });
		return false;
	}
}

/**
 * Stands in for the next message, which is not written yet. Many templates
 * (Qwen's among them) write an answer differently once a user message follows
 * it, so a prompt that ends at the answer is not how the next turn starts.
 * Opens as the agent loop's own notes do (agent-core loop-note.mjs), so Nest
 * does not take it for something the person said and recall memories for it.
 */
export const NEXT_MESSAGE_STAND_IN = '[Automatic note, not from the user]';

/**
 * Reads a conversation into the server's KV cache without generating anything,
 * so the next turn starts from it. `options` must be the ones the turn itself
 * was sent with, tools included: the cache is only reused up to the first
 * token that differs, and tools come first in the prompt.
 */
export async function preEncode(
	messages: ApiChatMessageData[] | (DatabaseMessage & { extra?: DatabaseMessageExtra[] })[],
	options: SettingsChatServiceOptions,
	signal?: AbortSignal
): Promise<void> {
	try {
		const body = (await ChatService.buildRequestBody(messages, {
			...options,
			stream: false
		})) as unknown as Record<string, unknown>;
		// After the body, so neither a "Max tokens" setting nor custom JSON can
		// turn this into a reply.
		delete body.max_tokens;
		delete body.max_completion_tokens;
		body.stream = false;
		body.n_predict = 0;
		const sent = body.messages as { role: string; content: unknown }[];
		if (sent[sent.length - 1]?.role === MessageRole.ASSISTANT)
			sent.push({ role: MessageRole.USER, content: NEXT_MESSAGE_STAND_IN });

		await fetch(resolveApiPath(API_CHAT.COMPLETIONS), {
			method: 'POST',
			headers: getJsonHeaders(),
			body: JSON.stringify(body),
			signal
		});
	} catch (error) {
		if (!isAbortError(error)) {
			console.warn('[ChatService] Pre-encode request failed:', error);
		}
	}
}
