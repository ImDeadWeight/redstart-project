<script lang="ts">
	/**
	 * The Branches tab: every branch of this chat as a tree of turns. A turn on
	 * the path the chat shows is marked; choosing one off it switches the chat
	 * to that branch (its latest reply), and choosing one on it scrolls there.
	 */
	import { GitBranch, Loader, MessageSquare, Sparkles } from '@lucide/svelte';
	import { conversationsStore } from '$lib/stores/conversations.svelte';
	import {
		buildBranchTree,
		branchLabel,
		countForks,
		type BranchNode
	} from '$lib/utils/branch-tree';
	import type { DatabaseMessage } from '$lib/types/database';

	interface Props {
		conversationId: string;
	}

	let { conversationId }: Props = $props();

	let all = $state<DatabaseMessage[] | null>(null);
	let error = $state<string | null>(null);
	let switching = $state<string | null>(null);

	// The shown path changes on every new message and branch switch; reload
	// the whole tree then (one request, the same the chat makes itself).
	let pathKey = $derived(conversationsStore.activeMessages.map((m) => m.id).join(','));
	let pathIds = $derived(new Set(conversationsStore.activeMessages.map((m) => m.id)));

	$effect(() => {
		void pathKey;
		const id = conversationId;
		let cancelled = false;
		conversationsStore
			.getConversationMessages(id)
			.then((msgs) => {
				if (!cancelled) {
					all = msgs;
					error = null;
				}
			})
			.catch((e) => {
				if (!cancelled) error = e instanceof Error ? e.message : 'Could not load the conversation.';
			});
		return () => {
			cancelled = true;
		};
	});

	let tree = $derived(all ? buildBranchTree(all, pathIds) : []);
	let forks = $derived(countForks(tree));

	async function choose(node: BranchNode) {
		if (node.onPath) {
			const el = document.querySelector(
				`[data-message-id="${CSS.escape(node.message.id)}"]`
			)?.firstElementChild;
			el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
			return;
		}
		switching = node.message.id;
		try {
			await conversationsStore.navigateToSibling(node.message.id);
		} finally {
			switching = null;
		}
	}

	function time(ts: number): string {
		return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
	}
</script>

{#snippet row(node: BranchNode)}
	{@const isUser = node.message.role === 'user'}
	<button
		type="button"
		class="group/row relative flex w-full items-start gap-2 rounded-md border px-2 py-1.5 text-left text-sm transition-colors
			{node.onPath
			? 'border-primary/40 bg-primary/10 text-foreground'
			: 'border-transparent text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground'}"
		onclick={() => choose(node)}
		title={node.onPath ? 'Scroll to this message' : 'Switch the chat to this branch'}
		data-on-path={node.onPath}
	>
		<span class="mt-0.5 shrink-0 {isUser ? '' : 'text-primary'}">
			{#if switching === node.message.id}
				<Loader class="h-3.5 w-3.5 animate-spin" />
			{:else if isUser}
				<MessageSquare class="h-3.5 w-3.5" />
			{:else}
				<Sparkles class="h-3.5 w-3.5" />
			{/if}
		</span>
		<span class="min-w-0 flex-1 truncate {isUser ? 'font-medium' : ''}"
			>{branchLabel(node.message)}</span
		>
		<span class="shrink-0 text-[11px] text-muted-foreground tabular-nums"
			>{time(node.message.timestamp)}</span
		>
	</button>
{/snippet}

{#snippet chain(node: BranchNode)}
	{@render row(node)}
	{#if node.children.length === 1}
		{@render chain(node.children[0])}
	{:else if node.children.length > 1}
		<div class="flex flex-col gap-1.5 py-1">
			{#each node.children as child, i (child.message.id)}
				<div
					class="ml-2 flex flex-col gap-0.5 border-l-2 pl-2 {child.onPath
						? 'border-primary/60'
						: 'border-border'}"
				>
					<div
						class="flex items-center gap-1 px-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase"
					>
						<GitBranch class="h-3 w-3" />
						Branch {i + 1} of {node.children.length}
						{#if child.onPath}<span class="text-primary normal-case">· showing</span>{/if}
					</div>
					{@render chain(child)}
				</div>
			{/each}
		</div>
	{/if}
{/snippet}

<div class="flex h-full min-h-0 flex-col">
	<div class="flex items-center gap-2 border-b px-3 py-2 text-xs text-muted-foreground">
		<GitBranch class="h-3.5 w-3.5" />
		{#if all}
			{forks === 0 ? 'No branches yet' : `${forks} fork${forks === 1 ? '' : 's'}`}
			<span class="ml-auto">Edit or regenerate a message to branch</span>
		{:else}
			Loading…
		{/if}
	</div>
	<div class="min-h-0 flex-1 overflow-y-auto p-2">
		{#if error}
			<p class="p-2 text-sm text-destructive">{error}</p>
		{:else if !all}
			<div class="flex justify-center p-6"><Loader class="h-4 w-4 animate-spin" /></div>
		{:else if tree.length === 0}
			<p class="p-4 text-center text-sm text-muted-foreground">Nothing in this chat yet.</p>
		{:else}
			<div class="flex flex-col gap-0.5" data-testid="branch-tree">
				{#if tree.length === 1}
					{@render chain(tree[0])}
				{:else}
					{#each tree as node (node.message.id)}{@render chain(node)}{/each}
				{/if}
			</div>
		{/if}
	</div>
</div>
