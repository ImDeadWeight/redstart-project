/**
 * Rehype plugin: turns knowledge-search citations in a reply, [1] or [1, 3],
 * into chips (utils/citations.ts). Only numbers the reply's own searches
 * returned become chips; any other [n] stays text, so a footnote or an array
 * index in prose is left alone. Never inside code or a link.
 *
 * A chip is a <button data-cite="n">; MarkdownContent handles the click.
 * Its title is the passage's file name and the start of its text, so a hover
 * shows where the claim came from before anything opens.
 */

import type { Plugin } from 'unified';
import type { Root, Element, ElementContent, Text, Parents } from 'hast';
import { visit, SKIP as SKIP_CHILDREN } from 'unist-util-visit';

export interface CitationChipInfo {
	/** The tooltip: file name and the passage's first words. */
	title: string;
}

const CITE = /\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\]/g;
// Not global: a global regex's test() moves lastIndex, and matchAll starts
// from a copy of it, which skipped the first citation in a text.
const HAS_CITE = new RegExp(CITE.source);
const SKIP = new Set(['code', 'pre', 'a', 'button', 'kbd', 'script', 'style']);

function chip(n: number, info: CitationChipInfo): Element {
	return {
		type: 'element',
		tagName: 'button',
		properties: {
			type: 'button',
			className: ['citation-chip'],
			dataCite: String(n),
			title: info.title,
			ariaLabel: `Source ${n}: ${info.title}`
		},
		children: [{ type: 'text', value: String(n) }]
	};
}

export const rehypeCitations: Plugin<[{ citations?: Map<number, CitationChipInfo> }?], Root> = (
	opts
) => {
	const citations = opts?.citations;
	return (tree: Root) => {
		if (!citations?.size) return;
		const edits: Array<{ parent: Parents; node: Text; parts: ElementContent[] }> = [];
		visit(tree, (node, _index, parent) => {
			if (node.type === 'element' && SKIP.has((node as Element).tagName)) return SKIP_CHILDREN;
			if (node.type !== 'text' || !parent) return;
			const value = (node as Text).value;
			if (!HAS_CITE.test(value)) return;
			const parts: ElementContent[] = [];
			let last = 0;
			let changed = false;
			for (const m of value.matchAll(CITE)) {
				const nums = m[1].split(',').map((s) => Number(s.trim()));
				if (!nums.every((n) => citations.has(n))) continue;
				if ((m.index ?? 0) > last) parts.push({ type: 'text', value: value.slice(last, m.index) });
				for (const n of nums) parts.push(chip(n, citations.get(n)!));
				last = (m.index ?? 0) + m[0].length;
				changed = true;
			}
			if (!changed) return;
			if (last < value.length) parts.push({ type: 'text', value: value.slice(last) });
			edits.push({ parent: parent as Parents, node: node as Text, parts });
		});
		for (const { parent, node, parts } of edits) {
			const i = parent.children.indexOf(node as never);
			if (i >= 0) parent.children.splice(i, 1, ...(parts as never[]));
		}
	};
};
