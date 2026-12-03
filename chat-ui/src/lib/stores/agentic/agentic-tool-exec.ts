/**
 * agentic-tool-exec - the browser's tool executors and permission gate
 *
 * The loop core (shared/agent-core/tool-calls.mjs) runs one turn's tool calls:
 * abort checks, the steering skip, the gate, dispatch, timings, the result
 * message, and the 'done' | 'stopped' sentinel contract (documented there).
 * This file is what the browser plugs into it:
 *
 *   gate.approve           the permission card, and the "always allow" list
 *   tools.execute          the four executors: Twig's local FS, llama-server's
 *                          built-ins, the in-page sandbox, and MCP
 *   tools.extractAttachments  base64 images lifted out of a result
 *   tools.extraParts       images sent to a vision model with this result
 *
 * Covered by tests/unit/agentic-loop.test.ts (through agenticStore) and, for
 * the core's half, redstart-nest/scripts/test-agent-core.mjs.
 */

import { ContentPartType, AttachmentType, ToolSource, ToolPermissionDecision } from '$lib/enums';
import { ToolsService } from '$lib/services/tools.service';
import { SandboxService } from '$lib/services/sandbox.service';
import { mcpStore } from '$lib/stores/mcp.svelte';
import { toolsStore } from '$lib/stores/tools.svelte';
import { modelsStore } from '$lib/stores/models.svelte';
import { twigFsApi } from '$lib/utils/twig';
import { permissionsStore } from '$lib/stores/permissions.svelte';
import { extractBase64Attachments } from './agentic-attachments';
import { parseResourceLine, resourceKind } from '$lib/utils/resource-links';
import { fetchFileBlob } from '$lib/utils/agentic';
import { apiPost } from '$lib/utils/api-fetch';
import { ARTIFACT_CHECK_TOOL, runArtifactCheck } from '$lib/utils/artifact-check';
import { callToolTarget, DENIED_RESULT, unknownToolText } from '$lib/agent-core';
import type { AgentPorts, AgentToolCall, AgentContentPart, ToolExecution } from '$lib/agent-core';
import type { AgenticSessionState } from './agentic-session.svelte';
import type { MCPToolCall, DatabaseMessageExtraImageFile } from '$lib/types';

// Images a tool returned BY REFERENCE (Phase 2 resource lines) reach a vision
// model the way base64 attachments always did: fetched now, for this request
// only, and never written into the stored message. Capped so one result with
// twenty charts cannot fill the context with pixels.
const MAX_LINKED_IMAGES_FOR_VISION = 4;
const MAX_LINKED_IMAGE_BYTES = 4 * 1024 * 1024;

async function linkedImagesAsDataUrls(result: string): Promise<string[]> {
	const urls: string[] = [];
	for (const line of result.split(/\r?\n/)) {
		if (urls.length >= MAX_LINKED_IMAGES_FOR_VISION) break;
		const resource = parseResourceLine(line);
		if (!resource || resourceKind(resource.mimeType) !== 'image') continue;
		try {
			const blob = await fetchFileBlob(resource.path);
			if (blob.size > MAX_LINKED_IMAGE_BYTES) continue;
			urls.push(
				await new Promise<string>((resolve, reject) => {
					const reader = new FileReader();
					reader.onload = () => resolve(reader.result as string);
					reader.onerror = () => reject(reader.error);
					reader.readAsDataURL(blob);
				})
			);
		} catch {
			/* the model still has the [file: ...] line; the picture is a bonus */
		}
	}
	return urls;
}

export class AgenticToolExec {
	constructor(private readonly session: AgenticSessionState) {}

	parseToolArguments(args: string | Record<string, unknown>): Record<string, unknown> {
		if (typeof args === 'object') return args;
		const trimmed = args.trim();
		if (trimmed === '') return {};
		return JSON.parse(trimmed) as Record<string, unknown>;
	}

