import { afterEach, describe, expect, it, vi } from 'vitest';

// Client-tool placement Phase 5: inside Twig the chat-ui names itself
// (`redstart_client: 'twig'`) so Nest's placement rule knows the app by
// declaration. Outside Twig (a browser tab is Nest's own page) it sends nothing.

vi.mock('$lib/utils/api-fetch', () => ({ resolveApiPath: (p: string) => p }));
vi.mock('$lib/services/database.service', () => ({ conversationHeaders: () => ({}) }));

import { redstartClientId } from '$lib/utils/twig';
import { TaskService } from '$lib/services/task.service';

function captureFetch(): { bodies: Record<string, unknown>[] } {
	const bodies: Record<string, unknown>[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url: string, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body)));
			return { ok: true, json: async () => ({ id: 't1' }) } as unknown as Response;
		})
	);
	return { bodies };
}

// The unit project runs in Node: Twig is a `window` with its bridge on it.
function enterTwig() {
	vi.stubGlobal('window', { redstartTwigAPI: {} });
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('redstart_client', () => {
	it('is twig inside Twig and null in a browser tab', () => {
		expect(redstartClientId()).toBeNull();
		enterTwig();
		expect(redstartClientId()).toBe('twig');
	});

	it('POST /tasks carries it inside Twig', async () => {
		const { bodies } = captureFetch();
		enterTwig();
		await TaskService.start('c1', 'hi', {});
		expect(bodies[0].redstart_client).toBe('twig');
	});

	it('POST /tasks leaves it out in a browser tab', async () => {
		const { bodies } = captureFetch();
		await TaskService.start('c1', 'hi', {});
		expect('redstart_client' in bodies[0]).toBe(false);
	});
});
