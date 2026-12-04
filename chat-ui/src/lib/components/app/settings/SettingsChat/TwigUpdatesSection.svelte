<script lang="ts">
	/**
	 * Settings → Server → Updates, inside Redstart Twig only.
	 *
	 * The shell (redstart-twig/desktop/shell/src/update.rs) checks GitHub every
	 * six hours while automatic updates are on, downloads in the background, and
	 * verifies the installer's signature. A downloaded update installs when Twig
	 * closes, or now from "Restart to update". Nothing restarts on its own.
	 *
	 * On Android (redstart-twig/android/shell/src/update.rs) the same status,
	 * but an update installs only from "Install update", which hands the APK to
	 * Android's installer: the person confirms there, every time.
	 */
	import { onMount } from 'svelte';
	import { twigPlatform, type TwigUpdatesApi, type TwigUpdateStatus } from '$lib/utils/twig';
	import { Button } from '$lib/components/ui/button';
	import { Switch } from '$lib/components/ui/switch';
	import { Label } from '$lib/components/ui/label';
	import { AlertCircle, Check, Download, Loader, RefreshCw } from '@lucide/svelte';

	let { api }: { api: TwigUpdatesApi } = $props();

	const android = twigPlatform() === 'android';

	let status = $state<TwigUpdateStatus | null>(null);
	let busy = $state(false);
	let actionError = $state('');

	onMount(() => {
		api.status().then((s) => (status = s)).catch(() => {});
		return api.onStatus((s) => (status = s));
	});

	async function run(fn: () => Promise<unknown>) {
		busy = true;
		actionError = '';
		try {
			const s = await fn();
			if (s && typeof s === 'object') status = s as TwigUpdateStatus;
		} catch (err) {
			// The shell's error codes ("install-not-allowed: …") are for code.
			actionError = (err instanceof Error ? err.message : String(err)).replace(/^[a-z-]+: /, '');
		} finally {
			busy = false;
		}
	}

	const checkedAt = $derived(status?.checkedAt ? new Date(status.checkedAt).toLocaleString() : null);
</script>

<div class="space-y-4 border-t border-border/40 pt-6">
	<div>
		<h4 class="text-sm font-medium">Updates</h4>
		<p class="text-xs text-muted-foreground">
			{#if android}
				Redstart Twig {status?.current ?? ''}. Updates download in the background; Android asks you
				to confirm each install.
			{:else}
				Redstart Twig {status?.current ?? ''}. Updates download in the background and install when
				you close Twig.
			{/if}
		</p>
	</div>

	{#if status && !status.supported}
		<p class="text-xs text-muted-foreground">
			This build does not update itself (a development {android ? 'build' : 'run'}).
		</p>
	{:else if status}
		<div class="flex items-center gap-2">
			<Switch
				id="twig-auto-update"
				checked={status.auto}
				disabled={busy}
				onCheckedChange={(on) => run(() => api.setAuto(on))}
			/>
			<Label for="twig-auto-update" class="text-sm">Check for updates automatically</Label>
		</div>

		{#if status.state === 'checking'}
			<p class="flex items-center gap-1.5 text-sm text-muted-foreground">
				<Loader class="h-4 w-4 animate-spin" /> Checking…
			</p>
		{:else if status.state === 'downloading'}
			<p class="flex items-center gap-1.5 text-sm text-muted-foreground">
				<Loader class="h-4 w-4 animate-spin" /> Downloading {status.version}…
			</p>
		{:else if status.state === 'ready'}
			<p class="flex items-center gap-1.5 text-sm">
				<Check class="h-4 w-4 shrink-0 text-green-600 dark:text-green-400" />
				{#if android}
					Version {status.version} is ready to install.
				{:else}
					Version {status.version} is ready. It installs when you close Twig.
				{/if}
			</p>
		{:else if status.state === 'error'}
			<p class="flex items-start gap-1.5 text-sm text-destructive">
				<AlertCircle class="mt-0.5 h-4 w-4 shrink-0" />
				<span class="break-words">The last check failed: {status.error}</span>
			</p>
		{:else if checkedAt}
			<p class="text-xs text-muted-foreground">Up to date. Last checked {checkedAt}.</p>
		{/if}

		{#if actionError}
			<p class="flex items-center gap-1.5 text-sm text-destructive">
				<AlertCircle class="h-4 w-4" />
				{actionError}
			</p>
		{/if}

		<div class="flex gap-2">
			{#if status.state === 'ready'}
				<Button size="sm" onclick={() => run(() => api.install())} disabled={busy}>
					<Download class="h-3.5 w-3.5" />
					{android ? 'Install update' : 'Restart to update'}
				</Button>
			{:else}
				<Button
					variant="outline"
					size="sm"
					onclick={() => run(() => api.checkNow())}
					disabled={busy || status.state === 'checking' || status.state === 'downloading'}
				>
					<RefreshCw class="h-3.5 w-3.5" /> Check now
				</Button>
			{/if}
		</div>
	{/if}
</div>