	/**
	 * The tool a call's card is about. A call_tool call is decided as the
	 * Nest tool it names (U-S6, master plan Phase 3.1): Nest enforces that
	 * tool's approval through call_tool, so the card, the destructive check
	 * and "Always allow" must all be about it, not about call_tool's own
	 * "read". Only a tool on the same server as call_tool; anything else stays
	 * call_tool, and Nest then answers "not done" (the safe direction).
	 *
	 * An exception to U-S1's freeze on this host, recorded as one in
	 * docs/notes/master-plan.md: without it a catalog write could not be
	 * approved in chat.
	 */
	gateToolName(call: AgentToolCall): string {
		return this.gateTarget(call).name;
	}

	/**
	 * The tool a call's card is about (gateToolName) and the arguments that
	 * tool will get: call_tool's inner arguments when it names a Nest tool.
	 * The arguments are for the card's preview (POST /approvals/preview); an
	 * unparsable call has none.
	 */
	gateTarget(call: AgentToolCall): { name: string; args: Record<string, unknown> | undefined } {
		const name = call.function.name;
		let args: Record<string, unknown>;
		try {
			args = this.parseToolArguments(call.function.arguments);
		} catch {
			return { name, args: undefined };
		}
		if (name !== 'call_tool') return { name, args };
		const target = callToolTarget(name, args);
		if (!target) return { name, args };
		const server = mcpStore.getToolServer(name);
		return server && mcpStore.getToolServer(target.name) === server
			? { name: target.name, args: target.args }
			: { name, args };
	}

	/**
	 * Will this call put the card in front of the person, or does a standing
	 * grant let it through? A destructive tool always prompts, even if it
	 * somehow acquired a persisted grant — an allow-list entry written before
	 * the tool was classified, or one swept in by "always allow all tools from
	 * this server". Checked before the short-circuit rather than only at the
	 * point of granting, so a stale entry cannot silently authorise unattended
	 * deletion.
	 */
	asksPerson(toolName: string): boolean {
		// Nest's artifacts tools need no card (artifacts plan §6): every change
		// is a draft that becomes a revision the person can restore, and none
		// of them can share, delete or reach outside the artifact. Nest says
		// so with approval rule 'none'; keyed on the capability Nest reports.
		if (mcpStore.getNestToolMeta(toolName).capability === 'artifacts') return false;
		const permissionKey = toolsStore.getPermissionKey(toolName);
		// Destructive, or Nest's 'always' rule (propose_launch_profile): asked
		// every time, whatever a stale local grant says.
		const everyCall = toolsStore.asksEveryCall(toolName);
		return everyCall || !permissionKey || !permissionsStore.hasTool(permissionKey);
	}

	async requestPermission(
		conversationId: string,
		toolName: string,
		serverLabel: string,
		signal?: AbortSignal,
		args?: Record<string, unknown>
	): Promise<ToolPermissionDecision> {
		const permissionKey = toolsStore.getPermissionKey(toolName);
		const everyCall = toolsStore.asksEveryCall(toolName);
		if (!this.asksPerson(toolName)) {
			return ToolPermissionDecision.ONCE;
		}

		this.session.pendingPermissions.set(conversationId, { toolName, serverLabel, args });

		return new Promise<ToolPermissionDecision>((resolve) => {
			if (signal?.aborted) {
				this.session.pendingPermissions.set(conversationId, null);
				resolve(ToolPermissionDecision.DENY);
				return;
			}

			this.session.permissionResolvers.set(conversationId, (decision) => {
				this.session.pendingPermissions.set(conversationId, null);
				if (decision === ToolPermissionDecision.ALWAYS && permissionKey && !everyCall) {
					permissionsStore.allowTool(permissionKey);
				} else if (decision === ToolPermissionDecision.ALWAYS_SERVER) {
					// Destructive tools are excluded from the sweep. "Always allow all
					// tools from Redstart Built-in" is a menu item about convenience;
					// silently including a delete would make it a menu item about
					// unattended data loss, under a label that never says so.
					const serverToolKeys = toolsStore.allTools
						.filter((t) =>
							t.serverName
								? t.serverName === serverLabel
								: toolsStore.getToolServerLabel(t.definition.function.name) === serverLabel
						)
						.filter((t) => !toolsStore.asksEveryCall(t.definition.function.name))
						.map((t) => toolsStore.getPermissionKey(t.definition.function.name)!)
						.filter((k): k is string => k !== null);
					permissionsStore.allowTools(serverToolKeys);
				}
				resolve(decision);
			});

			signal?.addEventListener(
				'abort',
				() => {
					const resolver = this.session.permissionResolvers.get(conversationId);
					if (resolver) {
						this.session.permissionResolvers.delete(conversationId);
						this.session.pendingPermissions.set(conversationId, null);
						resolve(ToolPermissionDecision.DENY);
					}
				},
				{ once: true }
			);
		});
	}

