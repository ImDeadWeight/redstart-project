<script lang="ts">
	/**
	 * The workspace pane: a docked box to the right of the chat, with tabs
	 * (workspace-pane store). Wide screens dock it and drag its left edge to
	 * resize; a narrow screen shows it as a full-screen sheet, as the artifact
	 * panel was.
	 */
	import {
		BookOpen,
		ChevronLeft,
		ChevronRight,
		FileCode2,
		FolderOpen,
		GitBranch,
		MessagesSquare,
		NotebookPen,
		PanelRightClose,
		X
	} from '@lucide/svelte';
	import { ArtifactViewer } from '$lib/components/app/artifacts';
	import DialogConfirmation from '$lib/components/app/dialogs/DialogConfirmation.svelte';
	import ProjectNotebook from '$lib/components/app/projects/ProjectNotebook.svelte';
	import WorkspaceBranches from './WorkspaceBranches.svelte';
	import WorkspaceSources from './WorkspaceSources.svelte';
	import WorkspaceFiles from './WorkspaceFiles.svelte';
	import WorkspaceSideChat from './WorkspaceSideChat.svelte';
	import { conversationsStore } from '$lib/stores/conversations.svelte';
	import { sourcesOnPath } from '$lib/utils/citations';
	import { artifactPanelStore } from '$lib/stores/artifact-panel.svelte';
	import {
		workspacePaneStore,
		clampPaneWidth,
		type WorkspacePaneTab
	} from '$lib/stores/workspace-pane.svelte';
	import { isMobile } from '$lib/stores/viewport.svelte';

	interface Props {
		/** The chat on screen, or null on a new chat. */
		conversationId: string | null;
		projectId: string | null;
		/** The artifact open for this chat, if any. */
		artifact: { id: string; conversationId: string | null } | null;
	}

	let { conversationId, projectId, artifact }: Props = $props();

	interface TabDef {
		id: WorkspacePaneTab;
		label: string;
		icon: typeof GitBranch;
		closable?: boolean;
	}

	// Sources only once the chat has searched, so the tab means something.
	let hasSources = $derived(
		!!conversationId && sourcesOnPath(conversationsStore.activeMessages).length > 0
	);

	let tabs = $derived.by(() => {
		const out: TabDef[] = [];
		if (artifact) out.push({ id: 'artifact', label: 'Artifact', icon: FileCode2, closable: true });
		if (hasSources) out.push({ id: 'sources', label: 'Sources', icon: BookOpen });
		if (conversationId) {
			out.push({ id: 'files', label: 'Files', icon: FolderOpen });
			out.push({ id: 'branches', label: 'Branches', icon: GitBranch });
			out.push({ id: 'side', label: 'Side chat', icon: MessagesSquare });
		}
		if (projectId) out.push({ id: 'notebook', label: 'Notebook', icon: NotebookPen });
		return out;
	});

	// The chosen tab, or the first there is when it does not apply here (the
	// Notebook of a chat outside any project, an artifact since closed).
	let active = $derived(
		tabs.find((t) => t.id === workspacePaneStore.tab)?.id ?? tabs[0]?.id ?? null
	);

	function closeTab(id: WorkspacePaneTab) {
		artifactPanelStore.whenSaved(() => {
			if (id === 'artifact') artifactPanelStore.close();
			if (tabs.length <= 1) workspacePaneStore.close();
		});
	}

	function closePane() {
		// The artifact goes too: an open artifact tells the model the person is
		// looking at it, which stops being true once the pane is shut.
		artifactPanelStore.whenSaved(() => {
			artifactPanelStore.close();
			workspacePaneStore.close();
		});
	}

	// --- Resize: drag the left edge, arrow keys on it, double-click resets.
	let startX = 0;
	let startW = 0;

	function onPointerDown(e: PointerEvent) {
		if (isMobile.current) return;
		e.preventDefault();
		const handle = e.currentTarget as HTMLElement;
		handle.setPointerCapture(e.pointerId);
		startX = e.clientX;
		startW = workspacePaneStore.width;
		workspacePaneStore.isResizing = true;
		const move = (ev: PointerEvent) =>
			workspacePaneStore.setWidth(startW + (startX - ev.clientX), false);
		const up = () => {
			workspacePaneStore.isResizing = false;
			workspacePaneStore.setWidth(workspacePaneStore.width);
			handle.removeEventListener('pointermove', move);
			handle.removeEventListener('pointerup', up);
			handle.removeEventListener('pointercancel', up);
		};
		handle.addEventListener('pointermove', move);
		handle.addEventListener('pointerup', up);
		handle.addEventListener('pointercancel', up);
	}

	function onHandleKey(e: KeyboardEvent) {
		const step = e.shiftKey ? 64 : 16;
		if (e.key === 'ArrowLeft') workspacePaneStore.setWidth(workspacePaneStore.width + step);
		else if (e.key === 'ArrowRight') workspacePaneStore.setWidth(workspacePaneStore.width - step);
		else return;
		e.preventDefault();
	}

	function onTabKey(e: KeyboardEvent, i: number) {
		if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
		e.preventDefault();
		const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
		workspacePaneStore.setTab(next.id);
		document.getElementById(`pane-tab-${next.id}`)?.focus();
	}

	// --- Tab strip scrolling: when the tabs do not fit, arrows and faded edges
	// show there is more; the wheel scrolls sideways; the chosen tab is kept in view.
	let strip = $state<HTMLDivElement | null>(null);
	let canLeft = $state(false);
	let canRight = $state(false);

	function measureStrip() {
		if (!strip) return;
		canLeft = strip.scrollLeft > 1;
		canRight = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
	}

	function scrollStrip(dir: -1 | 1) {
		strip?.scrollBy({ left: dir * Math.max(120, strip.clientWidth * 0.6), behavior: 'smooth' });
	}

	// Scroll the strip just enough to show a tab clear of the faded edges; the
	// first and last tabs go right to their end so no arrow is left pointing at nothing.
	function revealTab(id: WorkspacePaneTab) {
		const tab = document.getElementById(`pane-tab-${id}`)?.parentElement;
		if (!strip || !tab) return;
		const i = tabs.findIndex((t) => t.id === id);
		const box = strip.getBoundingClientRect();
		const r = tab.getBoundingClientRect();
		const left = r.left - box.left + strip.scrollLeft;
		const right = left + r.width;
		const edge = 24;
		if (i === 0) strip.scrollLeft = 0;
		else if (i === tabs.length - 1) strip.scrollLeft = strip.scrollWidth;
		else if (left - edge < strip.scrollLeft) strip.scrollLeft = left - edge;
		else if (right + edge > strip.scrollLeft + strip.clientWidth)
			strip.scrollLeft = right + edge - strip.clientWidth;
	}

	function onStripWheel(e: WheelEvent) {
		if (!strip || strip.scrollWidth <= strip.clientWidth) return;
		if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
		e.preventDefault();
		strip.scrollLeft += e.deltaY;
	}

	$effect(() => {
		const el = strip;
		if (!el) return;
		const ro = new ResizeObserver(measureStrip);
		ro.observe(el);
		for (const child of el.children) ro.observe(child);
		measureStrip();
		return () => ro.disconnect();
	});

	$effect(() => {
		// Re-measure and reveal the chosen tab when the tabs or the choice change.
		void tabs.length;
		const id = active;
		requestAnimationFrame(() => {
			if (id) revealTab(id);
			measureStrip();
		});
	});

	// Keep the width inside the window when it shrinks.
	let innerWidth = $state(0);
	let width = $derived(
		innerWidth ? clampPaneWidth(workspacePaneStore.width, innerWidth) : workspacePaneStore.width
	);
