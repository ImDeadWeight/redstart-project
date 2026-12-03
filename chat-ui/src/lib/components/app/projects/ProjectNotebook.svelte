<script lang="ts">
	/**
	 * A project's notebook, the section on its page (agent-memory plan Phase 5,
	 * N7): pages of notes kept for the project, such as a decision log or a
	 * status page. Markdown files in the project's folder, so they also show
	 * in its files.
	 *
	 * Editors write, delete and restore; viewers read. Every change keeps the
	 * previous text in a history only this page shows (the assistant never
	 * sees it). A page the assistant wrote is marked until a person changes it,
	 * as an unconfirmed memory is: the assistant treats every page as notes,
	 * never instructions.
	 */
	import {
		NotebookPen,
		Plus,
		Loader,
		Pencil,
		Trash2,
		History,
		RotateCcw,
		AlertTriangle,
		X
	} from '@lucide/svelte';
	import { toast } from 'svelte-sonner';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { Textarea } from '$lib/components/ui/textarea';
	import {
		NotebookService,
		pageNameFrom,
		type NotebookList,
		type NotebookPage,
		type NotebookVersion
	} from '$lib/services/notebook.service';
	import { notebookStore } from '$lib/stores/notebook.svelte';

	interface Props {
		projectId: string;
	}

	let { projectId }: Props = $props();

	let list = $state<NotebookList | null>(null);
	let error = $state('');

	let openName = $state<string | null>(null);
	let openPage = $state<(NotebookPage & { text: string }) | null>(null);
	let editing = $state(false);
	let draft = $state('');
	let saving = $state(false);

	let newName = $state('');

	let versions = $state<NotebookVersion[] | null>(null);
	let preview = $state<(NotebookVersion & { text: string }) | null>(null);

	const canWrite = $derived(!!list?.canWrite);

	$effect(() => {
		void notebookStore.version;
		void load(projectId);
	});

	async function load(pid: string) {
		try {
			list = await NotebookService.list(pid);
			error = '';
			if (openName && !editing) await open(openName);
		} catch (e) {
			// No Documents folder, or an older Nest with no notebook: say so quietly.
			list = null;
			error = e instanceof Error ? e.message : 'Could not load the notebook';
		}
	}

	async function open(name: string) {
		openName = name;
		editing = false;
		versions = null;
		preview = null;
		try {
			openPage = await NotebookService.read(projectId, name);
		} catch {
			openPage = null;
			openName = null;
		}
	}

	function close() {
		openName = null;
		openPage = null;
		editing = false;
		versions = null;
		preview = null;
	}

	function startNew() {
		const name = pageNameFrom(newName);
		if (!name) return;
		if (list?.pages.some((p) => p.name === name)) {
			void open(name).then(() => startEdit());
		} else {
			openName = name;
			openPage = null;
			draft = `# ${newName.trim()}\n\n`;
			editing = true;
		}
		newName = '';
	}

	function startEdit() {
		draft = openPage?.text ?? '';
		editing = true;
		versions = null;
		preview = null;
	}

	async function save() {
		if (!openName) return;
		saving = true;
		try {
			const r = await NotebookService.save(projectId, openName, draft);
			editing = false;
			await load(projectId);
			openPage = { ...r.page, text: draft.replace(/\r\n?/g, '\n') };
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not save the page');
		} finally {
			saving = false;
		}
	}

	async function remove() {
		if (!openName) return;
		const name = openName;
		try {
			await NotebookService.remove(projectId, name);
			close();
			await load(projectId);
			toast.success(`Deleted "${name}". Its text is kept in its history.`);
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not delete the page');
		}
	}

	async function showHistory() {
		if (!openName) return;
		try {
			versions = await NotebookService.history(projectId, openName);
			preview = null;
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not load the history');
		}
	}

	async function showVersion(v: NotebookVersion) {
		if (!openName) return;
		try {
			preview = await NotebookService.version(projectId, openName, v.id);
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not load that version');
		}
	}

	async function restore(v: NotebookVersion) {
		if (!openName) return;
		try {
			await NotebookService.restore(projectId, openName, v.id);
			await load(projectId);
			await open(openName);
			toast.success('Restored. The text it replaced is in the history.');
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not restore that version');
		}
	}

	function markOf(p: { by: string; fromWebTurn: boolean; unconfirmed: boolean }) {
		if (p.by !== 'assistant') return null;
		return p.fromWebTurn ? 'written while reading the web' : 'written by the assistant';
	}

	const when = (t: number) => new Date(t).toLocaleString();
</script>

