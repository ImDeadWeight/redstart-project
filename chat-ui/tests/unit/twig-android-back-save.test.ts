import { afterEach, describe, expect, it, vi } from 'vitest';
import { backStep, type BackContext } from '$lib/utils/twig';
import { saveFile, toBase64 } from '$lib/utils/save-file';
import { toast } from 'svelte-sonner';

vi.mock('svelte-sonner', () => ({ toast: { success: vi.fn() } }));

/**
 * Twig for Android (twig-android 4): the phone's Back gesture and downloads.
 * Back undoes the innermost thing first and leaves the app only when nothing
 * is left; a download goes to the shell's `files:save` because Android's
 * WebView drops `<a download>` clicks.
 */

function ctx(over: Partial<BackContext> = {}): BackContext & { calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		query: () => null,
		escape: () => calls.push('escape'),
		sidebarOpen: false,
		closeSidebar: () => calls.push('sidebar'),
		canGoBack: false,
		goBack: () => calls.push('back'),
		...over
	};
}

describe('backStep', () => {
	it('an open overlay closes first, even with the sidebar open and history behind', () => {
		const c = ctx({ query: () => ({}) as Element, sidebarOpen: true, canGoBack: true });
		expect(backStep(c)).toBe(true);
		expect(c.calls).toEqual(['escape']);
	});

	it('then the sidebar', () => {
		const c = ctx({ sidebarOpen: true, canGoBack: true });
		expect(backStep(c)).toBe(true);
		expect(c.calls).toEqual(['sidebar']);
	});

	it('then a screen back', () => {
		const c = ctx({ canGoBack: true });
		expect(backStep(c)).toBe(true);
		expect(c.calls).toEqual(['back']);
	});

	it('nothing to undo: false, so the shell leaves the app', () => {
		const c = ctx();
		expect(backStep(c)).toBe(false);
		expect(c.calls).toEqual([]);
	});

	it('looks for overlays by their open state, not their presence', () => {
		const seen: string[] = [];
		backStep(ctx({ query: (s) => (seen.push(s), null) }));
		expect(seen[0]).toContain('[data-state="open"]');
		expect(seen[0]).toContain('[role="dialog"]');
	});
});

describe('saveFile', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('base64 survives every byte value, and files larger than one chunk', async () => {
		const bytes = new Uint8Array(0x8000 * 2 + 17).map((_, i) => i % 256);
		const b64 = await toBase64(new Blob([bytes]));
		expect(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))).toEqual(bytes);
	});

	it('on Android the bytes go to the shell, with the name and type', async () => {
		const save = vi.fn().mockResolvedValue({ name: 'x.json' });
		vi.stubGlobal('window', { redstartTwigAPI: { platform: 'android', files: { save } } });
		await saveFile(new Blob(['{}'], { type: 'application/json' }), 'x.json');
		expect(save).toHaveBeenCalledWith({ name: 'x.json', mime: 'application/json', data: btoa('{}') });
	});

	it('on Android it says where the file went, by the name Android gave it', async () => {
		const save = vi.fn().mockResolvedValue({ name: 'x (1).json' });
		vi.stubGlobal('window', { redstartTwigAPI: { platform: 'android', files: { save } } });
		await saveFile(new Blob(['{}']), 'x.json');
		expect(toast.success).toHaveBeenLastCalledWith('Saved to Downloads: x (1).json');
	});

	it('an untyped blob is sent as octet-stream', async () => {
		const save = vi.fn().mockResolvedValue({ name: 'b' });
		vi.stubGlobal('window', { redstartTwigAPI: { platform: 'android', files: { save } } });
		await saveFile(new Blob(['a']), 'b');
		expect(save.mock.calls[0][0].mime).toBe('application/octet-stream');
	});

	it('a failed save rejects, so the caller can say so', async () => {
		const save = vi.fn().mockRejectedValue(new Error('Could not save b'));
		vi.stubGlobal('window', { redstartTwigAPI: { platform: 'android', files: { save } } });
		await expect(saveFile(new Blob(['a']), 'b')).rejects.toThrow('Could not save b');
	});
});
