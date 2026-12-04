import { toast } from 'svelte-sonner';
import { twigFilesApi } from './twig';

/**
 * Saves a file the page made or fetched: every download in the chat-ui comes
 * through here.
 *
 * In a browser (and desktop Twig) that is the usual `<a download>` click. In
 * Android's WebView that click does nothing at all, no file and no error
 * (twig-android spike, 2026-12-03), so Twig for Android takes the bytes
 * instead and writes them to the phone's Downloads (the shell's `files:save`).
 */
export async function saveFile(blob: Blob, name: string): Promise<void> {
	const files = twigFilesApi();
	if (files) {
		const saved = await files.save({ name, mime: blob.type || 'application/octet-stream', data: await toBase64(blob) });
		// A browser shows its own download notice; Android's WebView shows
		// nothing, so the file would land in Downloads without a word. Named as
		// Android saved it (" (1)" when the name was taken).
		toast.success(`Saved to Downloads: ${saved?.name || name}`);
		return;
	}
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = name;
	document.body.appendChild(a);
	a.click();
	a.remove();
	// Revoked a moment later: some engines start the download after click returns.
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The blob's bytes as base64, the shape the bridge carries (JSON only). */
export async function toBase64(blob: Blob): Promise<string> {
	const bytes = new Uint8Array(await blob.arrayBuffer());
	let binary = '';
	// In chunks: String.fromCharCode(...bytes) overflows the stack on a big file.
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}
