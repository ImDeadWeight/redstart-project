/**
 * Helpers for the artifact code editor: which files it edits, in which
 * language, and whether a new file's name will be accepted.
 *
 * The path rules mirror Nest's `validatePath` (artifacts-storage.mjs) so the
 * editor can say what is wrong before it asks; Nest still checks every save.
 */

/** Every extension an artifact may hold (Nest's EXTENSIONS). */
export const ARTIFACT_EXTENSIONS = [
	'html',
	'htm',
	'css',
	'js',
	'mjs',
	'json',
	'svg',
	'png',
	'jpg',
	'jpeg',
	'webp',
	'gif',
	'ico',
	'woff2',
	'txt',
	'md'
] as const;

/** The ones that are text, and so can be edited here. */
const TEXT_EXTENSIONS = new Set(['html', 'htm', 'css', 'js', 'mjs', 'json', 'svg', 'txt', 'md']);

const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const MAX_PATH_CHARS = 200;
const MAX_DEPTH = 8;

export type EditorLanguage = 'html' | 'css' | 'javascript' | 'json' | 'markdown' | 'xml' | 'plain';

export function extensionOf(path: string): string {
	return /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? '';
}

/** True for a text file the code editor can open for editing. */
export function isEditableFile(path: string): boolean {
	return TEXT_EXTENSIONS.has(extensionOf(path));
}

/** The editor's language for a file, from its extension. */
export function editorLanguageFor(path: string): EditorLanguage {
	switch (extensionOf(path)) {
		case 'html':
		case 'htm':
			return 'html';
		case 'css':
			return 'css';
		case 'js':
		case 'mjs':
			return 'javascript';
		case 'json':
			return 'json';
		case 'md':
			return 'markdown';
		case 'svg':
			return 'xml';
		default:
			return 'plain';
	}
}

/**
 * Check a new file's path as Nest will. Returns the cleaned path, or an
 * error to show beside the field.
 */
export function checkNewFilePath(
	raw: string,
	existing: readonly string[]
): { ok: true; path: string } | { ok: false; error: string } {
	const p = raw.trim();
	if (!p) return { ok: false, error: 'Give the file a name, like about.html or css/site.css.' };
	if (p.length > MAX_PATH_CHARS)
		return { ok: false, error: `A path is at most ${MAX_PATH_CHARS} characters.` };
	if (p.startsWith('/') || p.includes('\\'))
		return { ok: false, error: 'Use a relative path with "/", like css/site.css.' };
	const segments = p.split('/');
	if (segments.length > MAX_DEPTH)
		return { ok: false, error: `Paths are at most ${MAX_DEPTH} folders deep.` };
	if (!segments.every((s) => SEGMENT.test(s))) {
		return {
			ok: false,
			error: 'Use only letters, digits, ".", "_", "-" and "/", and no part may start with ".".'
		};
	}
	const ext = extensionOf(p);
	if (!TEXT_EXTENSIONS.has(ext)) {
		return {
			ok: false,
			error: (ARTIFACT_EXTENSIONS as readonly string[]).includes(ext)
				? 'Only text files can be made here: .html, .css, .js, .mjs, .json, .svg, .md or .txt.'
				: 'End the name in .html, .css, .js, .mjs, .json, .svg, .md or .txt.'
		};
	}
	if (existing.includes(p)) return { ok: false, error: 'There is already a file with that name.' };
	return { ok: true, path: p };
}
