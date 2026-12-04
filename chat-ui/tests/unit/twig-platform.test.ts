import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	composerMayFocus,
	inTwig,
	twigArtifactsApi,
	twigFsApi,
	twigMcpApi,
	twigNetworkApi,
	twigPlatform,
	twigShellApi,
	twigUpdatesApi,
	twigWindowApi
} from '$lib/utils/twig';

/**
 * One Twig code path (twig-android 3): the chat-ui tells Twig from a browser by
 * the bridge alone, and each feature shows only when its bridge namespace is
 * there. Android's bridge has `platform` and `network` and nothing desktop-only,
 * so every desktop helper must come back null and the UI hides those features.
 */

function install(api: Record<string, unknown> | null) {
	vi.stubGlobal('window', api ? { redstartTwigAPI: api } : {});
}

const desktopOnly = [twigFsApi, twigMcpApi, twigShellApi, twigWindowApi, twigArtifactsApi, twigUpdatesApi];

afterEach(() => vi.unstubAllGlobals());

describe('twigPlatform and inTwig', () => {
	it('a browser is not Twig', () => {
		install(null);
		expect(inTwig()).toBe(false);
		expect(twigPlatform()).toBeNull();
	});

	it('Android says so at the top of the bridge', () => {
		install({ platform: 'android', network: {} });
		expect(inTwig()).toBe(true);
		expect(twigPlatform()).toBe('android');
	});

	it('desktop says so in shell.platform', () => {
		install({ shell: { platform: 'macos' } });
		expect(twigPlatform()).toBe('macos');
		install({ shell: { platform: 'windows' } });
		expect(twigPlatform()).toBe('windows');
	});

	it('an older desktop Twig without shell.platform reads as Windows', () => {
		install({ network: {} });
		expect(inTwig()).toBe(true);
		expect(twigPlatform()).toBe('windows');
	});
});

describe('bridge helpers', () => {
	it('all null in a browser', () => {
		install(null);
		expect(twigNetworkApi()).toBeNull();
		for (const helper of desktopOnly) expect(helper()).toBeNull();
	});

	it('on Android only discovery is there', () => {
		const network = { getLocalNetworkInfo: vi.fn(), scanForServers: vi.fn() };
		install({ platform: 'android', network });
		expect(twigNetworkApi()).toBe(network);
		for (const helper of desktopOnly) expect(helper()).toBeNull();
	});
});

describe('composerMayFocus', () => {
	it('a browser and desktop Twig focus the composer as before', () => {
		install(null);
		expect(composerMayFocus()).toBe(true);
		install({ shell: { platform: 'windows' }, network: {} });
		expect(composerMayFocus()).toBe(true);
	});

	it('Android focuses it only for a New chat, so the keyboard stays down otherwise', () => {
		install({ platform: 'android', network: {} });
		expect(composerMayFocus()).toBe(false);
		expect(composerMayFocus(false)).toBe(false);
		expect(composerMayFocus(true)).toBe(true);
	});
});
