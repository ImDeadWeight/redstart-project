import { describe, expect, it } from 'vitest';
import { checkNewFilePath, editorLanguageFor, isEditableFile } from '$lib/utils/artifact-editing';
import { ArtifactSaveError, saveErrorFrom } from '$lib/services/artifact.service';

describe('isEditableFile', () => {
	it('edits text files and leaves binaries alone', () => {
		for (const p of [
			'index.html',
			'a.htm',
			'css/site.css',
			'js/app.js',
			'm.mjs',
			'data.json',
			'logo.svg',
			'notes.md',
			'readme.txt',
			'UPPER.HTML'
		]) {
			expect(isEditableFile(p), p).toBe(true);
		}
		for (const p of [
			'img/logo.png',
			'photo.jpg',
			'a.jpeg',
			'b.webp',
			'c.gif',
			'favicon.ico',
			'font.woff2',
			'noext'
		]) {
			expect(isEditableFile(p), p).toBe(false);
		}
	});
});

describe('editorLanguageFor', () => {
	it('maps each extension to an editor language', () => {
		expect(editorLanguageFor('index.html')).toBe('html');
		expect(editorLanguageFor('x.htm')).toBe('html');
		expect(editorLanguageFor('site.css')).toBe('css');
		expect(editorLanguageFor('app.js')).toBe('javascript');
		expect(editorLanguageFor('mod.mjs')).toBe('javascript');
		expect(editorLanguageFor('data.json')).toBe('json');
		expect(editorLanguageFor('notes.md')).toBe('markdown');
		expect(editorLanguageFor('logo.svg')).toBe('xml');
		expect(editorLanguageFor('readme.txt')).toBe('plain');
	});
});

describe('checkNewFilePath', () => {
	const existing = ['index.html', 'css/site.css'];

	it('accepts the names Nest accepts', () => {
		for (const p of [
			'about.html',
			'css/print.css',
			'js/app.js',
			'data/v1.2.json',
			'a-b_c.md',
			'  spaced.txt  '
		]) {
			const r = checkNewFilePath(p, existing);
			expect(r.ok, p).toBe(true);
			if (r.ok) expect(r.path).toBe(p.trim());
		}
	});

	it('refuses what Nest refuses, with a reason', () => {
		for (const p of [
			'',
			'../x.html',
			'/abs.html',
			'a\\b.html',
			'.hidden.html',
			'a/.git/x.html',
			'a b.html',
			'é.html',
			'a//b.html',
			'a/b/c/d/e/f/g/h/i.html',
			'x.exe',
			'x'
		]) {
			const r = checkNewFilePath(p, existing);
			expect(r.ok, JSON.stringify(p)).toBe(false);
			if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
		}
	});

	it('refuses binary types and names already taken', () => {
		const png = checkNewFilePath('logo.png', existing);
		expect(png.ok).toBe(false);
		if (!png.ok) expect(png.error).toMatch(/Only text files/);
		const dup = checkNewFilePath('css/site.css', existing);
		expect(dup.ok).toBe(false);
		if (!dup.ok) expect(dup.error).toMatch(/already/);
	});
});

describe('saveErrorFrom', () => {
	it('reads stale with the head, and busy', () => {
		const s = saveErrorFrom(409, {
			error: { message: 'changed', type: 'conflict', code: 'stale', head: 7 }
		});
		expect(s).toBeInstanceOf(ArtifactSaveError);
		expect([s.code, s.head, s.message]).toEqual(['stale', 7, 'changed']);
		const b = saveErrorFrom(409, { error: { message: 'in a chat', code: 'busy' } });
		expect([b.code, b.head]).toEqual(['busy', null]);
	});

	it('maps other statuses, and survives a body that is not JSON', () => {
		expect(saveErrorFrom(403, { error: { message: 'view only' } }).code).toBe('forbidden');
		expect(saveErrorFrom(413, null).code).toBe('too_large');
		const odd = saveErrorFrom(500, null);
		expect(odd.code).toBe('invalid');
		expect(odd.message).toMatch(/500/);
		// A 409 without a known code is not treated as stale.
		expect(saveErrorFrom(409, { error: { message: 'x', code: 'other' } }).code).toBe('invalid');
	});
});