	/**
	 * The browser's `tools` and `gate` ports for one flow. The loop core
	 * (shared/agent-core/tool-calls.mjs) owns the order: abort checks, steering
	 * skip, the gate, dispatch, timings, the result message. This supplies the
	 * four executors, the permission card and the vision parts.
	 */
	ports(
		conversationId: string,
		effectiveModel: string
	): Pick<AgentPorts<DatabaseMessageExtra>, 'tools' | 'gate'> {
		// Calls the person approved on the card in this flow, by call id. Nest
		// enforces an approval on some tools (agent-runtime Phase 2): the MCP
		// executor answers Nest's request for one only for these, so a call that
		// passed the gate on a standing grant is never approved on anyone's
		// behalf. Each id is used once.
		const approvedByPerson = new Set<string>();
		return {
			gate: {
				approve: async (call, signal) => {
					// No such tool: nothing can run, and execute answers it with
					// what to do instead. A card asking to allow "read_file", a
					// tool that does not exist, would only put the person in
					// front of the model's mistake.
					if (this.isUnknownTool(call.function.name)) return true;
					const { name: toolName, args: toolArgs } = this.gateTarget(call);
					const asked = this.asksPerson(toolName);
					const decision = await this.requestPermission(
						conversationId,
						toolName,
						toolsStore.getToolServerLabel(toolName),
						signal,
						toolArgs
					);
					const allowed = decision !== ToolPermissionDecision.DENY;
					if (allowed && asked && call.id) approvedByPerson.add(call.id);
					// A Deny on the card stops the call here, so it never reaches Nest.
					// Tell Nest for its decision log, for its own destructive tools only
					// (getNestToolMeta has no class for anyone else's). Fire and forget:
					// a lost log line must not hold up the flow (live test, 2026-11-12).
					if (!allowed && asked && mcpStore.getNestToolMeta(toolName).toolClass === 'destructive') {
						void apiPost('/approvals/denied', { tool: toolName }).catch(() => {});
					}
					return allowed;
				}
			},
			tools: {
				execute: (call, signal) => {
					const approved = !!call.id && approvedByPerson.delete(call.id);
					return this.execute(conversationId, call, signal, approved);
				},
				extractAttachments: (text) => {
					const { cleanedResult, attachments } = extractBase64Attachments(text);
					return { text: cleanedResult, attachments };
				},
				extraParts: (text, attachments) => this.visionParts(text, attachments, effectiveModel)
			}
		};
	}

	/**
	 * One call a run on the server sent this app (master plan 7.1): the
	 * permission card, then the executor, as in a browser flow. A Deny is
	 * the same result text the loop core gives the model.
	 */
	async runForServer(
		conversationId: string,
		call: AgentToolCall,
		effectiveModel: string,
		signal?: AbortSignal
	): Promise<ToolExecution> {
		const { gate, tools } = this.ports(conversationId, effectiveModel);
		if (!(await gate.approve(call, signal))) return { text: DENIED_RESULT, isError: true };
		return tools.execute(call, signal);
	}

