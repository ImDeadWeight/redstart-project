/**
 * CodeMirror 6, set up for the artifact code editor. Loaded with a dynamic
 * import() by ArtifactCodeEditor, so none of it is in the main bundle.
 *
 * Colours come from the app's theme variables and the same GitHub palette
 * the read-only source view uses (highlight.js github-dark), so the two
 * views look alike.
 */
import { EditorState, type Extension } from '@codemirror/state';
import {
	EditorView,
	drawSelection,
	dropCursor,
	highlightActiveLine,
	highlightActiveLineGutter,
	highlightSpecialChars,
	keymap,
	lineNumbers
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
	HighlightStyle,
	bracketMatching,
	foldGutter,
	foldKeymap,
	indentOnInput,
	syntaxHighlighting
} from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import {
	autocompletion,
	closeBrackets,
	closeBracketsKeymap,
	completionKeymap
} from '@codemirror/autocomplete';
import { tags as t } from '@lezer/highlight';
import type { EditorLanguage } from '$lib/utils/artifact-editing';

async function languageExtension(lang: EditorLanguage): Promise<Extension> {
	switch (lang) {
		case 'html':
			return (await import('@codemirror/lang-html')).html();
		case 'xml':
			// SVG: the HTML parser reads its tags well enough, without a
			// separate XML package.
			return (await import('@codemirror/lang-html')).html({
				matchClosingTags: true,
				autoCloseTags: true
			});
		case 'css':
			return (await import('@codemirror/lang-css')).css();
		case 'javascript':
			return (await import('@codemirror/lang-javascript')).javascript();
		case 'json':
			return (await import('@codemirror/lang-json')).json();
		case 'markdown':
			return (await import('@codemirror/lang-markdown')).markdown();
		default:
			return [];
	}
}

/** Token colours, by CSS variable, set for light and dark in the component. */
const highlight = HighlightStyle.define([
	{ tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], color: 'var(--cm-keyword)' },
	{ tag: [t.string, t.special(t.string), t.regexp], color: 'var(--cm-string)' },
	{
		tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
		color: 'var(--cm-comment)',
		fontStyle: 'italic'
	},
	{
		tag: [t.number, t.bool, t.null, t.atom, t.attributeName, t.propertyName, t.unit],
		color: 'var(--cm-constant)'
	},
	{
		tag: [t.function(t.variableName), t.function(t.propertyName), t.className, t.typeName],
		color: 'var(--cm-function)'
	},
	{ tag: [t.tagName, t.angleBracket], color: 'var(--cm-tag)' },
	{ tag: [t.attributeValue], color: 'var(--cm-string)' },
	{
		tag: [t.definition(t.variableName), t.labelName, t.special(t.variableName)],
		color: 'var(--cm-variable)'
	},
	{ tag: [t.heading], color: 'var(--cm-function)', fontWeight: 'bold' },
	{ tag: [t.link, t.url], color: 'var(--cm-constant)', textDecoration: 'underline' },
	{ tag: [t.emphasis], fontStyle: 'italic' },
	{ tag: [t.strong], fontWeight: 'bold' },
	{ tag: [t.invalid], color: 'var(--destructive)' }
]);

const theme = EditorView.theme({
	'&': {
		height: '100%',
		fontSize: '12.5px',
		color: 'var(--foreground)',
		backgroundColor: 'var(--background)'
	},
	'&.cm-focused': { outline: 'none' },
	'.cm-scroller': {
		fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
		lineHeight: '1.6'
	},
	'.cm-content': { caretColor: 'var(--primary)' },
	'.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--primary)' },
	'&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection':
		{ backgroundColor: 'color-mix(in oklch, var(--primary) 28%, transparent)' },
	'.cm-activeLine': { backgroundColor: 'color-mix(in oklch, var(--accent) 45%, transparent)' },
	'.cm-gutters': {
		backgroundColor: 'var(--background)',
		color: 'var(--muted-foreground)',
		borderRight: '1px solid var(--border)'
	},
	'.cm-activeLineGutter': { backgroundColor: 'var(--accent)', color: 'var(--foreground)' },
	'.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
		backgroundColor: 'color-mix(in oklch, var(--primary) 22%, transparent)',
		outline: '1px solid color-mix(in oklch, var(--primary) 55%, transparent)'
	},
	'.cm-selectionMatch': { backgroundColor: 'color-mix(in oklch, var(--primary) 14%, transparent)' },
	'.cm-searchMatch': { backgroundColor: 'color-mix(in oklch, var(--primary) 30%, transparent)' },
	'.cm-panels': { backgroundColor: 'var(--card)', color: 'var(--foreground)' },
	'.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border)' },
	'.cm-panel.cm-search input, .cm-panel.cm-search button': { fontSize: '12px' },
	'.cm-textfield': {
		backgroundColor: 'var(--background)',
		border: '1px solid var(--border)',
		borderRadius: '4px',
		color: 'var(--foreground)'
	},
	'.cm-button': {
		backgroundImage: 'none',
		backgroundColor: 'var(--accent)',
		border: '1px solid var(--border)',
		borderRadius: '4px',
		color: 'var(--foreground)'
	},
	'.cm-tooltip': {
		backgroundColor: 'var(--card)',
		border: '1px solid var(--border)',
		color: 'var(--foreground)'
	},
	'.cm-tooltip-autocomplete > ul > li[aria-selected]': {
		backgroundColor: 'var(--accent)',
		color: 'var(--foreground)'
	},
	'.cm-foldPlaceholder': {
		backgroundColor: 'var(--accent)',
		border: 'none',
		color: 'var(--muted-foreground)'
	}
});

export interface CodeEditorHandle {
	view: EditorView;
	getText(): string;
	/** Replace the whole text and its undo history (a file reloaded). */
	reset(text: string): void;
	focus(): void;
	destroy(): void;
}

export async function createCodeEditor(opts: {
	parent: HTMLElement;
	doc: string;
	language: EditorLanguage;
	label: string;
	onChange: (text: string) => void;
	onSave: () => void;
}): Promise<CodeEditorHandle> {
	const lang = await languageExtension(opts.language);
	const extensions = (): Extension[] => [
		lineNumbers(),
		highlightActiveLineGutter(),
		foldGutter(),
		highlightSpecialChars(),
		history(),
		drawSelection(),
		dropCursor(),
		EditorState.allowMultipleSelections.of(true),
		indentOnInput(),
		syntaxHighlighting(highlight),
		bracketMatching(),
		closeBrackets(),
		autocompletion(),
		highlightActiveLine(),
		highlightSelectionMatches(),
		search({ top: true }),
		keymap.of([
			// Ctrl/Cmd+S saves, before the browser's own "save page".
			{ key: 'Mod-s', preventDefault: true, run: () => (opts.onSave(), true) },
			...closeBracketsKeymap,
			...defaultKeymap,
			...searchKeymap,
			...historyKeymap,
			...foldKeymap,
			...completionKeymap,
			// Tab indents; Escape then Tab still moves focus on (CodeMirror's rule).
			indentWithTab
		]),
		lang,
		theme,
		EditorView.contentAttributes.of({ 'aria-label': opts.label }),
		EditorView.updateListener.of((u) => {
			if (u.docChanged) opts.onChange(u.state.doc.toString());
		})
	];
	const view = new EditorView({
		parent: opts.parent,
		state: EditorState.create({ doc: opts.doc, extensions: extensions() })
	});
	return {
		view,
		getText: () => view.state.doc.toString(),
		reset: (text) => view.setState(EditorState.create({ doc: text, extensions: extensions() })),
		focus: () => view.focus(),
		destroy: () => view.destroy()
	};
}