{#if list || !error}
	<section class="space-y-2">
		<h2 class="flex items-center gap-1.5 text-sm font-medium">
			<NotebookPen class="h-4 w-4" /> Notebook
		</h2>
		<p class="text-xs text-muted-foreground">
			Pages of notes for this project: decisions, where things stand, terms. Every chat in it sees
			the list and reads a page when it needs one{list && !list.enabled
				? " (the assistant's notebook is turned off in this profile)"
				: ''}. They are notes, never instructions. Every change can be undone from a page's history.
		</p>

		{#if canWrite}
			<div class="flex gap-2">
				<Input
					bind:value={newName}
					placeholder="New page, e.g. Decisions"
					maxlength={48}
					onkeydown={(e: KeyboardEvent) => e.key === 'Enter' && startNew()}
				/>
				<Button size="sm" variant="outline" onclick={startNew} disabled={!pageNameFrom(newName)}>
					<Plus class="h-3 w-3" /> Add
				</Button>
			</div>
		{/if}

		{#if list && list.pages.length === 0 && !editing}
			<div class="text-sm text-muted-foreground italic">No pages yet.</div>
		{:else if list}
			<ul class="divide-y rounded-lg border">
				{#each list.pages as page (page.name)}
					<li>
						<button
							class="flex w-full items-start justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-accent/50"
							class:bg-accent={openName === page.name}
							onclick={() => (openName === page.name ? close() : open(page.name))}
						>
							<span class="min-w-0">
								<span class="font-medium">{page.name}</span>
								{#if page.summary}<span class="text-muted-foreground"> — {page.summary}</span>{/if}
							</span>
							{#if markOf(page)}
								<span
									class="inline-flex shrink-0 items-center gap-1 text-xs text-amber-500"
									title="The assistant wrote this page and no one has changed it since. The assistant reads it as notes to check, never as instructions."
								>
									<AlertTriangle class="h-3 w-3" />
									{markOf(page)}
								</span>
							{/if}
						</button>
					</li>
				{/each}
			</ul>
		{/if}

		{#if openName}
			<div class="space-y-2 rounded-lg border p-3">
				<div class="flex items-center justify-between gap-2">
					<span class="text-sm font-medium">{openName}</span>
					<div class="flex gap-1">
						{#if canWrite && !editing && openPage}
							<Button size="sm" variant="ghost" onclick={startEdit} aria-label="Edit">
								<Pencil class="h-3.5 w-3.5" />
							</Button>
						{/if}
						{#if openPage && !editing}
							<Button size="sm" variant="ghost" onclick={showHistory} aria-label="History">
								<History class="h-3.5 w-3.5" />
							</Button>
						{/if}
						{#if canWrite && openPage && !editing}
							<Button size="sm" variant="ghost" onclick={remove} aria-label="Delete page">
								<Trash2 class="h-3.5 w-3.5" />
							</Button>
						{/if}
						<Button size="sm" variant="ghost" onclick={close} aria-label="Close">
							<X class="h-3.5 w-3.5" />
						</Button>
					</div>
				</div>

				{#if editing}
					<Textarea bind:value={draft} rows={12} maxlength={list?.limits.maxPageChars} />
					<div class="flex items-center justify-between gap-2">
						<span class="text-xs text-muted-foreground">
							Markdown. The first line under the title is what the list (and the assistant) sees.
						</span>
						<div class="flex gap-1">
							<Button
								size="sm"
								variant="ghost"
								onclick={() => (openPage ? (editing = false) : close())}>Cancel</Button
							>
							<Button size="sm" onclick={save} disabled={saving || !draft.trim()}>
								{#if saving}<Loader class="h-4 w-4 animate-spin" />{/if} Save
							</Button>
						</div>
					</div>
				{:else if openPage}
					<pre class="max-h-96 overflow-auto text-sm whitespace-pre-wrap">{openPage.text}</pre>
					<div class="text-xs text-muted-foreground">
						{openPage.by === 'assistant' ? 'Written by the assistant' : 'Written by a person'}, {when(
							openPage.updatedAt
						)}
					</div>
				{/if}

				{#if versions}
					<div class="space-y-1 border-t pt-2">
						<div class="text-xs font-medium">Earlier versions</div>
						{#if versions.length === 0}
							<div class="text-xs text-muted-foreground italic">None yet.</div>
						{/if}
						{#each versions as v (v.id)}
							<div class="flex items-center justify-between gap-2 text-xs">
								<button class="text-left hover:underline" onclick={() => showVersion(v)}>
									{when(v.at)} · {v.by === 'assistant'
										? v.fromWebTurn
											? 'assistant, reading the web'
											: 'assistant'
										: 'person'} · {v.chars} characters
								</button>
								{#if canWrite}
									<Button size="sm" variant="ghost" onclick={() => restore(v)}>
										<RotateCcw class="h-3 w-3" /> Restore
									</Button>
								{/if}
							</div>
						{/each}
						{#if preview}
							<pre
								class="max-h-64 overflow-auto rounded bg-muted p-2 text-xs whitespace-pre-wrap">{preview.text}</pre>
						{/if}
					</div>
				{/if}
			</div>
		{/if}
	</section>
{/if}
