<script lang="ts">
	/**
	 * The Side chat tab: a quick question beside this chat that does not land
	 * in it. It is a conversation of its own (sideChatOf = this chat), in the
	 * same project, run on the server like a plain Send.
	 *
	 * The run is followed here, with its own event stream, rather than through
	 * the tasks store: that store follows one run, the main chat's, and a side
	 * question must not take it over. A run that stops to ask the person
	 * something (an approval, a question) is answered in the side chat opened
	 * in full; this tab says so.
	 */
	import { onDestroy } from 'svelte';
	import { ArrowUp, ExternalLink, Loader, MessagesSquare, Plus } from '@lucide/svelte';
	import { MarkdownContent } from '$lib/components/app';
	import { DatabaseService } from '$lib/services/database.service';
	import {
		TaskService,
		TERMINAL_TASK_STATES,
		type TaskEvent,
		type TaskStatus
	} from '$lib/services/task.service';
	import { RouterService } from '$lib/services/router.service';
	import { conversationsStore } from '$lib/stores/conversations.svelte';
	import { serverRunsOn, taskGeneration } from '$lib/stores/tasks.svelte';
	import { filterByLeafNodeId } from '$lib/utils/branching';
	import type { DatabaseConversation, DatabaseMessage } from '$lib/types/database';

	interface Props {
		conversationId: string;
		projectId: string | null;
	}

	let { conversationId, projectId }: Props = $props();

	const CONTEXT_TURNS = 6;
	const CONTEXT_CHARS = 4000;

	// The newest side chat of this chat, from the conversation list.
	let sideChats = $derived(
		conversationsStore.conversations
			.filter((c) => c.sideChatOf === conversationId)
			.sort((a, b) => b.lastModified - a.lastModified)
	);
	let chosenId = $state<string | null>(null);
	let sideId = $derived(
		chosenId && sideChats.some((c) => c.id === chosenId) ? chosenId : (sideChats[0]?.id ?? null)
	);

	let messages = $state<DatabaseMessage[]>([]);
	let draft = $state('');
	let includeContext = $state(true);
	let status = $state<TaskStatus | null>(null);
	let live = $state('');
	let error = $state<string | null>(null);
	let busy = $derived(!!status && !TERMINAL_TASK_STATES.includes(status));
	let controller: AbortController | null = null;
	let scroller = $state<HTMLDivElement>();

	async function reload(id: string) {
		const conv = (await DatabaseService.getConversation(id)) as DatabaseConversation | undefined;
		const all = conv?.messages ?? [];
		const leaf = conv?.currNode || all.at(-1)?.id;
		messages = leaf ? [...filterByLeafNodeId(all, leaf, false)] : [];
		queueMicrotask(() => scroller?.scrollTo({ top: scroller.scrollHeight }));
	}

	$effect(() => {
		const id = sideId;
		messages = [];
		live = '';
		if (id) void reload(id).catch(() => {});
	});

	let shown = $derived(
		messages.filter(
			(m) => (m.role === 'user' || m.role === 'assistant') && (m.content ?? '').trim().length > 0
		)
	);

	/** The last turns of this chat as plain text, quoted into the first question. */
	function contextOf(): string {
		const turns = conversationsStore.activeMessages
			.filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content?.trim())
			.slice(-CONTEXT_TURNS)
			.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.trim()}`);
		let text = turns.join('\n\n');
		if (text.length > CONTEXT_CHARS) text = '…' + text.slice(-CONTEXT_CHARS);
		const title = conversationsStore.activeConversation?.name ?? 'the main chat';
		return `For context, the end of another chat ("${title}"):\n\n<<<\n${text}\n>>>\n\n`;
	}

	async function newSideChat(): Promise<string> {
		const parentName = conversationsStore.activeConversation?.name ?? 'chat';
		const conv = await DatabaseService.createConversation(`Side: ${parentName}`, { projectId });
		await DatabaseService.updateConversation(conv.id, { sideChatOf: conversationId });
		await DatabaseService.createRootMessage(conv.id);
		await conversationsStore.loadConversations();
		chosenId = conv.id;
		return conv.id;
	}

	async function send() {
		const question = draft.trim();
		if (!question || busy) return;
		error = null;
		try {
			const id = sideId ?? (await newSideChat());
			const first = shown.length === 0;
			const text = first && includeContext ? contextOf() + question : question;
			draft = '';
			// Show the question at once; the stored one replaces it on reload.
			messages = [
				...messages,
				{
					id: 'pending',
					convId: id,
					role: 'user',
					content: text,
					type: 'text',
					timestamp: Date.now(),
					parent: null,
					children: []
				} as DatabaseMessage
			];
			status = 'queued';
			live = '';
			const task = await TaskService.start(
				id,
				text,
				taskGeneration(),
				undefined,
				undefined,
				'chat'
			);
			void follow(id, task.id);
		} catch (e) {
			status = null;
			error = e instanceof Error ? e.message : 'The side chat could not start.';
		}
	}

	async function follow(id: string, taskId: string) {
		controller?.abort();
		const c = new AbortController();
		controller = c;
		let lastSeq = 0;
		const onEvent = (e: TaskEvent) => {
			if (c.signal.aborted) return;
			if (!e.live && e.seq > lastSeq) lastSeq = e.seq;
			if (e.type === 'delta' && typeof e.content === 'string') live += e.content;
			if (e.type === 'status' && e.status) status = e.status;
			if (e.type === 'message') {
				live = '';
				void reload(id).catch(() => {});
			}
		};
		for (let attempt = 0; attempt < 6 && !c.signal.aborted; attempt++) {
			try {
				await TaskService.readEvents(taskId, lastSeq, onEvent, c.signal);
			} catch {
				if (c.signal.aborted) return;
			}
			try {
				const record = await TaskService.get(taskId);
				status = record.status;
				if (TERMINAL_TASK_STATES.includes(record.status)) {
					if (record.status === 'failed') error = record.error ?? 'The side chat stopped.';
					break;
				}
			} catch {
				break;
			}
			await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
		}
		live = '';
		if (!c.signal.aborted) await reload(id).catch(() => {});
	}

	onDestroy(() => controller?.abort());

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			void send();
		}
	}

	/** The question as typed, without the quoted context. */
	function questionOf(m: DatabaseMessage): string {
		const i = m.content.indexOf('\n>>>\n\n');
		return m.content.startsWith('For context, the end of another chat') && i >= 0
			? m.content.slice(i + 6)
			: m.content;
	}
	const hadContext = (m: DatabaseMessage) =>
		m.content.startsWith('For context, the end of another chat');
</script>

<div class="flex h-full min-h-0 flex-col">
	<div class="flex items-center gap-2 border-b px-3 py-2 text-xs text-muted-foreground">
		<MessagesSquare class="h-3.5 w-3.5" />
		<span class="truncate">A question on the side, kept out of this chat</span>
		<span class="ml-auto flex shrink-0 items-center gap-1">
			{#if sideId}
				<a
					href={RouterService.chat(sideId)}
					class="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground"
					title="Open the side chat in full"
				>
					<ExternalLink class="h-3 w-3" /> Open
				</a>
				<button
					type="button"
					class="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground disabled:opacity-50"
					onclick={() => {
						chosenId = null;
						messages = [];
						void newSideChat();
					}}
					disabled={busy}
					title="Start another side chat"
				>
					<Plus class="h-3 w-3" /> New
				</button>
			{/if}
		</span>
	</div>

	{#if sideChats.length > 1}
		<div class="flex gap-1 overflow-x-auto border-b px-2 py-1.5">
			{#each sideChats as c, i (c.id)}
				<button
					type="button"
					class="shrink-0 rounded border px-2 py-0.5 text-[11px] {c.id === sideId
						? 'border-primary/50 bg-primary/10 text-foreground'
						: 'border-border text-muted-foreground hover:text-foreground'}"
					onclick={() => (chosenId = c.id)}
					disabled={busy}
				>
					#{sideChats.length - i}
				</button>
			{/each}
		</div>
	{/if}

	<div bind:this={scroller} class="min-h-0 flex-1 overflow-y-auto p-3" data-testid="side-chat">
		{#if !shown.length && !live && !busy}
			<div class="flex flex-col items-center gap-2 p-6 text-center text-sm text-muted-foreground">
				<MessagesSquare class="h-5 w-5" />
				<p>
					Ask something on the side: look up a term, check a number, try a wording. It runs as its
					own chat, so this one stays on topic.
				</p>
			</div>
		{/if}
		<div class="flex flex-col gap-3">
			{#each shown as m (m.id)}
				{#if m.role === 'user'}
					<div
						class="ml-8 self-end rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-sm"
					>
						{#if hadContext(m)}
							<div class="mb-1 text-[11px] text-muted-foreground">
								With the end of this chat as context
							</div>
						{/if}
						<p class="whitespace-pre-wrap">{questionOf(m)}</p>
					</div>
				{:else}
					<div class="rounded-lg border bg-card/40 px-3 py-2 text-sm">
						<MarkdownContent content={m.content} class="text-sm" />
					</div>
				{/if}
			{/each}
			{#if busy}
				<div class="rounded-lg border bg-card/40 px-3 py-2 text-sm">
					{#if live}
						<MarkdownContent content={live} class="text-sm" />
					{:else if status === 'waiting_approval' || status === 'waiting_user'}
						<p class="text-muted-foreground">
							It is waiting for you. <a
								class="underline"
								href={sideId ? RouterService.chat(sideId) : '#'}>Open the side chat</a
							> to answer.
						</p>
					{:else}
						<span class="flex items-center gap-2 text-muted-foreground"
							><Loader class="h-3.5 w-3.5 animate-spin" /> Thinking…</span
						>
					{/if}
				</div>
			{/if}
			{#if error}<p class="text-sm text-destructive">{error}</p>{/if}
		</div>
	</div>

	<div class="shrink-0 border-t p-2">
		{#if !serverRunsOn()}
			<p class="p-2 text-xs text-muted-foreground">
				Side chats run on the server. Turn on Settings → Run chats on the server to use them.
			</p>
		{:else}
			{#if !shown.length}
				<label class="mb-1.5 flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
					<input type="checkbox" bind:checked={includeContext} class="h-3 w-3 rounded" />
					Give it the end of this chat as context
				</label>
			{/if}
			<div
				class="flex items-end gap-2 rounded-md border bg-background p-1.5 focus-within:border-primary/50"
			>
				<textarea
					bind:value={draft}
					onkeydown={onKeydown}
					rows="2"
					placeholder={shown.length ? 'Ask a follow-up…' : 'Ask on the side…'}
					class="max-h-40 min-h-[2.5rem] flex-1 resize-none border-0 bg-transparent px-1.5 py-1 text-sm shadow-none outline-none focus:ring-0 focus:outline-none"
					aria-label="Side chat message"></textarea>
				<button
					type="button"
					class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground disabled:opacity-40"
					onclick={send}
					disabled={busy || !draft.trim()}
					aria-label="Send"
				>
					<ArrowUp class="h-4 w-4" />
				</button>
			</div>
		{/if}
	</div>
</div>
