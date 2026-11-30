import { describe, it, expect } from 'vitest';
import { RouterService } from '$lib/services/router.service';
import { ROUTES } from '$lib/constants/routes';

// The first message of a new chat replaces the new-chat history entry rather
// than pushing past it, because that page clears the chat when Back lands on it.
describe('RouterService.isNewChatHash', () => {
	it('recognises the new-chat page in every shape the app reaches it', () => {
		for (const h of ['', '#', '#/', '#/?q=hi']) expect(RouterService.isNewChatHash(h)).toBe(true);
		expect(RouterService.isNewChatHash(ROUTES.START)).toBe(true);
	});

	it('does not mistake any other page for it', () => {
		for (const h of [RouterService.chat('abc'), '#/settings', '#/projects/x', '#/tasks']) {
			expect(RouterService.isNewChatHash(h)).toBe(false);
		}
	});
});
