<script lang="ts">
	/**
	 * One artifact file in a CodeMirror editor. CodeMirror is imported only when
	 * this mounts, so the chat's own bundle does not carry it.
	 *
	 * The editor owns its text; the parent hears every change (to know it is
	 * unsaved) and asks for a save with onSave (also Ctrl/Cmd+S). To reload a
	 * file, the parent re-keys this component.
	 */
	import { onMount } from 'svelte';
	import { Loader } from '@lucide/svelte';
	import { editorLanguageFor } from '$lib/utils/artifact-editing';
	import type { CodeEditorHandle } from './codemirror';

	interface Props {
		path: string;
		doc: string;
		onChange: (text: string) => void;
		onSave: () => void;
	}

	let { path, doc, onChange, onSave }: Props = $props();

	let host: HTMLDivElement;
	let handle: CodeEditorHandle | null = null;
	let loading = $state(true);
	let failed = $state('');

	onMount(() => {
		let cancelled = false;
		(async () => {
			try {
				const { createCodeEditor } = await import('./codemirror');
				if (cancelled) return;
				handle = await createCodeEditor({
					parent: host,
					doc,
					language: editorLanguageFor(path),
					label: `Editing ${path}`,
					onChange: (text) => onChange(text),
					onSave: () => onSave()
				});
				if (cancelled) {
					handle.destroy();
					handle = null;
					return;
				}
				handle.focus();
			} catch (e) {
				failed = e instanceof Error ? e.message : 'The editor did not load';
			} finally {
				loading = false;
			}
		})();
		return () => {
			cancelled = true;
			handle?.destroy();
			handle = null;
		};
	});
</script>

<div class="artifact-code-editor relative min-h-0 min-w-0 flex-1">
	<div bind:this={host} class="h-full"></div>
	{#if loading}
		<div class="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
			<Loader class="mr-2 h-4 w-4 animate-spin" /> Loading the editor…
		</div>
	{:else if failed}
		<div
			class="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-destructive"
		>
			{failed}
		</div>
	{/if}
</div>

<style>
	/* github-dark, as the read-only view's highlight.js theme. The app is dark
	   only (app.html sets .dark and nothing removes it). */
	.artifact-code-editor {
		--cm-keyword: #ff7b72;
		--cm-string: #a5d6ff;
		--cm-comment: #8b949e;
		--cm-constant: #79c0ff;
		--cm-function: #d2a8ff;
		--cm-tag: #7ee787;
		--cm-variable: #ffa657;
	}
	.artifact-code-editor :global(.cm-editor) {
		height: 100%;
	}
</style>
