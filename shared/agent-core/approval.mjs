/**
 * agent-core/approval — the approval handshake's wire names (plan §5, D12).
 *
 * Nest enforces an approval on some tools (daemon/tools-definitions.mjs,
 * isApprovalEnforced): a tools/call without one does nothing and comes back
 * as an error carrying a pending approval. The client decides it with the
 * person (chat-ui's card, the bench's task policy, the daemon runtime's
 * parked task later), posts the decision to the gateway, and repeats the call
 * with the approval's id. The loop itself does not change (D2): the gate port
 * still decides, and the host's executor turns that decision into a server
 * approval. This file is what every party must agree on, so a key cannot be
 * spelled two ways.
 *
 * On a tool (tools/list `_meta`):
 *   APPROVAL_RULE_META_KEY      'none' | 'prompt' | 'always'
 *   APPROVAL_ENFORCED_META_KEY  true when the server refuses an unapproved call
 *   APPROVAL_PREVIEW_META_KEY   true when the card should show what the call
 *                               will do, from POST /approvals/preview, rather
 *                               than only the tool's name (a computed result:
 *                               propose_launch_profile's profile)
 * On a result (tools/call `result._meta`):
 *   APPROVAL_META_KEY           the pending approval (PendingApproval below)
 * On the repeated call (tools/call `params._meta`):
 *   APPROVAL_ID_META_KEY        the approval's id
 */

export const APPROVAL_RULE_META_KEY = 'redstart/approvalRule';
export const APPROVAL_ENFORCED_META_KEY = 'redstart/approvalEnforced';
export const APPROVAL_PREVIEW_META_KEY = 'redstart/approvalPreview';
export const APPROVAL_META_KEY = 'redstart/approval';
export const APPROVAL_ID_META_KEY = 'redstart/approvalId';

/** The decisions a client posts (POST /approvals/:id { decision }). */
export const APPROVAL_DECISIONS = Object.freeze(['once', 'always', 'deny']);

/**
 * What the model reads when the handshake did not happen. Says what not to
 * do as well: on 2026-11-12 the 35B, told only "this client did not ask",
 * asked the user in chat with ask_user, got "yes", and tried again, three
 * times. An answer in the chat is not an approval.
 */
export const APPROVAL_NEEDED_TEXT =
	"Not done: this call needs the user's approval on the app's approval card, and it was not given. " +
	'Asking in the chat cannot approve it, so do not ask; tell the user it was not done.';

/**
 * @typedef {{ id: string, tool: string, summary: string, argsDigest: string, expiresAt: number }} PendingApproval
 */

/**
 * The pending approval a tools/call result carries, or null when it is not
 * an approval refusal. Checks the shape, since a result is a server's word
 * and a malformed one must read as "not an approval", never throw.
 *
 * @param {unknown} result an MCP tools/call result
 * @returns {PendingApproval | null}
 */
export function approvalRequired(result) {
	if (!result || typeof result !== 'object') return null;
	const r = /** @type {{ isError?: unknown, _meta?: Record<string, unknown> }} */ (result);
	if (r.isError !== true) return null;
	const p = r._meta?.[APPROVAL_META_KEY];
	if (!p || typeof p !== 'object') return null;
	const a = /** @type {Record<string, unknown>} */ (p);
	if (typeof a.id !== 'string' || !a.id || typeof a.tool !== 'string') return null;
	return {
		id: a.id,
		tool: a.tool,
		summary: typeof a.summary === 'string' ? a.summary : '',
		argsDigest: typeof a.argsDigest === 'string' ? a.argsDigest : '',
		expiresAt: typeof a.expiresAt === 'number' ? a.expiresAt : 0
	};
}

/** Nest's dispatcher for catalog tools (master plan Phase 3.1). */
export const CALL_TOOL_NAME = 'call_tool';

/**
 * The tool a call_tool call names, and its arguments, or null when the call
 * is not a call_tool call or names nothing (U-S6). Every gate (chat-ui's
 * card, the daemon task runner, the bench's policy) decides a call_tool call
 * as the call it carries, so a write cannot pass as call_tool's own "read".
 * Nest enforces the same tool's approval on its side whatever a client
 * decides (search-tools-provider proxyCall), so a gate that gets this wrong
 * fails as "not done", never as an unapproved write.
 *
 * The arguments are read the way Nest's proxyCall reads them: anything but
 * a plain object is {}.
 *
 * @param {string} name the call's function name
 * @param {unknown} args the call's arguments, parsed
 * @returns {{ name: string, args: Record<string, unknown> } | null}
 */
export function callToolTarget(name, args) {
	if (name !== CALL_TOOL_NAME || !args || typeof args !== 'object') return null;
	const a = /** @type {{ name?: unknown, arguments?: unknown }} */ (args);
	const inner = typeof a.name === 'string' ? a.name.trim() : '';
	if (!inner || inner === CALL_TOOL_NAME) return null;
	const innerArgs =
		a.arguments && typeof a.arguments === 'object' && !Array.isArray(a.arguments)
			? /** @type {Record<string, unknown>} */ (a.arguments)
			: {};
	return { name: inner, args: innerArgs };
}
