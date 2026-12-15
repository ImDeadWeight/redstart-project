import { describe, it, expect } from 'vitest';
import { remark } from 'remark';
import remarkGfm from 'remark-gfm';
import remarkRehype from 'remark-rehype';
import rehypeStringify from 'rehype-stringify';
import {
	isSafeLinkHref,
	rehypeEnhanceLinks
} from '$lib/components/app/content/MarkdownContent/plugins/rehype/enhance-links';

// The model writes the markdown, and it reads web pages: a page can ask it to
// write [click](javascript:...). The pipeline keeps such an href as written and
// the chat UI has no CSP, so this plugin is what stops it.

async function render(md: string): Promise<string> {
	const out = await remark()
		.use(remarkGfm)
		.use(remarkRehype)
		.use(rehypeEnhanceLinks)
		.use(rehypeStringify, { allowDangerousHtml: true })
		.process(md);
	return String(out);
}

describe('isSafeLinkHref', () => {
	it('keeps web, mail and same-origin links', () => {
		for (const href of [
			'https://example.com/a?b=c#d',
			'http://example.com',
			'HTTPS://EXAMPLE.COM',
			'mailto:someone@example.com',
			'/files/report.pdf',
			'./notes.md',
			'../up',
			'#section-2',
			'?q=1',
			'notes/page.md',
			'path/with:colon'
		]) {
			expect(isSafeLinkHref(href), href).toBe(true);
		}
	});

	it('🔒 refuses script, data and other schemes, however they are written', () => {
		for (const href of [
			'javascript:alert(1)',
			'JavaScript:alert(1)',
			' javascript:alert(1)',
			'java\tscript:alert(1)',
			'java\nscript:alert(1)',
			'\u0000javascript:alert(1)',
			'vbscript:msgbox(1)',
			'data:text/html,<script>alert(1)</script>',
			'file:///etc/passwd',
			'blob:https://example.com/uuid',
			'ftp://example.com/x'
		]) {
			expect(isSafeLinkHref(href), JSON.stringify(href)).toBe(false);
		}
		expect(isSafeLinkHref(undefined)).toBe(false);
		expect(isSafeLinkHref(42)).toBe(false);
	});
});

describe('rehypeEnhanceLinks through the markdown pipeline', () => {
	it('🔒 a javascript: link renders as its text, with no href', async () => {
		const html = await render('[click me](javascript:alert(document.cookie))');
		expect(html).not.toMatch(/javascript:/i);
		expect(html).not.toMatch(/href=/);
		expect(html).toContain('click me');
	});

	it('🔒 an autolink and a data: link lose their href too', async () => {
		const html = await render(
			'<javascript:alert(1)> and [d](data:text/html,%3Cscript%3Ealert(1)%3C/script%3E)'
		);
		expect(html).not.toMatch(/href="(javascript|data):/i);
	});

	it('a web link keeps its href and opens in a new tab, noopener', async () => {
		const html = await render('[docs](https://example.com/docs)');
		expect(html).toContain('href="https://example.com/docs"');
		expect(html).toContain('target="_blank"');
		expect(html).toContain('rel="noopener noreferrer"');
	});

	it('a bare URL (GFM autolink literal) and a mailto: link are kept', async () => {
		const html = await render('see https://example.com or [mail](mailto:a@example.com)');
		expect(html).toContain('href="https://example.com"');
		expect(html).toContain('href="mailto:a@example.com"');
	});
});
