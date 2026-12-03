import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureLocalNetwork, type LocalNetworkState, type TwigNetworkApi } from '$lib/utils/twig';

/**
 * Twig for Android: Android 17's local network permission, checked before
 * every connect attempt. The connect loop retries every 10 seconds, so the
 * rule that matters is that Android's dialog is only ever shown by the app
 * itself when it has never been answered; after that, only the person's tap
 * (the loading screen's Allow button) asks again.
 */

function install(network: Partial<TwigNetworkApi> | null) {
	vi.stubGlobal('window', network ? { redstartTwigAPI: { platform: 'android', network } } : {});
}

function permission(state: LocalNetworkState, after: LocalNetworkState = state) {
	return {
		permission: vi.fn().mockResolvedValue({ state }),
		requestPermission: vi.fn().mockResolvedValue({ state: after })
	};
}

afterEach(() => vi.unstubAllGlobals());

describe('ensureLocalNetwork', () => {
	it('never asked: shows the dialog once and reports the answer', async () => {
		const p = permission('prompt', 'granted');
		install(p);
		expect(await ensureLocalNetwork()).toBe('granted');
		expect(p.requestPermission).toHaveBeenCalledTimes(1);
	});

	it('already answered: reports the state without asking again', async () => {
		for (const state of ['granted', 'prompt-with-rationale', 'denied'] as const) {
			const p = permission(state, 'granted');
			install(p);
			expect(await ensureLocalNetwork()).toBe(state);
			expect(p.requestPermission).not.toHaveBeenCalled();
		}
	});

	it('a denial at the dialog is reported, so the loading screen can explain', async () => {
		install(permission('prompt', 'prompt-with-rationale'));
		expect(await ensureLocalNetwork()).toBe('prompt-with-rationale');
	});

	it('granted wherever the permission does not exist', async () => {
		install(null); // a browser
		expect(await ensureLocalNetwork()).toBe('granted');
		// desktop Twig: discovery without the permission methods
		install({ getLocalNetworkInfo: vi.fn(), scanForServers: vi.fn() });
		expect(await ensureLocalNetwork()).toBe('granted');
	});

	it('a shell that cannot say does not block connecting', async () => {
		install({ permission: vi.fn().mockRejectedValue(new Error('plugin failed')) });
		expect(await ensureLocalNetwork()).toBe('granted');
	});
});
