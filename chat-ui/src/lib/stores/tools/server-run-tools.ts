/**
 * The tools this app sends with a run on the server (master plan 7.1), as
 * `clientTools`: the daemon offers them to the model and sends each call back
 * here as a `client_request`.
 *
 * Nest's own tools are left out (Nest offers those itself), and so are
 * ask_user and update_plan (the server answers those). The exception is
 * artifact_check: Nest defines it but cannot answer it (the check loads the
 * page in this browser's hidden frame, artifacts plan D11), and the task
 * runner does not offer it. Before 2026-11-30 it was dropped here as "a
 * Nest tool", so no server-run chat ever had it: four real artifact builds
 * on Qwen 3.6 never checked their pages. Sent only while Nest offers it to
 * this browser, so an account without artifacts never gets it.
 */

import type { OpenAIToolDefinition } from '$lib/types';
import { ARTIFACT_CHECK_TOOL } from '$lib/utils/artifact-check';

export interface ClientToolSpec {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

/** At most this many, as Nest accepts (client-tools.mjs MAX_CLIENT_TOOLS). */
export const MAX_SERVER_RUN_CLIENT_TOOLS = 64;

const SERVER_ANSWERED = new Set(['ask_user', 'update_plan']);

/**
 * @param defs      the enabled tools, as sent to the model by this app's own loop
 * @param isNestTool whether a name is one of Nest's tools on this session
 */
export function clientToolsForServerRun(
	defs: OpenAIToolDefinition[],
	isNestTool: (name: string) => boolean
): ClientToolSpec[] {
	return defs
		.filter((def) => {
			const name = def.function.name;
			if (SERVER_ANSWERED.has(name)) return false;
			// Answered by this browser even though Nest defines it.
			if (name === ARTIFACT_CHECK_TOOL) return isNestTool(name);
			return !isNestTool(name);
		})
		.slice(0, MAX_SERVER_RUN_CLIENT_TOOLS)
		.map((def) => ({
			name: def.function.name,
			description: def.function.description ?? '',
			inputSchema: (def.function.parameters as Record<string, unknown>) ?? {
				type: 'object',
				properties: {}
			}
		}));
}
