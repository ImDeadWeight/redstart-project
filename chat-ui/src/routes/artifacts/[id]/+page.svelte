<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { ArtifactViewer } from '$lib/components/app/artifacts';
	import { ROUTES } from '$lib/constants/routes';
	import { artifactPanelStore } from '$lib/stores/artifact-panel.svelte';
	import { isArtifactWindow, twigArtifactsApi, twigWindowApi } from '$lib/utils/twig';

	let id = $derived(page.params.id ?? '');

	// In a Twig popout window: the main window passes on the agent's writes to
	// this artifact, and the viewer reloads on the store's count, as it does
	// in the panel. Close closes the window instead of going to the gallery.
	$effect(() => {
		if (!isArtifactWindow) return;
		const current = id;
		return twigArtifactsApi()?.onChanged((changed) => {
			if (changed === current) artifactPanelStore.revision++;
		});
	});

	function close() {
		if (isArtifactWindow) void twigWindowApi()?.close();
		else void goto(ROUTES.ARTIFACTS);
	}
</script>

<div class="h-full min-h-0">
	{#key id}
		<ArtifactViewer {id} mode="page" onClose={close} />
	{/key}
</div>
