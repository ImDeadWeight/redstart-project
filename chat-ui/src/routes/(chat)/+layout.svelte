<script lang="ts">
	import { page } from '$app/state';
	import { PanelRightOpen } from '@lucide/svelte';
	import { ChatScreen } from '$lib/components/app';
	import { WorkspacePane } from '$lib/components/app/workspace';
	import { artifactPanelStore } from '$lib/stores/artifact-panel.svelte';
	import { conversationsStore } from '$lib/stores/conversations.svelte';
	import { workspacePaneStore } from '$lib/stores/workspace-pane.svelte';
	import { isMobile } from '$lib/stores/viewport.svelte';
	import { messageJumpStore } from '$lib/stores/message-jump.svelte';
	import { tick } from 'svelte';

	let { children } = $props();

	let conversationId = $derived(page.params.id ?? null);
	let showCenteredEmpty = $derived(!conversationId);

	// The artifact open beside this chat (artifacts plan §10), now one tab of
	// the workspace pane; a full-screen sheet on a narrow screen, below Twig
	// for Android's band for the sidebar button (--twig-top-band).
	let artifact = $derived(
		artifactPanelStore.open && artifactPanelStore.open.conversationId === conversationId
			? artifactPanelStore.open
			: null
	);

	let projectId = $derived(conversationsStore.getProjectId());

	// An artifact opening (by the person, or created by the assistant) brings
	// the pane up on its tab.
	let shownArtifact: string | null = null;
	$effect(() => {
		const id = artifact?.id ?? null;
		if (id && id !== shownArtifact) workspacePaneStore.show('artifact');
		shownArtifact = id;
	});

	// On a phone the pane is a sheet over the chat, so it only comes up for
	// an artifact, as before; the docked pane is a wide-screen layout.
	let paneShown = $derived(isMobile.current ? !!artifact : workspacePaneStore.isOpen);

	// A search hit chosen in the sidebar: once its chat is loaded, bring the
	// message into view, switching to its branch when it is on another one.
	$effect(() => {
		const id = conversationId;
		const loaded = conversationsStore.activeConversation?.id === id;
		const count = conversationsStore.activeMessages.length;
		if (!id || !loaded || !count || !messageJumpStore.pending) return;
		const jump = messageJumpStore.take(id);
		if (!jump) return;
		void (async () => {
			if (!conversationsStore.activeMessages.some((m) => m.id === jump.messageId)) {
				await conversationsStore.navigateToSibling(jump.messageId);
			}
			await tick();
			await new Promise((r) => setTimeout(r, 150));
			// A reply's later steps are drawn inside its first message: walk
			// back along the path to the message that has a place on screen.
			const path = conversationsStore.activeMessages;
			let el: HTMLElement | null = null;
			for (let i = path.findIndex((m) => m.id === jump.messageId); i >= 0 && !el; i--) {
				el = document.querySelector(`[data-message-id="${CSS.escape(path[i].id)}"]`)
					?.firstElementChild as HTMLElement | null;
			}
			if (!el) return;
			el.scrollIntoView({ behavior: 'smooth', block: 'center' });
			el.classList.remove('message-flash');
			void el.offsetWidth;
			el.classList.add('message-flash');
			setTimeout(() => el.classList.remove('message-flash'), 2200);
		})();
	});

	function onKeydown(e: KeyboardEvent) {
		if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === '\\') {
			e.preventDefault();
			if (workspacePaneStore.isOpen) {
				artifactPanelStore.whenSaved(() => {
					artifactPanelStore.close();
					workspacePaneStore.close();
				});
			} else workspacePaneStore.show();
		}
	}
</script>

<svelte:window onkeydown={onKeydown} />

<div
	class="flex h-full min-h-0 w-full {workspacePaneStore.isResizing
		? 'cursor-ew-resize select-none'
		: ''}"
>
	<div class="relative h-full min-w-0 flex-1">
		<ChatScreen {showCenteredEmpty} />
		{#if !paneShown && !isMobile.current}
			<button
				type="button"
				data-slot="workspace-pane-open"
				class="absolute top-4 right-4 z-10 flex h-9 items-center gap-1.5 rounded-md border border-border bg-background/80 px-2.5 text-xs font-medium text-muted-foreground backdrop-blur hover:bg-accent hover:text-foreground"
				onclick={() => workspacePaneStore.show()}
				title="Open the workspace pane (Ctrl+\)"
			>
				<PanelRightOpen class="h-4 w-4" />
				Workspace
			</button>
		{/if}
	</div>
	{#if paneShown}
		<WorkspacePane {conversationId} {projectId} {artifact} />
	{/if}
</div>

{@render children?.()}