</script>

<svelte:window bind:innerWidth />

<aside
	data-slot="workspace-pane"
	class="fixed inset-0 top-[var(--twig-top-band,0px)] z-50 flex flex-col bg-background md:relative md:inset-auto md:top-auto md:z-auto md:h-full md:shrink-0 md:border-l md:border-border"
	style={isMobile.current ? undefined : `width: ${width}px`}
	aria-label="Workspace"
>
	{#if !isMobile.current}
		<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label="Resize the workspace pane"
			aria-valuenow={width}
			tabindex="0"
			data-slot="workspace-pane-resize"
			class="absolute inset-y-0 -left-1 z-20 w-2 cursor-ew-resize touch-none outline-none select-none
				after:absolute after:inset-y-0 after:left-[3px] after:w-0.5 after:transition-colors
				hover:after:bg-primary/40 focus-visible:after:bg-primary
				{workspacePaneStore.isResizing ? 'after:bg-primary' : ''}"
			onpointerdown={onPointerDown}
			onkeydown={onHandleKey}
			ondblclick={() => workspacePaneStore.resetWidth()}
		></div>
	{/if}

	<!-- Tab strip: boxed tabs that sit on the strip's bottom border, the
	     active one opening into the content below. -->
	<div class="flex h-10 shrink-0 items-end border-b border-border bg-sidebar pl-1">
		{#if canLeft}
			<button
				type="button"
				tabindex="-1"
				class="mb-1.5 shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
				aria-label="Scroll tabs left"
				onclick={() => scrollStrip(-1)}
			>
				<ChevronLeft class="h-3.5 w-3.5" />
			</button>
		{/if}
		<div
			bind:this={strip}
			role="tablist"
			aria-label="Workspace views"
			class="pane-tab-strip flex min-w-0 flex-1 items-end gap-0.5 overflow-x-auto overscroll-x-contain"
			class:fade-left={canLeft}
			class:fade-right={canRight}
			onscroll={measureStrip}
			onwheel={onStripWheel}
		>
			{#each tabs as tab, i (tab.id)}
				{@const selected = tab.id === active}
				<div
					class="group/tab -mb-px flex h-9 shrink-0 items-center gap-1 rounded-t-md border border-b-0 pr-1 pl-2.5 text-xs transition-colors
						{selected
						? 'border-border bg-background text-foreground'
						: 'border-transparent text-muted-foreground hover:bg-background/50 hover:text-foreground'}"
				>
					<button
						type="button"
						role="tab"
						id="pane-tab-{tab.id}"
						aria-selected={selected}
						aria-controls="pane-panel"
						tabindex={selected ? 0 : -1}
						class="flex items-center gap-1.5 py-1 pr-1 font-medium outline-none focus-visible:underline"
						onclick={() => workspacePaneStore.setTab(tab.id)}
						onkeydown={(e) => onTabKey(e, i)}
					>
						<tab.icon class="h-3.5 w-3.5 {selected ? 'text-primary' : ''}" />
						{tab.label}
					</button>
					{#if tab.closable}
						<button
							type="button"
							class="rounded p-0.5 opacity-60 hover:bg-accent hover:opacity-100"
							aria-label="Close {tab.label}"
							title="Close {tab.label}"
							onclick={() => closeTab(tab.id)}
						>
							<X class="h-3 w-3" />
						</button>
					{/if}
				</div>
			{/each}
		</div>
		{#if canRight}
			<button
				type="button"
				tabindex="-1"
				class="mb-1.5 shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
				aria-label="Scroll tabs right"
				onclick={() => scrollStrip(1)}
			>
				<ChevronRight class="h-3.5 w-3.5" />
			</button>
		{/if}
		<button
			type="button"
			class="mr-1.5 mb-1.5 ml-1 shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
			aria-label="Close the workspace pane"
			title="Close the pane (Ctrl+\)"
			onclick={closePane}
		>
			<PanelRightClose class="h-4 w-4" />
		</button>
	</div>

	<div
		id="pane-panel"
		role="tabpanel"
		aria-labelledby={active ? `pane-tab-${active}` : undefined}
		class="min-h-0 flex-1 overflow-hidden"
	>
		<!-- The artifact stays mounted while another tab is shown, so its code
		     editor keeps unsaved edits (and the page its state). -->
		{#if artifact}
			<div class="h-full {active === 'artifact' ? '' : 'hidden'}">
				{#key artifact.id}
					<ArtifactViewer id={artifact.id} conversationId={artifact.conversationId} mode="panel" />
				{/key}
			</div>
		{/if}
		{#if active === 'artifact' && artifact}
			<!-- The viewer above. -->
		{:else if active === 'sources' && conversationId}
			<WorkspaceSources {conversationId} />
		{:else if active === 'files' && conversationId}
			{#key conversationId}<WorkspaceFiles {conversationId} />{/key}
		{:else if active === 'branches' && conversationId}
			<WorkspaceBranches {conversationId} />
		{:else if active === 'side' && conversationId}
			{#key conversationId}<WorkspaceSideChat {conversationId} {projectId} />{/key}
		{:else if active === 'notebook' && projectId}
			<div class="h-full overflow-y-auto p-4">
				{#key projectId}<ProjectNotebook {projectId} />{/key}
			</div>
		{:else}
			<div
				class="flex h-full flex-col items-center justify-center gap-2 p-8 text-center text-sm text-muted-foreground"
			>
				<GitBranch class="h-5 w-5" />
				<p>
					Start a chat and its sources, files, branches, side chats, artifacts and project notebook
					show here.
				</p>
			</div>
		{/if}
	</div>
</aside>

<DialogConfirmation
	open={artifactPanelStore.pendingDiscard !== null}
	title="Discard your changes?"
	description="The artifact has code edits that have not been saved."
	confirmText="Discard"
	cancelText="Keep editing"
	variant="destructive"
	onConfirm={() => artifactPanelStore.confirmDiscard()}
	onCancel={() => artifactPanelStore.cancelDiscard()}
/>

<style>
	.pane-tab-strip {
		scrollbar-width: none;
	}
	.pane-tab-strip::-webkit-scrollbar {
		display: none;
	}
	.pane-tab-strip.fade-left {
		mask-image: linear-gradient(to right, transparent, black 24px);
	}
	.pane-tab-strip.fade-right {
		mask-image: linear-gradient(to left, transparent, black 24px);
	}
	.pane-tab-strip.fade-left.fade-right {
		mask-image: linear-gradient(
			to right,
			transparent,
			black 24px,
			black calc(100% - 24px),
			transparent
		);
	}
</style>
