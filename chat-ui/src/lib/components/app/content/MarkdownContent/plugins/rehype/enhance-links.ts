/**
 * Rehype plugin to enhance links with security attributes.
 *
 * Adds target="_blank" and rel="noopener noreferrer" to all anchor elements,
 * ensuring external links open in new tabs safely.
 *
 * It also drops any href whose scheme is not a web or mail link. Markdown is
 * written by the model, and the model reads web pages, so a page can ask it to
 * write [click here](javascript:...). The markdown pipeline keeps that href as
 * written, and the chat UI has no Content-Security-Policy to stop it. The link
 * text stays; it just stops being a link.
 */

import type { Plugin } from 'unified';
import type { Root, Element } from 'hast';
import { visit } from 'unist-util-visit';

/** Schemes a link in a message may use. Relative links and #fragments have none. */
const SAFE_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/**
 * Whether an href may stay on a link. A browser ignores ASCII whitespace and
 * control characters inside a scheme ("java\tscript:" runs), so the scheme is
 * read with those removed, and case-insensitively.
 */
export function isSafeLinkHref(href: unknown): boolean {
	if (typeof href !== 'string') return false;
	// eslint-disable-next-line no-control-regex
	const squeezed = href.replace(/[\u0000- \u007f]/g, '');
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(squeezed);
	if (!scheme) return true; // relative, #fragment, or ?query: same origin
	return SAFE_LINK_SCHEMES.has(scheme[1].toLowerCase() + ':');
}

/**
 * Rehype plugin that adds security attributes to all links and removes hrefs
 * with any scheme other than http, https and mailto.
 * This plugin ensures external links open in new tabs safely by adding:
 * - target="_blank"
 * - rel="noopener noreferrer"
 */
export const rehypeEnhanceLinks: Plugin<[], Root> = () => {
	return (tree: Root) => {
		visit(tree, 'element', (node: Element) => {
			if (node.tagName !== 'a') return;

			const props = node.properties ?? {};

			// Only modify if href exists
			if (props.href === undefined || props.href === null) return;

			if (!isSafeLinkHref(props.href)) {
				delete props.href;
				node.properties = props;
				return;
			}
			if (!props.href) return;

			props.target = '_blank';
			// hast types rel as a token list; hast-util-to-html joins it with
			// spaces, so the output is still rel="noopener noreferrer".
			props.rel = ['noopener', 'noreferrer'];
			node.properties = props;
		});
	};
};
