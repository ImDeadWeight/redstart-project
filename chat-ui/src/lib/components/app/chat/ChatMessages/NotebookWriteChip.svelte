<script lang="ts">
	/**
	 * A notebook page the assistant just wrote or edited (agent-memory plan
	 * N6), with Undo. Rendered from the tool's `[notebook: <project> <page>
	 * <undo>]` line: the write applied with no approval card, so seeing it and
	 * taking it back in one click is the control, as for a saved memory.
	 * Undo restores the version before this write, or deletes a page the
	 * write created; either way the replaced text stays in the page's history.
	 */
	import { NotebookPen, Undo2 } from '@lucide/svelte';
	import { toast } from 'svelte-sonner';
	import { NotebookService } from '$lib/services/notebook.service';
	import { notebookStore } from '$lib/stores/notebook.svelte';

	interface Props {
		projectId: string;
		page: string;
		undo: string;
	}

	let { projectId, page, undo }: Props = $props();
	let undone = $state(false);
	let busy = $state(false);

	async function undoWrite() {
		busy = true;
		try {
			await NotebookService.undo(projectId, page, undo);
			undone = true;
			notebookStore.changed();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not undo');
		} finally {
			busy = false;
		}
	}
</script>

<div
	class="my-1 inline-flex max-w-full flex-wrap items-center gap-2 rounded bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-400"
>
	<NotebookPen class="h-3.5 w-3.5 flex-shrink-0" />
	<span class={undone ? 'line-through opacity-60' : ''}
		>{undo === 'new' ? 'Added notebook page' : 'Changed notebook page'}: {page}</span
	>
	{#if undone}
		<span class="opacity-70">{undo === 'new' ? 'removed' : 'put back'}</span>
	{:else}
		<button
			onclick={undoWrite}
			disabled={busy}
			class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-emerald-500/20"
		>
			<Undo2 class="h-3 w-3" /> Undo
		</button>
	{/if}
</div>