	/**
	 * No executor here owns this name. The gate lets it through on this and
	 * execute refuses it on this, so the two must stay one test.
	 */
	private isUnknownTool(toolName: string): boolean {
		return toolsStore.getToolSource(toolName) === null && !mcpStore.hasTool(toolName);
	}

	/** Dispatch one call to the executor that owns it. Throws on abort. */
	private async execute(
		conversationId: string,
		toolCall: AgentToolCall,
		signal?: AbortSignal,
		approvedByPerson = false
	): Promise<ToolExecution> {
		const toolName = toolCall.function.name;
		const toolSource = toolsStore.getToolSource(toolName);

		// artifact_check is defined by Nest and answered here (artifacts plan
		// D11): this browser loads the artifact in a hidden sandboxed frame.
		// Only while Nest offers it, i.e. it is a Nest tool on this session.
		if (toolName === ARTIFACT_CHECK_TOOL && mcpStore.getNestToolMeta(toolName).capability === 'artifacts') {
			return runArtifactCheck(this.parseToolArguments(toolCall.function.arguments), signal);
		}

		if (toolSource === ToolSource.LOCAL_FS) {
			const api = twigFsApi();
			const args = this.parseToolArguments(toolCall.function.arguments);
			if (!api) {
				return {
					text: 'Local file system tools are only available in the Redstart Twig desktop app.',
					isError: true
				};
			}
			const executionResult = await api.execute(toolName, args);
			return {
				text: (executionResult.content ?? []).map((c) => c.text).join('\n'),
				isError: !!executionResult.isError
			};
		}
		if (toolSource === ToolSource.BUILTIN) {
			const args = this.parseToolArguments(toolCall.function.arguments);
			const executionResult = await ToolsService.executeTool(toolName, args, signal);
			return { text: executionResult.content, isError: !!executionResult.isError };
		}
		if (toolSource === ToolSource.FRONTEND) {
			const args = this.parseToolArguments(toolCall.function.arguments);
			const executionResult = await SandboxService.executeTool(toolName, args, signal);
			return { text: executionResult.content, isError: !!executionResult.isError };
		}
		// A name nothing here owns, usually one the model knows from training
		// (read_file, bash): say which of its real tools does the job, instead
		// of a bare "Unknown tool" (shared/agent-core/teaching.mjs).
		if (this.isUnknownTool(toolName)) {
			const names = toolsStore.getEnabledToolsForLLM().map((def) => def.function.name);
			return { text: unknownToolText(toolName, names), isError: true };
		}
		const mcpCall: MCPToolCall = {
			id: toolCall.id,
			function: { name: toolName, arguments: toolCall.function.arguments }
		};
		const executionResult = await mcpStore.executeTool(mcpCall, signal, {
			conversationId,
			approvedByPerson
		});
		return { text: executionResult.content, isError: !!executionResult.isError };
	}

	/**
	 * Images that go to a vision model with this result, for this request only:
	 * base64 attachments lifted out of the text, then images the result linked
	 * by reference. None for a model without vision.
	 */
	private async visionParts(
		cleanedResult: string,
		attachments: DatabaseMessageExtra[],
		effectiveModel: string
	): Promise<AgentContentPart[]> {
		const parts: AgentContentPart[] = [];
		const vision = modelsStore.modelSupportsVision(effectiveModel);
		for (const attachment of attachments) {
			if (attachment.type === AttachmentType.IMAGE) {
				if (vision) {
					parts.push({
						type: ContentPartType.IMAGE_URL,
						image_url: {
							url: (attachment as DatabaseMessageExtraImageFile).base64Url
						}
					});
				} else {
					console.info(
						`[AgenticStore] Skipping image attachment (model "${effectiveModel}" does not support vision)`
					);
				}
			}
		}

		if (vision) {
			for (const url of await linkedImagesAsDataUrls(cleanedResult)) {
				parts.push({ type: ContentPartType.IMAGE_URL, image_url: { url } });
			}
		}
		return parts;
	}
}
