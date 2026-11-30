import { describe, expect, it } from 'vitest';
import { sourcePathForUrl } from '$lib/services/artifact.service';

// Nest before 2026-11-30 routed any GET path ending in a static-file extension
// (.html, .js, .css, ...) to llama-server, so an artifact's source view 404'd.
// Encoded dots keep the URL off that test on an old Nest; the artifact route
// decodes the name either way.
const STATIC_EXT = /\.(js|mjs|css|map|svg|png|webp|ico|webmanifest|woff2?|txt|html)$/;

describe('sourcePathForUrl', () => {
	it('leaves no literal dot, so no path ends in a static extension', () => {
		for (const p of ['index.html', 'js/app.js', 'styles.css', 'assets/logo.svg', 'a b/c.min.js']) {
			const url = sourcePathForUrl(p);
			expect(url).not.toContain('.');
			expect(STATIC_EXT.test(`/artifacts/x/source/${url}`)).toBe(false);
		}
	});

	it('decodes back to the same path, segment by segment, as the artifact route does', () => {
		for (const p of ['index.html', 'js/app.js', 'a b/c.min.js', 'ünï/çödé.txt', 'q?#&.html']) {
			const url = sourcePathForUrl(p);
			expect(decodeURIComponent(url)).toBe(p);
			expect(url.split('/').length).toBe(p.split('/').length);
		}
	});
});
