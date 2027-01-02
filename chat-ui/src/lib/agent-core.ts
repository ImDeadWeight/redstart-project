/**
 * agent-core - chat-ui's door to the repo's shared loop core.
 *
 * The loop lives in `<repo>/shared/agent-core/` as plain ESM so the browser,
 * the benchmark and (from Phase 3) the daemon all run the same code. chat-ui
 * imports it by relative path: vite bundles it, vitest runs it, svelte-check
 * reads its JSDoc types. `vite dev` serves it because vite.config.ts adds the
 * repo's shared/ to server.fs.allow. This file keeps that path in one place.
 *
 * chat-ui has checkJs off, so the core's bodies are type-checked on the Nest
 * side instead (redstart-nest/tsconfig.agent-core.json, run by `typecheck`).
 */

export { runAgentLoop, createTurnAccumulator } from '../../../shared/agent-core/loop.mjs';
export { parseArtifactLines, stripArtifactLines, formatArtifactLine } from '../../../shared/agent-core/artifact-lines.mjs';
export { parseNotebookLines } from '../../../shared/agent-core/notebook-lines.mjs';
export {
	buildFinalTimings,
	createAgenticTimings,
	createTurnStats,
	foldTurnTimings
} from '../../../shared/agent-core/timings.mjs';
export {
	normalizeToolCalls,
	isAbortError,
	DENIED_RESULT,
	INTERRUPTED_RESULT,
	wireSafeToolCalls,
	CUT_OFF_ARGS_HINT
} from '../../../shared/agent-core/tool-calls.mjs';
export {
	parseToolCallsFromText,
	parseToolCallsFromTurn,
	createApiToolCalls
} from '../../../shared/agent-core/tool-call-parser.mjs';
export {
	formatMcpToolResult,
	sizeLabel,
	linkPath,
	resourceLinkText,
	DOWNLOAD_ROUTE
} from '../../../shared/agent-core/tool-result.mjs';
export {
	mergeToolCallDeltas,
	streamErrorMessage,
	readableServerError
} from '../../../shared/agent-core/chat-stream.mjs';
export { attachmentNote } from '../../../shared/agent-core/attachment-note.mjs';
export { LOOKUP_TOOLS } from '../../../shared/agent-core/lookup.mjs';
export { ThinkTagRouter, routeThinkTags } from '../../../shared/agent-core/think-tags.mjs';
/** A piece of routed content: still the answer, or thinking that leaked into it. */
export type RoutedSegment = { kind: 'content' | 'reasoning'; text: string };
export { unknownToolText, suggestTools } from '../../../shared/agent-core/teaching.mjs';
export {
	ASK_USER_TOOL,
	DISMISSED_RESULT,
	MAX_QUESTIONS,
	parseAskArguments,
	formatAskAnswer
} from '../../../shared/agent-core/ask-user.mjs';
export {
	UPDATE_PLAN_TOOL,
	openSteps,
	planTailNote
} from '../../../shared/agent-core/update-plan.mjs';
export {
	APPROVAL_ID_META_KEY,
	APPROVAL_RULE_META_KEY,
	APPROVAL_ENFORCED_META_KEY,
	APPROVAL_PREVIEW_META_KEY,
	approvalRequired,
	callToolTarget
} from '../../../shared/agent-core/approval.mjs';
export { NEXT_MESSAGE_STAND_IN } from '../../../shared/agent-core/loop-note.mjs';
export { attachedImageTokens } from '../../../shared/agent-core/image-tokens.mjs';
export {
	TRIGGER_RATIO,
	applyStoredSummary,
	compactionBudget,
	countsFromTotal,
	messageText,
	runCompaction,
	runManualCompaction
} from '../../../shared/agent-core/compaction.mjs';
export type {
	AskQuestion,
	AskRequest,
	AskReply,
	AskAnswer,
	PlanStep,
	ToolCallParserConfig,
	ParsedToolCall,
	AgentPorts,
	AgentLoopParams,
	AgentMessage,
	AgentToolCall,
	AgentContentPart,
	AgentStoreCallbacks,
	TurnAccumulator,
	ToolExecution,
	ToolCallsOutcome,
	ContinueReason,
	StagnationRecovery
} from '../../../shared/agent-core/types';
