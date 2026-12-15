<script lang="ts">
	/**
	 * The Sources tab: the passages knowledge search found in this chat, per
	 * reply, in the order the chat shows them. A citation chip in a reply
	 * opens this tab on its passage (workspace-pane focusSource).
	 *
	 * Read from the shown path's own tool results (utils/citations), so it is
	 * exactly what the model was given, nothing searched again.
	 */
	import { tick } from 'svelte';
	import { BookOpen, Download, FileText, FolderKanban, MessageSquare, Users } from '@lucide/svelte';
	import { toast } from 'svelte-sonner';
	import { conversationsStore } from '$lib/stores/conversations.svelte';
	import { workspacePaneStore } from '$lib/stores/workspace-pane.svelte';
	import { sourcesOnPath, passageFileName, type CitedPassage } from '$lib/utils/citations';
	import { branchLabel } from '$lib/utils/branch-tree';
	import { downloadFile } from '$lib/utils/agentic';

	interface Props {
		conversationId: string;
	}

	let { conversationId }: Props = $props();

	let replies = $derived(sourcesOnPath(conversationsStore.activeMessages));
	let total = $derived(replies.reduce((n, r) => n + r.passages.length, 0));
	let expanded = $state<Record<string, boolean>>({});
	let list = $state<HTMLDivElement>();

	const key = (messageId: string, n: number) => `${messageId}:${n}`;

	let focused = $derived(
		workspacePaneStore.focusedSource?.conversationId === conversationId
			? workspacePaneStore.focusedSource
			: null
	);

	// Scroll to the chosen passage, and open it in full.
	$effect(() => {
		const f = focused;
		if (!f) return;
		void f.seq;
		const k = key(f.messageId, f.n);
		expanded[k] = true;
		void tick().then(() => {
			list
				?.querySelector(`[data-source="${CSS.escape(k)}"]`)
				?.scrollIntoView({ behavior: 'smooth', block: 'center' });
		});
	});

	const ORIGIN = {
		own: { label: 'Your files', icon: FileText },
		shared: { label: 'Shared Documents', icon: Users },
		project: { label: 'Project files', icon: FolderKanban }
	} as const;

	async function open(p: CitedPassage) {
		try {
			await downloadFile(p.path, passageFileName(p));
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not open the file.');
		}
	}

	function goToReply(messageId: string) {
		document
			.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)
			?.firstElementChild?.scrollIntoView({ behavior: 'smooth', block: 'start' });
	}
</script>

<div class="flex h-full min-h-0 flex-col">
	<div class="flex items-center gap-2 border-b px-3 py-2 text-xs text-muted-foreground">
		<BookOpen class="h-3.5 w-3.5" />
		{#if total}
			{total} passage{total === 1 ? '' : 's'} from knowledge search
		{:else}
			No sources yet
		{/if}
	</div>
	<div bind:this={list} class="min-h-0 flex-1 overflow-y-auto p-3">
		{#if !replies.length}
			<div class="flex flex-col items-center gap-2 p-6 text-center text-sm text-muted-foreground">
				<BookOpen class="h-5 w-5" />
				<p>
					When the assistant searches your documents, the passages it read show here, and the
					numbers it cites in a reply open them.
				</p>
			</div>
		{:else}
			<div class="flex flex-col gap-4" data-testid="sources-list">
				{#each replies as reply (reply.messageId)}
					<section class="flex flex-col gap-2">
						<button
							type="button"
							class="flex items-center gap-1.5 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
							onclick={() => goToReply(reply.messageId)}
							title="Scroll to this reply"
						>
							<MessageSquare class="h-3.5 w-3.5 shrink-0" />
							<span class="truncate">
								{reply.question ? branchLabel({ content: reply.question } as never, 80) : 'Reply'}
							</span>
						</button>
						{#each reply.passages as p (p.n)}
							{@const k = key(reply.messageId, p.n)}
							{@const isFocused = focused?.messageId === reply.messageId && focused?.n === p.n}
							{@const origin = ORIGIN[p.origin]}
							<article
								data-source={k}
								class="rounded-md border bg-card/40 transition-colors {isFocused
									? 'border-primary/60 ring-1 ring-primary/40'
									: 'border-border'}"
							>
								<header class="flex items-center gap-2 border-b border-border/60 px-2.5 py-1.5">
									<span
										class="inline-flex h-5 min-w-5 items-center justify-center rounded border border-primary/40 bg-primary/10 px-1 text-[11px] font-semibold text-primary"
										>{p.n}</span
									>
									<span class="min-w-0 flex-1 truncate text-sm font-medium" title={p.path}
										>{passageFileName(p)}</span
									>
									<span class="shrink-0 text-[11px] text-muted-foreground">part {p.part}</span>
								</header>
								<div class="px-2.5 py-2">
									<p
										class="text-sm whitespace-pre-line text-foreground/90 {expanded[k]
											? ''
											: 'line-clamp-4'}"
									>
										{p.text}
									</p>
									<div class="mt-2 flex items-center gap-2 text-[11px] text-muted-foreground">
										<origin.icon class="h-3 w-3" />
										<span class="truncate" title={p.path}>{origin.label} · {p.path}</span>
										<span class="ml-auto flex shrink-0 items-center gap-1">
											<button
												type="button"
												class="rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground"
												onclick={() => (expanded[k] = !expanded[k])}
											>
												{expanded[k] ? 'Less' : 'More'}
											</button>
											{#if p.origin === 'own'}
												<button
													type="button"
													class="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground"
													onclick={() => open(p)}
													title="Download {passageFileName(p)}"
												>
													<Download class="h-3 w-3" /> File
												</button>
											{/if}
										</span>
									</div>
								</div>
							</article>
						{/each}
					</section>
				{/each}
			</div>
		{/if}
	</div>
</div>
