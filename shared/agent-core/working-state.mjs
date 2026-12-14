/**
 * agent-core/working-state — what a run has learned, kept for when the
 * context window can no longer hold the results it learned it from.
 *
 * A long run fills the window with tool results, and the host trims the
 * oldest: chat-ui and the task runner summarise them (compaction.mjs, one
 * model call), Yellowscript replaces each with a one-line stub. Either way
 * what those results showed is gone, and a small model that has lost them
 * starts over: reads the same files, reruns the same failing command.
 *
 * This record is built as the run goes, with no model call, from what the
 * host already knows about each call:
 *
 *   files changed   path → created / changed / deleted, and for a file whose
 *                   text the host passed (`writes[].after`), what it exports:
 *                   once its write call is trimmed, a model that wrote
 *                   derive.ts no longer knows it exports todayISO, and either
 *                   reads it again or imports a name that is not there
 *                   (Yellowscript, 2026-12-14 Blueprints chat: 19 rereads of
 *                   its own files, and imports of names it never exported)
 *   open errors     each distinct failure (stagnation.mjs's signature), the
 *                   line that says it, where it came from and how often;
 *                   closed when the same action later succeeds
 *   discoveries     what each read and search found, with where it came from
 *   notes           decisions the model wrote down (Yellowscript's ys_note)
 *   the plan        the open steps of update_plan
 *
 * render() is the text that stands in for what was trimmed, sent at the tail
 * of each request once trimming has started (so the history the server has
 * cached is not changed). Kept short: it rides on every request.
 *
 * Pure: no I/O. Pinned by redstart-nest/scripts/test-agent-core.mjs.
 */

import { actionFamily, errorSignature, failureLine } from './stagnation.mjs';

export const WORKING_STATE_HEADER = '[Working state of this run: what earlier results showed, kept after they were removed to fit the context window]';

/** The record's size on the wire, at most. */
export const WORKING_STATE_MAX_CHARS = 1_600;

/** How many of each list are kept, newest last. */
const KEEP = { discoveries: 8, errors: 5, fixed: 3, notes: 4, files: 12 };

/** The exports shown at most, newest files first, and per file. */
const EXPORTS_MAX_CHARS = 700;
const EXPORTS_PER_FILE_CHARS = 160;

/**
 * A bracketed list starting at `open` (its "(" or "{"), and where it ends;
 * null when it does not close. Nesting is followed loosely, strings not at
 * all: enough for parameter and prop lists, which is all this reads.
 *
 * @param {string} text @param {number} open
 */
function balanced(text, open) {
	const [left, right] = text[open] === '{' ? ['{', '}'] : ['(', ')'];
	let depth = 0;
	for (let i = open; i < text.length && i < open + 4000; i++) {
		const ch = text[i];
		if (ch === left) depth++;
		else if (ch === right && --depth === 0) return { inner: text.slice(open + 1, i), end: i };
	}
	return null;
}

/**
 * Parameter names only: types, defaults and destructuring dropped, so
 * `(projectId: string, opts: { a?: 1 } = {})` reads "projectId, opts".
 *
 * @param {string} inner
 */
