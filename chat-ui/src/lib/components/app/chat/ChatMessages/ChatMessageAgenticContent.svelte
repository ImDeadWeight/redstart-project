<script lang="ts">
	import { Wrench, Loader2, Brain, Download } from '@lucide/svelte';
	import {
		ChatMessageStatistics,
		CollapsibleContentBlock,
		MarkdownContent,
		SyntaxHighlightedCode,
		ChatMessageActionCardPermissionRequest,
		ChatMessageActionCardContinueRequest
	} from '$lib/components/app';

	import {
		AgenticSectionType,
		ChatMessageStatsView,
		FileTypeText,
		ToolPermissionDecision
	} from '$lib/enums';
	import type {
		ChatMessageAgenticTimings,
		ChatMessageAgenticTurnStats,
		DatabaseMessage
	} from '$lib/types';
	import {
		deriveAgenticSections,
		formatJsonPretty,
		parseToolResultWithImages,
		downloadFile,
		type AgenticSection,
		type ToolResultLine
	} from '$lib/utils';
	import {
		agenticPendingPermissionRequest,
		agenticResolvePermission,
		agenticPendingContinueRequest,
		agenticPendingContinueReason,
		agenticResolveContinue,
		agenticStuckNotice,
		agenticLastError
	} from '$lib/stores/agentic.svelte';
	import { config } from '$lib/stores/settings.svelte';
	import { toast } from 'svelte-sonner';
	import ToolResultResource from './ToolResultResource.svelte';
	import { resourceKind, type ToolResultResource as ToolResultResourceLine } from '$lib/utils/resource-links';
	import MemorySavedChip from './MemorySavedChip.svelte';
	import NotebookWriteChip from './NotebookWriteChip.svelte';
	import ArtifactCard from '$lib/components/app/artifacts/ArtifactCard.svelte';
	import { passagesIn, passageFileName } from '$lib/utils/citations';
	import { workspacePaneStore } from '$lib/stores/workspace-pane.svelte';

	/**
	 * Download a file a tool produced, reporting failures.
	 *
	 * The click handler used to call downloadFile directly, floating the
	 * promise: a rejected download surfaced nowhere at all — no toast, no
	 * console entry — so a broken download and a working one looked identical
	 * to the user.
	 */
	async function handleDownload(relativePath: string): Promise<void> {
		try {
			await downloadFile(relativePath);
		} catch (err) {
			console.error('[Download] Failed to download', relativePath, err);
			toast.error(`Could not download ${relativePath}`, {
				description: err instanceof Error ? err.message : String(err)
			});
		}
	}

	interface Props {
		message: DatabaseMessage;
		toolMessages?: DatabaseMessage[];
		isStreaming?: boolean;
		isLastAssistantMessage?: boolean;
		highlightTurns?: boolean;
	}

	let {
		message,
		toolMessages = [],
		isStreaming = false,
		isLastAssistantMessage = false,
		highlightTurns = false
	}: Props = $props();

	let expandedStates: Record<number, boolean> = $state({});

	// Knowledge-search passages this reply found, so its [n] citations become
	// chips that open the passage in the workspace pane (utils/citations).
	const citations = $derived.by(() => {
		const passages = passagesIn([message, ...toolMessages]);
		if (!passages.length) return undefined;
		return new Map(
			passages.map((p) => {
				const start = p.text.replace(/\s+/g, ' ').slice(0, 140);
				return [p.n, { title: `${passageFileName(p)} — ${start}${p.text.length > 140 ? '…' : ''}` }];
			})
		);
	});

	function openCitation(n: number) {
		workspacePaneStore.focusSource(message.convId, message.id, n);
	}

	const showToolCallInProgress = $derived(config().showToolCallInProgress as boolean);
	const showThoughtInProgress = $derived(config().showThoughtInProgress as boolean);

	const hasReasoningError = $derived(
		isLastAssistantMessage ? !!agenticLastError(message.convId) : false
	);

	let permissionDismissed = $state(false);

	const pendingPermission = $derived(
		isStreaming && isLastAssistantMessage ? agenticPendingPermissionRequest(message.convId) : null
	);

	// Reset dismissed when pendingPermission changes (new request or cleared)
	let prevPendingRef: typeof pendingPermission = null;
	$effect(() => {
		if (pendingPermission !== prevPendingRef) {
			prevPendingRef = pendingPermission;
			if (pendingPermission) {
				permissionDismissed = false;
			}
		}
	});

	function handlePermission(decision: ToolPermissionDecision) {
		permissionDismissed = true;
		agenticResolvePermission(message.convId, decision);
	}

	let continueDismissed = $state(false);

	const pendingContinue = $derived(
		isStreaming && isLastAssistantMessage ? agenticPendingContinueRequest(message.convId) : false
	);

	let prevContinueRef = false;
	$effect(() => {
		if (pendingContinue !== prevContinueRef) {
			prevContinueRef = pendingContinue;
			if (pendingContinue) {
				continueDismissed = false;
			}
		}
	});

	const continueReason = $derived(pendingContinue ? agenticPendingContinueReason(message.convId) : null);

	// The run looked stuck and the model was told to change approach (run
	// state levels 1-2): said here, so the person sees why it turned.
	const stuckNotice = $derived(
		isStreaming && isLastAssistantMessage ? agenticStuckNotice(message.convId) : null
	);

	function handleContinue(shouldContinue: boolean) {
		continueDismissed = true;
		agenticResolveContinue(message.convId, shouldContinue);
	}

	// ask_user questions are shown with the composer (ChatFormQuestion.svelte),
	// for this chat's own flow and for a background task alike.

	const sections = $derived(deriveAgenticSections(message, toolMessages, [], isStreaming));

	// Parse tool results with images
	const sectionsParsed = $derived(
		sections.map((section) => ({
			...section,
			parsedLines: section.toolResult
				? parseToolResultWithImages(section.toolResult, section.toolResultExtras || message?.extra)
				: ([] as ToolResultLine[])
		}))
	);

	// Every file this message produced, de-duplicated, in the order created.
	//
	// Collected across ALL sections because the per-call button lives inside the
	// tool block, which is collapsible and scrolls away the moment the model
	// writes its closing prose — so for a message whose entire point was
	// producing a file, the one control the user wants is the one they have to
	// go hunting for. This surfaces the same downloads at the end of the turn,
	// where the deliverable actually is.
	//
	// Images are the exception: a picture a tool made (generate_image, a
	// run_python chart) is the answer itself, so it is drawn here, not left as
	// a download chip with the picture folded away inside the tool block.
	const createdImages = $derived.by(() => {
		const seen = new Set<string>();
		const images: ToolResultResourceLine[] = [];
		for (const section of sectionsParsed) {
			for (const line of section.parsedLines) {
				if (line.resource && resourceKind(line.resource.mimeType) === 'image' && !seen.has(line.resource.path)) {
					seen.add(line.resource.path);
					images.push(line.resource);
				}
			}
		}
		return images;
	});

	const createdFiles = $derived.by(() => {
		const seen = new Set<string>(createdImages.map((r) => r.path));
		const files: string[] = [];

		for (const section of sectionsParsed) {
			for (const line of section.parsedLines) {
				if (line.filePath && !seen.has(line.filePath)) {
					seen.add(line.filePath);
					files.push(line.filePath);
				}
			}
		}

		return files;
	});

	// Group flat sections into agentic turns
	// A new turn starts when a non-tool section follows a tool section
	const turnGroups = $derived.by(() => {
		const turns: { sections: (typeof sectionsParsed)[number][]; flatIndices: number[] }[] = [];
		let currentTurn: (typeof sectionsParsed)[number][] = [];
		let currentIndices: number[] = [];
		let prevWasTool = false;

		for (let i = 0; i < sectionsParsed.length; i++) {
			const section = sectionsParsed[i];
			const isTool =
				section.type === AgenticSectionType.TOOL_CALL ||
				section.type === AgenticSectionType.TOOL_CALL_PENDING ||
				section.type === AgenticSectionType.TOOL_CALL_STREAMING;

			if (!isTool && prevWasTool && currentTurn.length > 0) {
				turns.push({ sections: currentTurn, flatIndices: currentIndices });
				currentTurn = [];
				currentIndices = [];
			}

			currentTurn.push(section);
			currentIndices.push(i);
			prevWasTool = isTool;
		}

		if (currentTurn.length > 0) {
			turns.push({ sections: currentTurn, flatIndices: currentIndices });
		}

		return turns;
	});

	/**
	 * A call with no result yet is either still being written by the model or
	 * running. Its arguments tell which: until they parse, the model is still
	 * writing them, and a big one (a whole artifact page) can take minutes, so
	 * the card says how much has arrived rather than "executing".
	 */
	function pendingSubtitle(args: string | undefined): string {
		if (!args) return 'writing...';
		try {
			JSON.parse(args);
			return 'executing...';
		} catch {
			const kb = args.length / 1024;
			return `writing... ${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
		}
	}

	function getDefaultExpanded(section: AgenticSection): boolean {
		if (
			section.type === AgenticSectionType.TOOL_CALL_PENDING ||
			section.type === AgenticSectionType.TOOL_CALL_STREAMING
		) {
			return showToolCallInProgress;
		}

		if (section.type === AgenticSectionType.REASONING_PENDING) {
			return showThoughtInProgress;
		}

		return false;
	}

	function isExpanded(index: number, section: AgenticSection): boolean {
		if (expandedStates[index] !== undefined) {
			return expandedStates[index];
		}

		return getDefaultExpanded(section);
	}

	function toggleExpanded(index: number, section: AgenticSection) {
		const currentState = isExpanded(index, section);

		expandedStates[index] = !currentState;
	}

	function buildTurnAgenticTimings(stats: ChatMessageAgenticTurnStats): ChatMessageAgenticTimings {
		return {
			turns: 1,
			toolCallsCount: stats.toolCalls.length,
			toolsMs: stats.toolsMs,
			toolCalls: stats.toolCalls,
			llm: stats.llm
		};
	}
</script>

{#snippet renderSection(section: (typeof sectionsParsed)[number], index: number)}
	{#if section.type === AgenticSectionType.TEXT}
		<div class="agentic-text">
			<MarkdownContent
				content={section.content}
				attachments={message?.extra}
				{citations}
				onCitation={openCitation}
			/>
		</div>
	{:else if section.type === AgenticSectionType.TOOL_CALL_STREAMING}
		{@const streamingIcon = isStreaming ? Loader2 : Loader2}
		{@const streamingIconClass = isStreaming ? 'h-4 w-4 animate-spin' : 'h-4 w-4'}

		<CollapsibleContentBlock
			open={isExpanded(index, section)}
			class="my-2"
			icon={streamingIcon}
			iconClass={streamingIconClass}
			title={section.toolName || 'Tool call'}
			subtitle={isStreaming ? '' : 'incomplete'}
			{isStreaming}
			onToggle={() => toggleExpanded(index, section)}
		>
			<div class="pt-3">
				<div class="my-3 flex items-center gap-2 text-xs text-muted-foreground">
					<span>Arguments:</span>

					{#if isStreaming}
						<Loader2 class="h-3 w-3 animate-spin" />
					{/if}
				</div>
				{#if section.toolArgs}
					<SyntaxHighlightedCode
						code={formatJsonPretty(section.toolArgs)}
						language={FileTypeText.JSON}
						maxHeight="20rem"
						class="text-xs"
					/>
				{:else if isStreaming}
					<div class="rounded bg-muted/30 p-2 text-xs text-muted-foreground italic">
						Receiving arguments...
					</div>
				{:else}
					<div
						class="rounded bg-yellow-500/10 p-2 text-xs text-yellow-600 italic dark:text-yellow-400"
					>
						Response was truncated
					</div>
				{/if}
			</div>
		</CollapsibleContentBlock>
	{:else if section.type === AgenticSectionType.TOOL_CALL || section.type === AgenticSectionType.TOOL_CALL_PENDING}
		{@const isPending = section.type === AgenticSectionType.TOOL_CALL_PENDING}
		{@const toolIcon = isPending ? Loader2 : Wrench}
		{@const toolIconClass = isPending ? 'h-4 w-4 animate-spin' : 'h-4 w-4'}

		<CollapsibleContentBlock
			open={isExpanded(index, section)}
			class="my-2"
			icon={toolIcon}
			iconClass={toolIconClass}
			title={section.toolName || ''}
			subtitle={isPending ? pendingSubtitle(section.toolArgs) : undefined}
			isStreaming={isPending}
			onToggle={() => toggleExpanded(index, section)}
		>
			{#if section.toolArgs && section.toolArgs !== '{}'}
				<div class="pt-3">
					<div class="my-3 text-xs text-muted-foreground">Arguments:</div>

					<SyntaxHighlightedCode
						code={formatJsonPretty(section.toolArgs)}
						language={FileTypeText.JSON}
						maxHeight="20rem"
						class="text-xs"
					/>
				</div>
			{/if}

			<div class="pt-3">
				<div class="my-3 flex items-center gap-2 text-xs text-muted-foreground">
					<span>Result:</span>

					{#if isPending}
						<Loader2 class="h-3 w-3 animate-spin" />
					{/if}
				</div>
				{#if isPending}
					<div class="rounded bg-muted/30 p-2 text-xs text-muted-foreground italic">
						Waiting for result...
					</div>
				{:else if section.toolResult}
					{@const resourcePaths = new Set(section.parsedLines.filter(l => l.resource).map(l => l.resource!.path))}
					{@const filePaths = [...new Set(section.parsedLines.filter(l => l.filePath && !resourcePaths.has(l.filePath)).map(l => l.filePath!))]}
					{#if filePaths.length > 0}
						<div class="mb-2 flex flex-wrap gap-2">
							{#each filePaths as fp (fp)}
								<button
									onclick={() => handleDownload(fp)}
									class="inline-flex items-center gap-1.5 rounded bg-orange-500/10 px-2.5 py-1.5 text-xs font-medium text-orange-400 hover:bg-orange-500/20 transition-colors"
								>
									<Download class="h-3.5 w-3.5" />
									Download {fp.split('/').pop() || fp}
								</button>
							{/each}
						</div>
					{/if}
					<div class="overflow-auto rounded-lg border border-border bg-muted p-4">
						{#each section.parsedLines as line, i (i)}
							{#if line.resource}
								<ToolResultResource resource={line.resource} onDownload={handleDownload} />
							{:else if line.artifact}
								<!-- Shown as a card below the block; the line itself is plumbing. -->
							{:else if line.notebook}
								<NotebookWriteChip
									projectId={line.notebook.projectId}
									page={line.notebook.page}
									undo={line.notebook.undo}
								/>
							{:else if line.memory}
								<MemorySavedChip
									id={line.memory.id}
									text={line.memory.text}
									fromWeb={line.memory.fromWeb}
									projectId={line.memory.projectId}
								/>
							{:else}
								<div class="font-mono text-xs leading-relaxed whitespace-pre-wrap">
									{line.text}
								</div>
							{/if}
							{#if line.image}
								<img
									src={line.image.base64Url}
									alt={line.image.name}
									class="mt-2 mb-2 h-auto max-w-full rounded-lg"
									loading="lazy"
								/>
							{/if}
						{/each}
					</div>
				{:else}
					<div class="rounded bg-muted/30 p-2 text-xs text-muted-foreground italic">No output</div>
				{/if}
			</div>
		</CollapsibleContentBlock>
		<!-- Artifacts the call made or changed (artifacts plan §10): outside the
		     collapsed block, so the person sees them without opening it. -->
		{#each section.parsedLines.filter((l) => l.artifact) as line, i (i)}
			<ArtifactCard conversationId={message.convId ?? null} id={line.artifact!.id} revision={line.artifact!.revision} />
		{/each}
	{:else if section.type === AgenticSectionType.REASONING}
		{@const reasoningSubtitle = section.wasInterrupted
			? hasReasoningError
				? 'Error'
				: 'Cancelled'
			: isStreaming
				? ''
				: undefined}

		<CollapsibleContentBlock
			open={isExpanded(index, section)}
			class="my-2"
			icon={Brain}
			title="Reasoning"
			subtitle={reasoningSubtitle}
			rawContent={section.content}
			onToggle={() => toggleExpanded(index, section)}
		>
			<div class="pt-3">
				<div class="text-xs leading-relaxed break-words whitespace-pre-wrap">
					{section.content}
				</div>
			</div>
		</CollapsibleContentBlock>
	{:else if section.type === AgenticSectionType.REASONING_PENDING}
		{@const reasoningTitle = isStreaming ? 'Reasoning...' : 'Reasoning'}
		{@const reasoningSubtitle = isStreaming ? '' : hasReasoningError ? 'Error' : 'Cancelled'}

		<CollapsibleContentBlock
			open={isExpanded(index, section)}
			class="my-2"
			icon={Brain}
			title={reasoningTitle}
			subtitle={reasoningSubtitle}
			rawContent={section.content}
			{isStreaming}
			onToggle={() => toggleExpanded(index, section)}
		>
			<div class="pt-3">
				<div class="text-xs leading-relaxed break-words whitespace-pre-wrap">
					{section.content}
				</div>
			</div>
		</CollapsibleContentBlock>
	{/if}
{/snippet}

<div class="agentic-content">
	{#if highlightTurns && turnGroups.length > 1}
		{#each turnGroups as turn, turnIndex (turnIndex)}
			{@const turnStats = message?.timings?.agentic?.perTurn?.[turnIndex]}
			<div class="agentic-turn my-2 hover:bg-muted/80 dark:hover:bg-muted/30">
				<span class="agentic-turn-label">Turn {turnIndex + 1}</span>
				{#each turn.sections as section, sIdx (turn.flatIndices[sIdx])}
					{@render renderSection(section, turn.flatIndices[sIdx])}
				{/each}
				{#if turnStats}
					<div class="turn-stats">
						<ChatMessageStatistics
							promptTokens={turnStats.llm.prompt_n}
							promptMs={turnStats.llm.prompt_ms}
							predictedTokens={turnStats.llm.predicted_n}
							predictedMs={turnStats.llm.predicted_ms}
							agenticTimings={turnStats.toolCalls.length > 0
								? buildTurnAgenticTimings(turnStats)
								: undefined}
							initialView={ChatMessageStatsView.GENERATION}
							hideSummary
						/>
					</div>
				{/if}
			</div>
		{/each}
	{:else}
		{#each sectionsParsed as section, index (index)}
			{@render renderSection(section, index)}
		{/each}
	{/if}

	<!-- Deliverables produced by this message, repeated here at the end of the
	     turn. The same buttons still appear inside each tool block; this is the
	     copy that is still on screen once the model has finished writing. -->
	{#each createdImages as image (image.path)}
		<ToolResultResource resource={image} onDownload={handleDownload} />
	{/each}

	{#if createdFiles.length > 0}
		<div class="mt-1 flex flex-wrap items-center gap-2">
			<span class="text-xs text-muted-foreground">
				{createdFiles.length === 1 ? 'File created:' : 'Files created:'}
			</span>
			{#each createdFiles as fp (fp)}
				<button
					onclick={() => handleDownload(fp)}
					class="inline-flex items-center gap-1.5 rounded bg-orange-500/10 px-2.5 py-1.5 text-xs font-medium text-orange-400 transition-colors hover:bg-orange-500/20"
				>
					<Download class="h-3.5 w-3.5" />
					Download {fp.split('/').pop() || fp}
				</button>
			{/each}
		</div>
	{/if}

	{#if pendingPermission && !permissionDismissed}
		<ChatMessageActionCardPermissionRequest
			toolName={pendingPermission.toolName}
			serverLabel={pendingPermission.serverLabel}
			args={pendingPermission.args}
			onDecision={handlePermission}
		/>
	{/if}

	{#if stuckNotice && !(pendingContinue && !continueDismissed)}
		<p class="text-xs text-muted-foreground" data-testid="stuck-notice">
			Looked stuck: {stuckNotice} Asked the model to change approach.
		</p>
	{/if}

	{#if pendingContinue && !continueDismissed}
		<ChatMessageActionCardContinueRequest
			onDecision={handleContinue}
			stuckSummary={continueReason?.kind === 'stuck' ? continueReason.summary : null}
		/>
	{/if}
</div>

<style>
	.agentic-content {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		width: 100%;
		max-width: 48rem;
	}

	.agentic-text {
		width: 100%;
	}

	.agentic-turn {
		position: relative;
		border: 1.5px dashed var(--muted-foreground);
		border-radius: 0.75rem;
		padding: 1rem;
		transition: background 0.1s;
	}

	.agentic-turn-label {
		position: absolute;
		top: -1rem;
		left: 0.75rem;
		padding: 0 0.375rem;
		background: var(--background);
		font-size: 0.7rem;
		font-weight: 500;
		color: var(--muted-foreground);
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	.turn-stats {
		margin-top: 0.75rem;
		padding-top: 0.5rem;
		border-top: 1px solid hsl(var(--muted) / 0.5);
	}
</style>
