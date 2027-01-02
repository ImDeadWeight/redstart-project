/**
 * agent-core/image-tokens — how much of the context a picture takes.
 *
 * /tokenize sees text only, so compaction counted a picture as nothing: a
 * chat with a few photos passed the trigger unseen and the request was
 * refused for size (2027-01-01).
 *
 * An estimate, by the rule of the Qwen vision models (one token per 32x32
 * pixels, and llama.cpp's ceiling of 4096 per picture). Models with a fixed
 * count per picture (Gemma, 256) take less, so their chats compact a little
 * early rather than overflow. Plain ESM, no Buffer: chat-ui runs it too.
 */

const PIXELS_PER_TOKEN_SIDE = 32;
const MAX_IMAGE_TOKENS = 4096;
/** A picture whose size cannot be read: about one megapixel. */
export const UNKNOWN_IMAGE_TOKENS = 1024;
/** Base64 read to find a JPEG's size, which follows its EXIF block. */
const HEADER_CHARS = 128 * 1024;

/**
 * Width and height from a PNG or JPEG data URL, or null.
 *
 * @param {unknown} url
 * @returns {{ width: number, height: number } | null}
 */
export function dataUrlImageSize(url) {
	const comma = typeof url === 'string' && url.startsWith('data:') ? url.indexOf(',') : -1;
	if (comma < 0) return null;
	/** @type {string} */
	let bytes;
	try {
		bytes = atob(/** @type {string} */ (url).slice(comma + 1, comma + 1 + HEADER_CHARS));
	} catch {
		return null;
	}
	/** @param {number} i */
	const u16 = (i) => (bytes.charCodeAt(i) << 8) | bytes.charCodeAt(i + 1);
	if (bytes.startsWith('\x89PNG') && bytes.length >= 24) {
		return { width: u16(16) * 65536 + u16(18), height: u16(20) * 65536 + u16(22) };
	}
	if (!bytes.startsWith('\xff\xd8')) return null;
	let i = 2;
	while (i + 9 < bytes.length && bytes.charCodeAt(i) === 0xff) {
		const marker = bytes.charCodeAt(i + 1);
		// A frame header (SOF0-15), which C4, C8 and CC are not.
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			return { width: u16(i + 7), height: u16(i + 5) };
		}
		i += 2 + u16(i + 2);
	}
	return null;
}

/** @param {unknown} url a picture as the request carries it */
export function imageUrlTokens(url) {
	const size = dataUrlImageSize(url);
	if (!size || !size.width || !size.height) return UNKNOWN_IMAGE_TOKENS;
	const tokens = Math.ceil(size.width / PIXELS_PER_TOKEN_SIDE) * Math.ceil(size.height / PIXELS_PER_TOKEN_SIDE);
	return Math.min(MAX_IMAGE_TOKENS, tokens);
}

/**
 * Whether an attachment is sent as pictures (stored-messages.mjs).
 *
 * @param {any} extra
 */
export function isPicture(extra) {
	return (extra?.type === 'IMAGE' && !!extra.base64Url) || (extra?.type === 'PDF' && !!extra.processedAsImages && Array.isArray(extra.images));
}

/**
 * Tokens of the pictures attached to a stored message.
 *
 * @param {{ extra?: any[] }} message
 */
export function attachedImageTokens(message) {
	let total = 0;
	for (const extra of message.extra ?? []) {
		if (!isPicture(extra)) continue;
		for (const url of extra.type === 'IMAGE' ? [extra.base64Url] : extra.images) total += imageUrlTokens(url);
	}
	return total;
}