function paramNames(inner) {
	const parts = [];
	let depth = 0;
	let current = '';
	for (const ch of inner) {
		if ('([{<'.includes(ch)) depth++;
		else if (')]}>'.includes(ch)) depth--;
		if (ch === ',' && depth === 0) {
			parts.push(current);
			current = '';
		} else current += ch;
	}
	parts.push(current);
	return parts
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => {
			if (/^[{[]/.test(p)) return p[0] === '{' ? '{…}' : '[…]';
			const name = /^(?:&?\s*(?:mut\s+)?)?(\.\.\.)?([A-Za-z_$][\w$]*)/.exec(p.replace(/^(?:pub|readonly|private|public|protected)\s+/, ''));
			return name ? `${name[1] ?? ''}${name[2]}` : '?';
		})
		.filter((n) => n !== 'self' && n !== '&self' && n !== 'this')
		.join(', ');
}

/**
 * What a source file offers other files: its exported functions (with their
 * parameter names), classes, types and values, as one short line. Read with
 * patterns, no parser, for JS/TS (and Svelte's props and script), Rust and
 * Python; '' for anything else or a file that exports nothing.
 *
 * @param {string} path
 * @param {string} text the whole file
 * @returns {string}
 */
export function exportsOf(path, text) {
	const ext = (/\.([a-z]+)$/i.exec(path)?.[1] ?? '').toLowerCase();
	/** @type {{ shown: string, at: number }[]} */
	const found = [];
	/**
	 * @param {string} name
	 * @param {number} at where it is declared, so the line follows the file
	 * @param {number} [open] index of "(" for a function
	 */
	const add = (name, at, open) => {
		const params = open === undefined ? null : balanced(text, open);
		const shown = params ? `${name}(${paramNames(params.inner)})` : name;
		if (!found.some((f) => f.shown === shown)) found.push({ shown, at });
	};
	/** @param {RegExp} re @param {(m: RegExpExecArray) => void} each */
	const scan = (re, each) => {
		for (let m = re.exec(text); m; m = re.exec(text)) each(m);
	};

	if (['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'svelte', 'vue'].includes(ext)) {
		scan(/^export\s+(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>(]*>)?\s*\(/gm, (m) => add(m[1], m.index, m.index + m[0].length - 1));
		scan(/^export\s+(?:declare\s+)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm, (m) => add(`${m[1]} ${m[2]}`, m.index));
		scan(/^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)[^=\n]*=\s*(async\s*)?(\(|[A-Za-z_$][\w$]*\s*=>)?/gm, (m) => {
			// An arrow function shows its parameters; any other value, its name.
			if (m[3] === '(') {
				const params = balanced(text, m.index + m[0].length - 1);
				if (params && /^\s*(?::[^=]*)?=>/.test(text.slice(params.end + 1, params.end + 200))) return add(m[1], m.index, m.index + m[0].length - 1);
			}
			add(m[1], m.index);
		});
		scan(/^export\s*\{([^}]*)\}/gm, (m) => {
			for (const part of m[1].split(',')) {
				const name = part.trim().split(/\s+as\s+/).pop()?.replace(/^type\s+/, '');
				if (name) add(name, m.index);
			}
		});
		if (/^export\s+default\s+(?!async\b|function\b|class\b)/m.test(text)) add('default', text.search(/^export\s+default\b/m));
		if (ext === 'svelte') {
			// A component's props: `let { a, b = 1, c = $bindable() }: {…} = $props()`.
			scan(/\blet\s*\{/g, (m) => {
				const list = balanced(text, m.index + m[0].length - 1);
				if (!list) return;
				const props = text.indexOf('$props()', list.end);
				const nextLet = text.indexOf('let ', list.end);
				if (props === -1 || (nextLet !== -1 && nextLet < props)) return;
				const shown = paramNames(list.inner);
				if (shown && !found.some((f) => f.shown.startsWith('props '))) found.push({ shown: `props { ${shown} }`, at: -1 });
			});
		}
	} else if (ext === 'rs') {
		scan(/^\s*pub(?:\([^)]*\))?\s+(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)\s*(?:<[^>(]*>)?\s*\(/gm, (m) => add(m[1], m.index, m.index + m[0].length - 1));
		scan(/^\s*pub(?:\([^)]*\))?\s+(struct|enum|trait|type|const|static|mod)\s+([A-Za-z_]\w*)/gm, (m) => add(`${m[1]} ${m[2]}`, m.index));
	} else if (ext === 'py') {
		scan(/^(?:async\s+)?def\s+([A-Za-z]\w*)\s*\(/gm, (m) => add(m[1], m.index, m.index + m[0].length - 1));
		scan(/^class\s+([A-Za-z]\w*)/gm, (m) => add(`class ${m[1]}`, m.index));
	}

	const names = found.sort((a, b) => a.at - b.at).map((f) => f.shown);
	// With parameters when they fit; else the names alone, which matter more.
	/** @param {string[]} list */
	const fit = (list) => {
		let line = '';
		for (let i = 0; i < list.length; i++) {
			const next = line ? `${line}, ${list[i]}` : list[i];
			if (next.length > EXPORTS_PER_FILE_CHARS) return { line: `${line} +${list.length - i} more`, all: false };
			line = next;
		}
		return { line, all: true };
	};
	const full = fit(names);
	return full.all ? full.line : fit(names.map((n) => (n.startsWith('props ') ? n : n.replace(/\(.*\)$/, '')))).line;
}

/**
 * @typedef {import('./stagnation.mjs').CallInfo} CallInfo
 * @typedef {import('./stagnation.mjs').CallOutcome & { note?: string }} StateOutcome
 * @typedef {import('./types').PlanStep} PlanStep
 */

/** The first lines of a result that carry something, joined, for a discovery. */
/** @param {string} text */
function gist(text, lines = 2, chars = 140) {
	const kept = String(text ?? '')
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => /[\p{L}\d]{2}/u.test(l) && !/^[[(]/.test(l));
	const joined = kept.slice(0, lines).join(' / ');
	return joined.length > chars ? `${joined.slice(0, chars - 1)}…` : joined;
}

/** `ys_grep:runes` → "ys_grep runes"; a command's family → the command. */
/** @param {string} family */
function where(family) {
	const at = family.indexOf(':');
	return at === -1 ? family : `${family.slice(0, at)} ${family.slice(at + 1)}`.trim();
}

/**
 * @param {{ maxChars?: number }} [options]
 */
export function createWorkingState(options = {}) {
	const maxChars = options.maxChars ?? WORKING_STATE_MAX_CHARS;
	/** @type {Map<string, 'created' | 'changed' | 'deleted'>} */
	const files = new Map();
	/** What each written file exports, newest write last; absent when unknown. */
	/** @type {Map<string, string>} */
	const exported = new Map();
	/** @type {Map<string, { line: string, from: string, family: string, count: number }>} */
	const errors = new Map();
	/** @type {string[]} */
	const fixed = [];
	/** @type {Map<string, string>} keyed by where it came from, so a reread replaces */
	const discoveries = new Map();
	/** @type {string[]} */
	const notes = [];
	/** @type {PlanStep[]} */
	let plan = [];

	/** @param {string[]} list @param {string} item @param {number} keep */
	const push = (list, item, keep) => {
		list.push(item);
		if (list.length > keep) list.splice(0, list.length - keep);
	};

	return {
		/**
		 * One call and what came of it.
		 *
		 * @param {CallInfo} call
		 * @param {StateOutcome & { writes?: { path: string, isNew?: boolean, isDeleted?: boolean, after?: string }[] }} outcome
		 *   `after`: the file's whole text after the write, when the host has it.
		 *   An edit's arguments (call-kind.mjs marks them with a NUL) are not.
		 */
		observe(call, outcome) {
			const family = call.family ?? actionFamily(call.name, call.args, call.kind);
			const text = outcome.text ?? '';
			if (outcome.note) push(notes, outcome.note.replace(/\s+/g, ' ').slice(0, 200), KEEP.notes);
			if (outcome.rejected) return;
			if (!outcome.ok) {
				const signature = errorSignature(text) || family;
				const known = errors.get(signature);
				if (known) known.count++;
				else errors.set(signature, { line: failureLine(text) || 'failed', from: where(family), family, count: 1 });
				return;
			}
			// The same action now works: what it failed with is fixed.
			for (const [signature, e] of errors) {
				if (e.family === family) {
					errors.delete(signature);
					push(fixed, `${e.line} (${e.from})`, KEEP.fixed);
				}
			}
			for (const w of outcome.writes ?? []) {
				// What it exports, from its new text; an edit we cannot read
				// leaves it unknown rather than stale.
				exported.delete(w.path);
				if (!w.isDeleted && typeof w.after === 'string' && !w.after.includes('\u0000')) {
					const line = exportsOf(w.path, w.after);
					if (line) exported.set(w.path, line);
				}
				const before = files.get(w.path);
				if (w.isDeleted) {
					if (before === 'created') files.delete(w.path);
					else files.set(w.path, 'deleted');
				} else if (w.isNew && before !== 'deleted') files.set(w.path, 'created');
				else if (before !== 'created') files.set(w.path, 'changed');
			}
			if (call.kind === 'read' || call.kind === 'search' || call.kind === 'diagnostics') {
				const found = gist(text);
				if (found) {
					discoveries.delete(family);
					discoveries.set(family, found);
					while (discoveries.size > KEEP.discoveries) discoveries.delete(/** @type {string} */ (discoveries.keys().next().value));
				}
			}
		},

		/** @param {readonly PlanStep[] | null | undefined} steps update_plan's steps */
		setPlan(steps) {
			plan = Array.isArray(steps) ? steps.map((s) => ({ ...s })) : [];
		},

		/**
		 * The files changed and the open errors, for the compaction summary
		 * (agent-memory Phase 4, C3): facts the summarizer is given rather
		 * than left to find in the lines it reads.
		 *
		 * @returns {import('./types').RunFacts}
		 */
		facts() {
			return {
				files: [...files].map(([path, state]) => ({ path, state, ...(exported.has(path) ? { exports: exported.get(path) } : {}) })),
				errors: [...errors.values()].map((e) => `${e.line} (${e.from}${e.count > 1 ? `, ${e.count} times` : ''})`)
			};
		},

		/** Nothing recorded yet. */
		get empty() {
			return files.size === 0 && errors.size === 0 && discoveries.size === 0 && notes.length === 0 && fixed.length === 0;
		},

		/**
		 * The record as the model reads it, at most `maxChars`. The least
		 * useful lines go first when it is too long: old discoveries, then
		 * fixed errors.
		 *
		 * @returns {string}
		 */
		render() {
			/** @param {string} title @param {string[]} lines */
			const section = (title, lines) => (lines.length ? [`${title}:`, ...lines.map((l) => `- ${l}`)] : []);
			/** @param {string} state */
			const fileLines = (state) => [...files].filter(([, s]) => s === state).map(([p]) => p);
			const changed = ['created', 'changed', 'deleted']
				.map((state) => /** @type {[string, string[]]} */ ([state, fileLines(state).slice(-KEEP.files)]))
				.filter(([, names]) => names.length)
				.map(([state, names]) => `${state} ${names.join(', ')}`);
			// The newest files' exports, while they fit their share.
			/** @type {string[]} */
			let api = [];
			let size = 0;
			for (const [path, line] of [...exported].reverse()) {
				if (files.get(path) === 'deleted') continue;
				const entry = `${path}: ${line}`;
				if (size + entry.length > EXPORTS_MAX_CHARS) break;
				api.unshift(entry);
				size += entry.length + 3;
			}
			const open = [...errors.values()].slice(-KEEP.errors).map((e) => `${e.line} (${e.from}${e.count > 1 ? `, ${e.count} times` : ''})`);
			let found = [...discoveries].map(([from, gistText]) => `${where(from)}: ${gistText}`);
			let fixedLines = [...fixed];
			const open_steps = plan
				.filter((s) => s.status === 'pending' || s.status === 'in_progress')
				.map((s) => `${s.text}${s.status === 'in_progress' ? ' (in progress)' : ''}`);

			const build = () =>
				[
					WORKING_STATE_HEADER,
					...section('Files changed', changed),
					...section('What files you wrote export (use these names; no need to read them again)', api),
					...section('Open errors', open),
					...section('Fixed', fixedLines),
					...section('Found', found),
					...section('Notes', notes),
					...section('Plan, still open', open_steps)
				].join('\n');
			let text = build();
			while (text.length > maxChars && found.length > 0) {
				found = found.slice(1);
				text = build();
			}
			while (text.length > maxChars && api.length > 0) {
				api = api.slice(1);
				text = build();
			}
			while (text.length > maxChars && fixedLines.length > 0) {
				fixedLines = fixedLines.slice(1);
				text = build();
			}
			return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
		}
	};
}
