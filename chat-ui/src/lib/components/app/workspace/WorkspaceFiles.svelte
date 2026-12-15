<script lang="ts">
	/**
	 * The Files tab: this chat's workspace folder (chats/<id> in the
	 * account's Documents), where attachments, run_python's output, created
	 * documents and generated pictures land. The same file-explorer API as
	 * Profile → Files, scoped to one conversation; read-only here.
	 */
	import {
		Download,
		File as FileIcon,
		FileImage,
		FileSpreadsheet,
		FileText,
		Folder,
		FolderOpen,
		Loader,
		RefreshCw
	} from '@lucide/svelte';
	import { toast } from 'svelte-sonner';
	import { FilesService, type FileEntry } from '$lib/services/files.service';
	import { conversationsStore } from '$lib/stores/conversations.svelte';
	import { downloadFile, fetchFileBlob } from '$lib/utils/agentic';
	import { formatFileSize } from '$lib/utils/formatters';

	interface Props {
		conversationId: string;
	}

	let { conversationId }: Props = $props();

	const MAX_DEPTH = 3;
	const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
	const SHEET = /\.(csv|tsv|xlsx?)$/i;
	const TEXTY = /\.(md|txt|docx?|pdf|json|py|html?)$/i;

	interface Row {
		entry: FileEntry;
		depth: number;
	}

	let rows = $state<Row[] | null>(null);
	let error = $state<string | null>(null);
	let loading = $state(false);
	let open = $state<
		Record<string, { text?: string; url?: string; truncated?: boolean; error?: string }>
	>({});

	async function walk(path: string, depth: number, out: Row[]) {
		const listing = await FilesService.list('documents', path);
		const entries = [...listing.entries].sort((a, b) =>
			a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1
		);
		for (const entry of entries) {
			out.push({ entry, depth });
			if (entry.type === 'folder' && depth < MAX_DEPTH) await walk(entry.path, depth + 1, out);
		}
	}

	async function load(id: string) {
		loading = true;
		try {
			const out: Row[] = [];
			await walk(`chats/${id}`, 0, out);
			rows = out;
			error = null;
		} catch (e) {
			// No workspace yet: nothing was attached or made in this chat.
			if ((e as { status?: number })?.status === 404 || /not found/i.test(String(e))) {
				rows = [];
				error = null;
			} else error = e instanceof Error ? e.message : 'Could not list the files.';
		} finally {
			loading = false;
		}
	}

	// Again whenever the chat gains a message: a tool may have written a file.
	let messageCount = $derived(conversationsStore.activeMessages.length);
	$effect(() => {
		void messageCount;
		void load(conversationId);
	});

	async function toggle(entry: FileEntry) {
		if (open[entry.path]) {
			if (open[entry.path].url) URL.revokeObjectURL(open[entry.path].url!);
			delete open[entry.path];
			return;
		}
		open[entry.path] = {};
		try {
			if (IMAGE.test(entry.name)) {
				open[entry.path] = { url: URL.createObjectURL(await fetchFileBlob(entry.path)) };
			} else if (entry.previewable) {
				const p = await FilesService.preview('documents', entry.path);
				open[entry.path] = { text: p.text, truncated: p.truncated };
			}
		} catch (e) {
			open[entry.path] = { error: e instanceof Error ? e.message : 'Could not preview it.' };
		}
	}

	async function download(entry: FileEntry) {
		try {
			await downloadFile(entry.path, entry.name);
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not download it.');
		}
	}

	function iconFor(e: FileEntry) {
		if (e.type === 'folder') return Folder;
		if (IMAGE.test(e.name)) return FileImage;
		if (SHEET.test(e.name)) return FileSpreadsheet;
		if (TEXTY.test(e.name)) return FileText;
		return FileIcon;
	}

	function when(iso: string): string {
		const d = new Date(iso);
		return isNaN(d.getTime())
			? ''
			: d.toLocaleString([], {
					month: 'short',
					day: 'numeric',
					hour: 'numeric',
					minute: '2-digit'
				});
	}

	let fileCount = $derived(rows?.filter((r) => r.entry.type === 'file').length ?? 0);
