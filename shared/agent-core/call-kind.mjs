/**
 * agent-core/call-kind — what a tool call does, in the terms run state
 * (stagnation.mjs, working-state.mjs) counts in.
 *
 * Every host already knows each tool's security class (Nest's TOOL_CLASSES,
 * sent to clients as `_meta['redstart/class']`; Twig's fs_* classes): read,
 * write, destructive, network, execute. Run state wants something else: was
 * it a read, a search, a write, a command, a check; which file did it read or
 * change. This turns the one into the other, so the hosts supply only their
 * class lookup and the mapping lives in one place (agent-memory plan D4, D6).
 *
 * Nest's catalog dispatcher (call_tool) is unwrapped: the call is classed as
 * the tool it dispatches, with that tool's arguments.
 *
 * Pure: no I/O. Pinned by redstart-nest/scripts/test-agent-core.mjs.
 */

/**
 * @typedef {import('./stagnation.mjs').CallKind} CallKind
 * @typedef {'read' | 'write' | 'destructive' | 'network' | 'execute'} ToolClass
 *
 * @typedef {object} CallWrite
 * @property {string} path what was written: a file path, or `artifact:<id>/<path>`
 * @property {boolean} [isNew] it was created by this call
 * @property {boolean} [isDeleted] it was deleted by this call
 * @property {string} after what makes this version of it different from another
 *   (the full content when the call carries it, else the call's arguments)
 *
 * @typedef {object} CallClassification
 * @property {string} name the tool that runs (call_tool unwrapped)
 * @property {string} args its arguments as a JSON string
 * @property {CallKind} kind
 * @property {string[]} reads paths or URLs it reads
 * @property {CallWrite[]} writes what it changes, when it succeeds
 * @property {string} [family] what makes two calls "the same action" to the
 *   stagnation monitor, when stagnation.mjs's actionFamily would get it wrong:
 *   for code, the script itself (see SCRIPT_FAMILY)
 */

/** Answered by the host, not run: nothing for run state to count but the plan. */
const HOST_ONLY = new Set(['ask_user', 'update_plan', 'search_tools']);

/** Tools whose class says read or network but which look for things rather than read one. */
const SEARCH_NAME = /(?:^|_)(search|list|query|grep|find|tags)(?:_|$)/;

/** Tools that run code: a failure is a command failing, whatever the class says. */
const COMMANDS = new Set(['run_python', 'run_command', 'terminal_run']);

/** Tools that check work rather than change or read it. */
const CHECKS = new Set(['artifact_check']);

/** Tools that create what they write. */
const CREATES = new Set(['create_document', 'create_directory', 'fs_create_directory', 'artifact_create']);

/**
 * Code tools: two calls are the same action only when they run the same
 * script. actionFamily reads a command's first three words, which for a
 * code call are the raw JSON (`{"code": import pandas`), so three different
 * scripts that each failed differently read as one action failing three
 * times (Qwen3-4B, p1-two-unknowns, a run that passed, 2026-12-01). An
 * identical error is still caught by its signature.
 *
 * @param {string} name @param {string} code
 */
function scriptFamily(name, code) {
	let h = 0x811c9dc5;
	for (let i = 0; i < code.length; i++) {
		h ^= code.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return `${name}:script ${(h >>> 0).toString(16).padStart(8, '0').slice(0, 6)}`;
}

/** @param {string} args @returns {Record<string, unknown>} */
function parse(args) {
	try {
		const value = JSON.parse(args);
		return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
	} catch {
		return {};
	}
}

/** @param {Record<string, unknown>} a @param {string[]} keys */
function firstString(a, keys) {
	for (const k of keys) if (typeof a[k] === 'string' && a[k]) return /** @type {string} */ (a[k]);
	return null;
}

/**
 * The thing a call works on: a path, an artifact file, a URL, or null.
 *
 * @param {string} name @param {Record<string, unknown>} a
 */
function targetOf(name, a) {
	if (name.startsWith('artifact_')) {
		const id = firstString(a, ['id']);
		if (id) return `artifact:${id}${typeof a.path === 'string' && a.path ? `/${a.path}` : ''}`;
		const title = firstString(a, ['title']);
		return title ? `artifact:${title}` : null;
	}
	return firstString(a, ['path', 'file_path', 'filePath', 'filename', 'url', 'title']);
}

/**
 * @param {{ function: { name: string, arguments: string } }} call
 * @param {(name: string) => string | null | undefined} classOf the host's
 *   security class for a tool name; unknown reads as 'read', as Nest's
 *   classifyTool does
 * @returns {CallClassification}
 */
export function classifyToolCall(call, classOf) {
	let name = call.function.name;
	let args = call.function.arguments ?? '';
	if (name === 'call_tool') {
		const outer = parse(args);
		if (typeof outer.name === 'string' && outer.name) {
			name = outer.name;
			const inner = outer.arguments;
			args = typeof inner === 'string' ? inner : JSON.stringify(inner ?? {});
		}
	}
	const a = parse(args);
	const cls = /** @type {ToolClass} */ (classOf(name) ?? 'read');
	const target = targetOf(name, a);

	/** @param {CallKind} kind @param {Partial<CallClassification>} [rest] @returns {CallClassification} */
	const out = (kind, rest = {}) => ({ name, args, kind, reads: [], writes: [], ...rest });

	if (HOST_ONLY.has(name)) return out('other');
	if (CHECKS.has(name)) return out('diagnostics');
	if (COMMANDS.has(name) || cls === 'execute') {
		const code = firstString(a, ['code', 'script', 'source']);
		return out('command', code !== null ? { family: scriptFamily(name, code) } : {});
	}

	if (cls === 'write' || cls === 'destructive') {
		if (!target) return out('write');
		const content = firstString(a, ['content', 'text']);
		return out('write', {
			writes: [{
				path: target,
				...(CREATES.has(name) ? { isNew: true } : {}),
				...(cls === 'destructive' ? { isDeleted: true } : {}),
				after: cls === 'destructive' ? '' : content ?? `${name}\u0000${args}`
			}]
		});
	}

	if (SEARCH_NAME.test(name)) return out('search');
	return out('read', target ? { reads: [target] } : {});
}
