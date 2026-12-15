import type { ChatMessageTimings, ChatRole, ChatMessageType } from '$lib/types/chat';
import type { PromptSnapshot } from '$lib/types/prompt';
import type { PlanStep } from '$lib/agent-core';
import { AttachmentType, ReasoningEffort } from '$lib/enums';

export interface McpServerOverride {
	serverId: string;
	enabled: boolean;
}

export interface DatabaseConversation {
	currNode: string | null;
	id: string;
	lastModified: number;
	name: string;
	/**
	 * How many prompts the conversation had when the model last named it, or
	 * null/absent when it has not (chat-title.service). Cleared when the first
	 * prompt changes, so the model names it afresh after the next answer.
	 */
	autoTitledAt?: number | null;
	/** The user typed this name; the model never replaces it. */
	nameSetByUser?: boolean;
	mcpServerOverrides?: McpServerOverride[];
	thinkingEnabled?: boolean;
	reasoningEffort?: ReasoningEffort;
	/**
	 * Task mode ID for this conversation (system-prompt spec §9), or null for
	 * none. Stored per conversation because a mode is a property of the work
	 * being done, not a global preference.
	 */
	promptMode?: string | null;
	/**
	 * Which admin policy and mode this conversation ran under (spec §5).
	 * Additive — conversations created before this existed simply lack it.
	 */
	promptSnapshot?: PromptSnapshot;
	forkedFromConversationId?: string;
	/**
	 * A side chat's parent (workspace pane's Side chat tab): a separate
	 * conversation for a quick question about this one. Kept out of the
	 * sidebar's lists, reached from the parent's pane and from search.
	 */
	sideChatOf?: string;
	pinned?: boolean;
	/**
	 * The project this chat is in (projects-plan Phase 2), or absent. Nest
	 * accepts only one of the caller's own projects; null on an update moves
	 * the chat out.
	 */
	projectId?: string | null;
	contextSummary?: { text: string; upToMessageId: string };
	/**
	 * The update_plan checklist (agent-runtime plan §4, 1.2), kept by the
	 * agentic loop and shown above the composer. Nest checks the steps and
	 * stamps updatedAt; null on an update clears it.
	 */
	plan?: ConversationPlan | null;
	/**
	 * The background task holding this chat (agent-runtime Phase 3.4), set
	 * and cleared by Nest only. While set, a write of messages or currNode is
	 * refused with 409 task_active.
	 */
	activeTaskId?: string;
	messages?: DatabaseMessage[];
}

export interface ConversationPlan {
	steps: PlanStep[];
	updatedAt: number;
}

export interface DatabaseMessageExtraAudioFile {
	type: AttachmentType.AUDIO;
	name: string;
	size?: number;
	base64Data: string;
	mimeType: string;
}

export interface DatabaseMessageExtraVideoFile {
	type: AttachmentType.VIDEO;
	name: string;
	size?: number;
	base64Data: string;
	mimeType: string;
}

export interface DatabaseMessageExtraImageFile {
	type: AttachmentType.IMAGE;
	name: string;
	size?: number;
	base64Url: string;
}

/**
 * Legacy format from the old UI — pasted content was stored as "context" type
 * @deprecated Use DatabaseMessageExtraTextFile instead
 */
export interface DatabaseMessageExtraLegacyContext {
	type: AttachmentType.LEGACY_CONTEXT;
	name: string;
	size?: number;
	content: string;
}

export interface DatabaseMessageExtraPdfFile {
	type: AttachmentType.PDF;
	base64Data: string;
	name: string;
	size?: number;
	content: string;
	images?: string[];
	processedAsImages: boolean;
}

export interface DatabaseMessageExtraTextFile {
	type: AttachmentType.TEXT;
	name: string;
	size?: number;
	content: string;
}

export interface DatabaseMessageExtraMcpPrompt {
	type: AttachmentType.MCP_PROMPT;
	name: string;
	size?: number;
	serverName: string;
	promptName: string;
	content: string;
	arguments?: Record<string, string>;
}

export interface DatabaseMessageExtraMcpResource {
	type: AttachmentType.MCP_RESOURCE;
	name: string;
	size?: number;
	uri: string;
	serverName: string;
	content: string;
	mimeType?: string;
}

export type DatabaseMessageExtra =
	| DatabaseMessageExtraImageFile
	| DatabaseMessageExtraTextFile
	| DatabaseMessageExtraAudioFile
	| DatabaseMessageExtraVideoFile
	| DatabaseMessageExtraPdfFile
	| DatabaseMessageExtraMcpPrompt
	| DatabaseMessageExtraMcpResource
	| DatabaseMessageExtraLegacyContext;

export interface DatabaseMessage {
	id: string;
	convId: string;
	type: ChatMessageType;
	timestamp: number;
	role: ChatRole;
	content: string;
	parent: string | null;
	/**
	 * @deprecated - left for backward compatibility
	 */
	thinking?: string;
	/** Reasoning content produced by the model (separate from visible content) */
	reasoningContent?: string;
	/** Serialized JSON array of tool calls made by assistant messages */
	toolCalls?: string;
	/** Chat completion id streamed by the server, used to target realtime control (e.g. end reasoning) */
	completionId?: string;
	/** Tool call ID for tool result messages (role: 'tool') */
	toolCallId?: string;
	children: string[];
	extra?: DatabaseMessageExtra[];
	timings?: ChatMessageTimings;
	/**
	 * Model that produced this message. Explicitly `null` on messages no model
	 * produced (user, tool) — that null is what gets persisted, so the type
	 * admits it rather than pretending the field is merely absent. Every
	 * consumer truthiness-checks it, so null and undefined behave alike.
	 */
	model?: string | null;
}

export type ExportedConversation = {
	conv: DatabaseConversation;
	messages: DatabaseMessage[];
};

export type ExportedConversations = ExportedConversation | ExportedConversation[];