</script>

<div class="flex h-full min-h-0 flex-col">
	<div class="flex items-center gap-2 border-b px-3 py-2 text-xs text-muted-foreground">
		<FolderOpen class="h-3.5 w-3.5" />
		{rows ? `${fileCount} file${fileCount === 1 ? '' : 's'} in this chat` : 'Loading…'}
		<button
			type="button"
			class="ml-auto rounded p-1 hover:bg-accent hover:text-foreground"
			onclick={() => load(conversationId)}
			aria-label="Refresh"
			title="Refresh"
		>
			<RefreshCw class="h-3.5 w-3.5 {loading ? 'animate-spin' : ''}" />
		</button>
	</div>
	<div class="min-h-0 flex-1 overflow-y-auto p-2">
		{#if error}
			<p class="p-2 text-sm text-destructive">{error}</p>
		{:else if !rows}
			<div class="flex justify-center p-6"><Loader class="h-4 w-4 animate-spin" /></div>
		{:else if rows.length === 0}
			<div class="flex flex-col items-center gap-2 p-6 text-center text-sm text-muted-foreground">
				<FolderOpen class="h-5 w-5" />
				<p>
					Nothing here yet. Files you attach, and what the assistant makes in this chat (documents,
					charts, pictures), show here.
				</p>
			</div>
		{:else}
			<ul class="flex flex-col gap-0.5" data-testid="workspace-files">
				{#each rows as { entry, depth } (entry.path)}
					{@const Icon = iconFor(entry)}
					{@const preview = open[entry.path]}
					<li style="padding-left: {depth * 14}px">
						<div
							class="group/file flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm {preview
								? 'border-border bg-accent/40'
								: 'border-transparent hover:border-border hover:bg-accent/40'}"
						>
							<Icon
								class="h-4 w-4 shrink-0 {entry.type === 'folder'
									? 'text-muted-foreground'
									: 'text-primary'}"
							/>
							{#if entry.type === 'file' && (entry.previewable || IMAGE.test(entry.name))}
								<button
									type="button"
									class="min-w-0 flex-1 truncate text-left hover:underline"
									onclick={() => toggle(entry)}
									title="Preview {entry.name}">{entry.name}</button
								>
							{:else}
								<span
									class="min-w-0 flex-1 truncate {entry.type === 'folder'
										? 'text-muted-foreground'
										: ''}">{entry.name}</span
								>
							{/if}
							{#if entry.type === 'file'}
								<span class="shrink-0 text-[11px] text-muted-foreground tabular-nums"
									>{entry.size != null ? formatFileSize(entry.size) : ''}</span
								>
								<span class="shrink-0 text-[11px] text-muted-foreground"
									>{when(entry.modified)}</span
								>
								<button
									type="button"
									class="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
									onclick={() => download(entry)}
									aria-label="Download {entry.name}"
									title="Download"
								>
									<Download class="h-3.5 w-3.5" />
								</button>
							{/if}
						</div>
						{#if preview}
							<div class="mt-1 mb-2 ml-6 overflow-hidden rounded-md border bg-background">
								{#if preview.error}
									<p class="p-2 text-xs text-destructive">{preview.error}</p>
								{:else if preview.url}
									<img src={preview.url} alt={entry.name} class="max-h-72 w-full object-contain" />
								{:else if preview.text !== undefined}
									<pre
										class="max-h-64 overflow-auto p-2 text-xs whitespace-pre-wrap">{preview.text}{preview.truncated
											? '\n…'
											: ''}</pre>
								{:else}
									<div class="flex justify-center p-3"><Loader class="h-4 w-4 animate-spin" /></div>
								{/if}
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</div>
</div>
