<script lang="ts">
	/**
	 * One artifact, shown (artifacts plan §10): the same component beside the
	 * chat and on the artifact's own page.
	 *
	 * THE CONTENT NEVER RUNS ON THIS ORIGIN (D9). The frame loads a view URL on
	 * the content origin, issued by Nest for this account and this revision,
	 * with `sandbox="allow-scripts allow-forms allow-modals"` and never
	 * allow-same-origin, allow-top-navigation or allow-popups. Nest's content
	 * responses add a sandbox CSP and frame-ancestors of their own. The frame
	 * cannot read the login token or call Nest; nothing here reads the frame.
	 *
	 * The token lasts an hour; the viewer asks for a new one before it ends.
	 */
	import { untrack } from 'svelte';
	import { toast } from 'svelte-sonner';
	import {
		Code, Copy, Download, Ellipsis, ExternalLink, FilePlus, History, Loader, Monitor, Pencil, RefreshCw,
		RotateCcw, Save, Share2, Smartphone, Tablet, Trash2, X
	} from '@lucide/svelte';
	import { beforeNavigate, goto } from '$app/navigation';
	import {
		ArtifactService, ArtifactSaveError, VIEWPORTS, canEditArtifact, canManageArtifact,
		type ArtifactDetail, type ArtifactRevision, type Viewport
	} from '$lib/services/artifact.service';
	import { RouterService } from '$lib/services/router.service';
	import { ROUTES } from '$lib/constants/routes';
	import { artifactPanelStore } from '$lib/stores/artifact-panel.svelte';
	import { isArtifactWindow, twigArtifactsApi } from '$lib/utils/twig';
	import ArtifactShareDialog from './ArtifactShareDialog.svelte';
	import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
	import SyntaxHighlightedCode from '$lib/components/app/content/SyntaxHighlightedCode.svelte';
	import DialogConfirmation from '$lib/components/app/dialogs/DialogConfirmation.svelte';
	import ArtifactCodeEditor from './code-editor/ArtifactCodeEditor.svelte';
	import { checkNewFilePath, isEditableFile } from '$lib/utils/artifact-editing';

	interface Props {
		id: string;
		/** The chat it is open beside, when it is in the panel. */
		conversationId?: string | null;
		/** 'panel': beside a chat; 'page': its own page, with the revision list. */
		mode?: 'panel' | 'page';
		onClose?: () => void;
	}

	let { id, conversationId = null, mode = 'panel', onClose }: Props = $props();

	let detail = $state<ArtifactDetail | null>(null);
	let error = $state('');
	let viewUrl = $state<string | null>(null);
	let viewing = $state<number | 'draft' | null>(null);
	let viewError = $state('');
	/** undefined: the default (your live draft while you hold one, else the newest). */
	let chosen = $state<number | 'draft' | undefined>(undefined);
	let viewport = $state<Viewport>('desktop');
	let paper = $state<'letter' | 'a4'>('letter');
	let revisions = $state<ArtifactRevision[]>([]);
	let showSource = $state(false);
	let sourcePath = $state<string | null>(null);
	let sourceText = $state('');
	/** Only a file's own text is coloured; "Loading…" and errors stay plain. */
	let sourceLoaded = $state(false);
	let shareOpen = $state(false);
	let renaming = $state(false);
	let titleDraft = $state('');
	let busy = $state(false);
	let frameKey = $state(0);
	let renewTimer: ReturnType<typeof setTimeout> | null = null;

	const canEdit = $derived(canEditArtifact(detail));
	const canManage = $derived(canManageArtifact(detail));
	const isDocument = $derived(detail?.kind === 'document');

	async function load() {
		error = '';
		try {
			detail = await ArtifactService.get(id);
			titleDraft = detail.title;
		} catch (e) {
			detail = null;
			error = e instanceof Error ? e.message : 'Could not open it';
			return;
		}
		await loadView();
		if (mode === 'page' || revisions.length) void loadRevisions();
	}

	async function loadView() {
		viewError = '';
		if (renewTimer) clearTimeout(renewTimer);
		if (!detail || (detail.head === 0 && !detail.draft?.mine)) {
			viewUrl = null;
			viewing = null;
			viewError = 'Nothing to show yet.';
			return;
		}
		try {
			const v = await ArtifactService.view(id, chosen === undefined ? {} : { revision: chosen });
			viewUrl = v.url;
			viewing = v.revision;
			frameKey++;
			// A new token a minute before this one ends.
			renewTimer = setTimeout(() => void loadView(), Math.max(30_000, v.expiresAt - Date.now() - 60_000));
		} catch (e) {
			viewUrl = null;
			viewError = e instanceof Error ? e.message : 'Could not show it';
		}
	}

	async function loadRevisions() {
		try {
			revisions = (await ArtifactService.revisions(id)).revisions;
		} catch {
			revisions = [];
		}
	}

	// Load on open, and again whenever the agent changes it (the panel store
	// counts those writes).
	$effect(() => {
		void id;
		void artifactPanelStore.revision;
		untrack(() => void load());
		return () => {
			if (renewTimer) clearTimeout(renewTimer);
		};
	});

	async function pick(value: string) {
		chosen = value === '' ? undefined : value === 'draft' ? 'draft' : Number(value);
		await loadView();
	}

	/** highlight.js's name for a file, from its extension; 'plaintext' for none. */
	function sourceLanguage(path: string): string {
		const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
		if (!ext || ext === 'txt') return 'plaintext';
		return ext;
	}

	async function openSource(path: string) {
		sourcePath = path;
		sourceText = 'Loading…';
		sourceLoaded = false;
		try {
			sourceText = await ArtifactService.source(id, path, viewing ?? undefined);
			sourceLoaded = true;
		} catch (e) {
			sourceText = e instanceof Error ? e.message : 'Could not read it';
		}
	}

	async function act<T>(fn: () => Promise<T>, done?: (r: T) => void | Promise<void>) {
		busy = true;
		try {
			const r = await fn();
			await done?.(r);
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'That did not work');
		} finally {
			busy = false;
		}
	}

	const restore = () =>
		act(() => ArtifactService.restore(id, viewing as number), async (r) => {
			toast.success(`Restored as revision ${r.revision}`);
			chosen = undefined;
			await load();
			await loadRevisions();
		});

	const download = () => void act(() => ArtifactService.downloadZip(id, viewing ?? undefined));

	const fork = () =>
		act(() => ArtifactService.create({ title: `${detail!.title} (copy)`, from: id, projectId: detail!.projectId }), (r) => {
			toast.success(r.placedIn === 'project' ? 'Copied into the project' : 'Copied into your artifacts');
			if (mode === 'panel') artifactPanelStore.show(r.id, conversationId);
			else void goto(RouterService.artifact(r.id));
		});

	const saveTitle = () =>
		act(() => ArtifactService.rename(id, { title: titleDraft }), (a) => {
			renaming = false;
			if (detail) detail = { ...detail, title: a.title };
		});

	let confirmDelete = $state(false);
	const remove = () =>
		act(() => ArtifactService.remove(id), () => {
			toast.success('Moved to the trash');
			void twigArtifactsApi()?.close(id).catch(() => {});
			if (mode === 'panel') artifactPanelStore.close();
			else void goto(ROUTES.ARTIFACTS);
		});

	// --- Editing a file by hand (the code editor). Every save is its own
	// revision, sealed by Nest at once; `editBase` is the revision the edit
	// started from, so a newer one (the assistant's, say) is never silently
	// overwritten: Nest answers `stale` and the person chooses.
	let editing = $state(false);
	let editText = $state('');
	let editOriginal = $state('');
	let editBase = $state(0);
	let editorKey = $state(0);
	let saving = $state(false);
	let stale = $state<{ head: number } | null>(null);
	const dirty = $derived(editing && editText !== editOriginal);

	/**
	 * Why this file cannot be edited right now, or null when it can. Only the
	 * newest revision is edited, and not while a chat holds a draft of it.
	 */
	const editBlock = $derived.by(() => {
		if (!detail || !canEdit) return null;
		if (viewing === 'draft' || detail.draft) return 'A chat is changing this artifact. You can edit it once that is finished.';
		if (typeof viewing === 'number' && viewing !== detail.head) return 'This is an older revision. Choose Latest to edit.';
		return null;
	});
	const canEditFiles = $derived(canEdit && !editBlock && typeof viewing === 'number');

	// Unsaved changes: ask before anything that would drop them.
	let discardOpen = $state(false);
	let afterDiscard: (() => void) | null = null;
	let afterKeep: (() => void) | null = null;
	function guard(action: () => void, onKeep?: () => void) {
		if (!dirty) {
			stopEditing();
			return action();
		}
		afterDiscard = action;
		afterKeep = onKeep ?? null;
		discardOpen = true;
	}
	function confirmDiscard() {
		discardOpen = false;
		stopEditing();
		const a = afterDiscard;
		afterDiscard = afterKeep = null;
		a?.();
	}
	function keepEditing() {
		discardOpen = false;
		const k = afterKeep;
		afterDiscard = afterKeep = null;
		k?.();
	}

	function startEditing() {
		if (!sourcePath || !sourceLoaded || !detail || !canEditFiles) return;
		editOriginal = editText = sourceText;
		editBase = detail.head;
		stale = null;
		editing = true;
		editorKey++;
	}
	function stopEditing() {
		editing = false;
		stale = null;
	}

	/** After any save: show the new revision, and the file again. */
	async function afterSaved(r: { revision: number; unchanged: boolean; action: string }, path: string | null) {
		toast.success(r.unchanged ? 'No changes to save' : r.action === 'deleted' ? `Deleted. Saved as revision ${r.revision}` : `Saved as revision ${r.revision}`);
		stopEditing();
		chosen = undefined;
		await load();
		if (revisions.length) await loadRevisions();
		showSource = true;
		if (path && detail?.files.some((f) => f.path === path)) await openSource(path);
		else sourcePath = null;
	}

	async function saveEdit(overwrite = false) {
		if (!sourcePath || saving || (!dirty && !overwrite)) return;
		const path = sourcePath;
		saving = true;
		try {
			const base = overwrite && stale ? stale.head : editBase;
			await afterSaved(await ArtifactService.writeFile(id, path, editText, base), path);
		} catch (e) {
			if (e instanceof ArtifactSaveError && e.code === 'stale' && e.head !== null) stale = { head: e.head };
			else toast.error(e instanceof Error ? e.message : 'Could not save it');
		} finally {
			saving = false;
		}
	}

	async function discardForLatest() {
		const path = sourcePath;
		stopEditing();
		chosen = undefined;
		await load();
		if (path && detail?.files.some((f) => f.path === path)) await openSource(path);
	}

	// New file and delete file.
	let newFileOpen = $state(false);
	let newFileName = $state('');
	let newFileError = $state('');
	let pendingDelete = $state<string | null>(null);

	async function createFile() {
		if (!detail) return;
		const check = checkNewFilePath(newFileName, detail.files.map((f) => f.path));
		if (!check.ok) {
			newFileError = check.error;
			return;
		}
		saving = true;
		try {
			const r = await ArtifactService.writeFile(id, check.path, '', detail.head);
			newFileOpen = false;
			newFileName = newFileError = '';
			await afterSaved(r, check.path);
			startEditing();
		} catch (e) {
			newFileError = e instanceof Error ? e.message : 'Could not make it';
		} finally {
			saving = false;
		}
	}

	async function deleteFile(path: string) {
		if (!detail) return;
		pendingDelete = null;
		saving = true;
		try {
			await afterSaved(await ArtifactService.writeFile(id, path, null, detail.head), sourcePath === path ? null : sourcePath);
		} catch (e) {
			toast.error(e instanceof Error ? e.message : 'Could not delete it');
		} finally {
			saving = false;
		}
	}

	// Ctrl/Cmd+S saves while a file is open for editing, wherever the focus is
	// (back on the file list after a dialog, say); the editor handles it too.
	$effect(() => {
		if (!editing) return;
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's' && !e.defaultPrevented) {
				e.preventDefault();
				void saveEdit();
			}
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	});

	// Beside a chat, the workspace pane asks before closing the artifact (or
	// opening another) while there are unsaved edits.
	$effect(() => {
		if (mode !== 'panel') return;
		artifactPanelStore.unsaved = dirty;
		return () => {
			artifactPanelStore.unsaved = false;
		};
	});

	// Going anywhere else in the app with unsaved edits asks first: another
	// page closes the viewer, and so does another chat (the pane shows only
	// the artifact opened from the chat on screen).
	beforeNavigate((nav) => {
		if (!dirty || nav.willUnload || !nav.to) return;
		if (nav.to.url.href === nav.from?.url.href) return;
		nav.cancel();
		const to = nav.to.url.href;
		guard(() => void goto(to));
	});

	// Leaving the page (or Twig's window) with unsaved changes asks first.
	$effect(() => {
		if (!dirty) return;
		const warn = (e: BeforeUnloadEvent) => e.preventDefault();
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	});

	const openFullLabel =
		!isArtifactWindow && twigArtifactsApi() ? 'Open in a window' : 'Open full page (print from there)';

	function openFull() {
		if (!viewUrl) return;
		// In Twig's main window: a second Twig window with this artifact's page
		// in it, toolbar and all, so no browser is needed beside Twig. Already
		// in one, the button opens the browser (to print from, say).
		const twig = isArtifactWindow ? null : twigArtifactsApi();
		if (twig) {
			twig.popout(id, detail?.title).catch((e) => {
				toast.error(e instanceof Error ? e.message : typeof e === 'string' ? e : 'Could not open the window');
			});
			return;
		}
		// The content URL itself: its own origin and sandbox CSP, in a new tab
		// that cannot reach this one (noopener).
		window.open(viewUrl, '_blank', 'noopener,noreferrer');
	}

	const VIEWPORT_BUTTONS: { v: Viewport; icon: typeof Monitor }[] = [
		{ v: 'desktop', icon: Monitor },
		{ v: 'tablet', icon: Tablet },
		{ v: 'phone', icon: Smartphone }
	];

	const frameWidth = $derived(isDocument ? (paper === 'a4' ? 794 : 816) : viewport === 'desktop' ? null : VIEWPORTS[viewport]);
	const frameHeight = $derived(isDocument ? (paper === 'a4' ? 1123 : 1056) : null);
	const viewingLabel = $derived(
		viewing === 'draft' ? 'Live draft' : viewing ? `Revision ${viewing}${detail && viewing === detail.head ? ' (latest)' : ''}` : ''
	);
</script>

<div class="flex h-full min-h-0 flex-col bg-background">
	{#if error}
		<div class="flex items-center justify-between gap-2 border-b px-3 py-2">
			<p class="text-sm text-destructive">{error}</p>
			{#if onClose}<button type="button" onclick={() => guard(onClose)} aria-label="Close"><X class="h-4 w-4" /></button>{/if}
		</div>
	{:else if !detail}
		<div class="flex flex-1 items-center justify-center"><Loader class="h-5 w-5 animate-spin" /></div>
	{:else}
		<!-- Toolbar. It sizes itself by its own width, not the window's: in a
		     narrow pane the title takes the first row and the controls the
		     second, and below that the less-used actions fold into a menu. -->
		<div class="@container/at border-b">
		<div class="flex flex-wrap items-center gap-1.5 px-3 py-2">
			{#if renaming}
				<input
					class="min-w-0 flex-1 @max-2xl/at:basis-full rounded-md border bg-background px-2 py-1 text-sm"
					bind:value={titleDraft}
					aria-label="Title"
					onkeydown={(e) => { if (e.key === 'Enter') saveTitle(); if (e.key === 'Escape') renaming = false; }}
				/>
				<button type="button" class="rounded-md px-2 py-1 text-xs hover:bg-accent" onclick={saveTitle} disabled={busy}>Save</button>
			{:else}
				<div class="min-w-0 flex-1 @max-2xl/at:basis-full">
					<div class="flex items-center gap-1.5">
						<h2 class="truncate text-sm font-semibold" title={detail.title}>{detail.title}</h2>
						{#if canEdit}
							<button type="button" class="text-muted-foreground hover:text-foreground" onclick={() => (renaming = true)} aria-label="Rename">
								<Pencil class="h-3 w-3" />
							</button>
						{/if}
					</div>
					<div class="truncate text-xs text-muted-foreground">
						{viewingLabel}{detail.ownerName ? ` · ${detail.ownerName}` : ''} · you: {detail.role}
					</div>
				</div>
			{/if}

			<select
				class="rounded-md border bg-background px-1.5 py-1 text-xs"
				aria-label="Revision"
				value={chosen === undefined ? '' : String(chosen)}
				onfocus={() => { if (!revisions.length) void loadRevisions(); }}
				onchange={(e) => {
					const el = e.currentTarget;
					guard(() => void pick(el.value), () => (el.value = chosen === undefined ? '' : String(chosen)));
				}}
			>
				<option value="">Latest{detail.draft?.mine ? ' (your live draft)' : ''}</option>
				{#if detail.draft?.mine}<option value="draft">Live draft</option>{/if}
				{#each revisions as r (r.n)}
					<option value={String(r.n)}>Revision {r.n}{r.restoredFrom ? ` (restored ${r.restoredFrom})` : ''}</option>
				{/each}
			</select>

			{#if isDocument}
				<select class="rounded-md border bg-background px-1.5 py-1 text-xs" aria-label="Paper" bind:value={paper}>
					<option value="letter">Letter</option>
					<option value="a4">A4</option>
				</select>
			{:else}
				<!-- Hidden on a phone-sized screen: the page already is phone
				     width there, and the title needs the room. -->
				<div class="flex rounded-md border max-md:hidden">
					{#each VIEWPORT_BUTTONS as b (b.v)}
						<button
							type="button"
							class="px-1.5 py-1 {viewport === b.v ? 'bg-accent' : ''}"
							onclick={() => (viewport = b.v)}
							aria-label="{b.v} width"
							title="{b.v} width"
						>
							<b.icon class="h-3.5 w-3.5" />
						</button>
					{/each}
				</div>
			{/if}

			<button type="button" class="rounded-md p-1 hover:bg-accent" onclick={() => void load()} aria-label="Reload" title="Reload"><RefreshCw class="h-3.5 w-3.5" /></button>
			<button type="button" class="rounded-md p-1 hover:bg-accent {showSource ? 'bg-accent' : ''}" onclick={() => guard(() => (showSource = !showSource))} aria-label="Files" title="Files and source"><Code class="h-3.5 w-3.5" /></button>
			<button type="button" class="rounded-md p-1 hover:bg-accent" onclick={openFull} disabled={!viewUrl} aria-label={openFullLabel} title={openFullLabel}><ExternalLink class="h-3.5 w-3.5" /></button>
			<div class="flex items-center gap-1.5 @max-md/at:hidden">
				<button type="button" class="rounded-md p-1 hover:bg-accent" onclick={download} aria-label="Download" title="Download as .zip"><Download class="h-3.5 w-3.5" /></button>
				<button type="button" class="rounded-md p-1 hover:bg-accent" onclick={fork} disabled={busy} aria-label="Make a copy" title="Make a copy (fork)"><Copy class="h-3.5 w-3.5" /></button>
				{#if canManage}
					<button type="button" class="rounded-md p-1 hover:bg-accent" onclick={() => (shareOpen = true)} aria-label="Share" title="Share"><Share2 class="h-3.5 w-3.5" /></button>
					<button type="button" class="rounded-md p-1 hover:bg-accent hover:text-destructive {confirmDelete ? 'bg-accent text-destructive' : ''}" onclick={() => (confirmDelete = !confirmDelete)} aria-label="Delete" title="Delete"><Trash2 class="h-3.5 w-3.5" /></button>
				{/if}
				{#if mode === 'panel'}
					<a class="rounded-md p-1 hover:bg-accent" href={RouterService.artifact(id)} aria-label="Its own page" title="Its own page"><History class="h-3.5 w-3.5" /></a>
				{/if}
			</div>
			<div class="@md/at:hidden">
				<DropdownMenu.Root>
					<DropdownMenu.Trigger class="rounded-md p-1 hover:bg-accent data-[state=open]:bg-accent" aria-label="More actions" title="More actions">
						<Ellipsis class="h-3.5 w-3.5" />
					</DropdownMenu.Trigger>
					<DropdownMenu.Content align="end" class="w-48">
						<DropdownMenu.Item onSelect={download}><Download class="h-3.5 w-3.5" /> Download as .zip</DropdownMenu.Item>
						<DropdownMenu.Item onSelect={fork} disabled={busy}><Copy class="h-3.5 w-3.5" /> Make a copy</DropdownMenu.Item>
						{#if canManage}
							<DropdownMenu.Item onSelect={() => (shareOpen = true)}><Share2 class="h-3.5 w-3.5" /> Share</DropdownMenu.Item>
						{/if}
						{#if mode === 'panel'}
							<DropdownMenu.Item onSelect={() => (window.location.href = RouterService.artifact(id))}><History class="h-3.5 w-3.5" /> Its own page</DropdownMenu.Item>
						{/if}
						{#if canManage}
							<DropdownMenu.Separator />
							<DropdownMenu.Item class="text-destructive data-highlighted:text-destructive" onSelect={() => (confirmDelete = true)}><Trash2 class="h-3.5 w-3.5" /> Delete</DropdownMenu.Item>
						{/if}
					</DropdownMenu.Content>
				</DropdownMenu.Root>
			</div>
			{#if onClose}
				<button type="button" class="rounded-md p-1 hover:bg-accent" onclick={() => guard(onClose)} aria-label="Close"><X class="h-4 w-4" /></button>
			{/if}
		</div>
		</div>

		{#if confirmDelete && canManage}
			<div class="flex items-center gap-2 border-b bg-destructive/10 px-3 py-1.5 text-xs" role="alert">
				<span class="flex-1">Move “{detail?.title ?? 'this artifact'}” to the trash?</span>
				<button type="button" class="font-medium text-destructive hover:underline" onclick={remove} disabled={busy}>{busy ? 'Deleting…' : 'Delete'}</button>
				<button type="button" class="hover:underline" onclick={() => (confirmDelete = false)}>Cancel</button>
			</div>
		{/if}

		{#if typeof viewing === 'number' && detail && viewing !== detail.head && canEdit}
			<div class="flex items-center justify-between gap-2 border-b bg-amber-500/10 px-3 py-1.5 text-xs">
				<span>You are looking at revision {viewing}. The latest is {detail.head}.</span>
				<button type="button" class="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium hover:bg-amber-500/20" onclick={restore} disabled={busy}>
					<RotateCcw class="h-3 w-3" /> Restore this one
				</button>
			</div>
		{/if}

		<div class="flex min-h-0 flex-1">
			{#if showSource}
				<div class="flex w-56 flex-shrink-0 flex-col border-r text-xs">
					{#if canEditFiles}
						<div class="border-b p-1.5">
							{#if newFileOpen}
								<form class="flex flex-col gap-1" onsubmit={(e) => { e.preventDefault(); void createFile(); }}>
									<!-- svelte-ignore a11y_autofocus -->
									<input
										class="w-full rounded-md border bg-background px-2 py-1 font-mono text-xs"
										placeholder="about.html"
										aria-label="New file name"
										autofocus
										bind:value={newFileName}
										oninput={() => (newFileError = '')}
										onkeydown={(e) => { if (e.key === 'Escape') { newFileOpen = false; newFileName = newFileError = ''; } }}
									/>
									{#if newFileError}<p class="text-[11px] text-destructive">{newFileError}</p>{/if}
									<div class="flex gap-1">
										<button type="submit" class="rounded-md bg-primary px-2 py-0.5 font-medium text-primary-foreground disabled:opacity-50" disabled={saving}>Create</button>
										<button type="button" class="rounded-md px-2 py-0.5 hover:bg-accent" onclick={() => { newFileOpen = false; newFileName = newFileError = ''; }}>Cancel</button>
									</div>
								</form>
							{:else}
								<button type="button" class="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-muted-foreground hover:bg-accent hover:text-foreground" onclick={() => guard(() => (newFileOpen = true))}>
									<FilePlus class="h-3.5 w-3.5" /> New file
								</button>
							{/if}
						</div>
					{/if}
					<ul class="overflow-y-auto py-1">
						{#each detail.files as f (f.path)}
							<li class="group/file relative">
								{#if pendingDelete === f.path}
									<div class="flex items-center gap-1 bg-destructive/10 px-3 py-1" role="alert">
										<span class="min-w-0 flex-1 truncate">Delete {f.path}?</span>
										<button type="button" class="font-medium text-destructive hover:underline" onclick={() => void deleteFile(f.path)} disabled={saving}>Delete</button>
										<button type="button" class="hover:underline" onclick={() => (pendingDelete = null)}>Cancel</button>
									</div>
								{:else}
									<button type="button" class="w-full truncate px-3 py-1 text-left hover:bg-accent {sourcePath === f.path ? 'bg-accent' : ''} {canEditFiles ? 'pr-7' : ''}" onclick={() => sourcePath !== f.path && guard(() => void openSource(f.path))}>
										{f.path}
									</button>
									{#if canEditFiles && detail.files.length > 1}
										<button
											type="button"
											class="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground opacity-0 group-hover/file:opacity-100 hover:text-destructive focus-visible:opacity-100"
											aria-label="Delete {f.path}"
											title="Delete {f.path}"
											onclick={() => guard(() => (pendingDelete = f.path))}
										>
											<Trash2 class="h-3 w-3" />
										</button>
									{/if}
								{/if}
							</li>
						{/each}
					</ul>
				</div>
			{/if}
			{#if showSource && sourcePath}
				<div class="flex min-w-0 flex-1 flex-col">
					<div class="flex min-h-9 items-center gap-2 border-b px-3 py-1 text-xs">
						<span class="truncate font-mono">{sourcePath}</span>
						{#if dirty}<span class="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" title="Unsaved changes" aria-label="Unsaved changes"></span>{/if}
						<span class="flex-1"></span>
						{#if editing}
							<button type="button" class="rounded-md px-2 py-1 hover:bg-accent" onclick={() => guard(stopEditing)} disabled={saving}>Discard</button>
							<button
								type="button"
								class="inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 font-medium text-primary-foreground disabled:opacity-50"
								onclick={() => void saveEdit()}
								disabled={!dirty || saving}
								title="Save (Ctrl+S)"
							>
								{#if saving}<Loader class="h-3 w-3 animate-spin" />{:else}<Save class="h-3 w-3" />{/if} Save
							</button>
						{:else if canEdit && sourceLoaded && isEditableFile(sourcePath)}
							{#if editBlock}
								<span class="truncate text-muted-foreground" title={editBlock}>{editBlock}</span>
							{:else}
								<button type="button" class="inline-flex items-center gap-1 rounded-md border px-2 py-1 hover:bg-accent" onclick={startEditing}>
									<Pencil class="h-3 w-3" /> Edit
								</button>
							{/if}
						{:else if canEdit && sourceLoaded}
							<span class="text-muted-foreground">This file can't be edited here.</span>
						{/if}
					</div>
					{#if stale}
						<div class="flex flex-wrap items-center gap-2 border-b bg-amber-500/10 px-3 py-1.5 text-xs" role="alert">
							<span class="min-w-0 flex-1">
								This artifact changed while you were editing: it is at revision {stale.head} now. Saving yours replaces this file in it (every revision is kept, so it can be restored).
							</span>
							<button type="button" class="rounded-md px-2 py-0.5 font-medium hover:bg-amber-500/20" onclick={() => void saveEdit(true)} disabled={saving}>Save mine anyway</button>
							<button type="button" class="rounded-md px-2 py-0.5 hover:bg-amber-500/20" onclick={() => void discardForLatest()} disabled={saving}>Discard mine</button>
						</div>
					{/if}
					{#if editing}
						{#key editorKey}
							<ArtifactCodeEditor path={sourcePath} doc={editOriginal} onChange={(t) => (editText = t)} onSave={() => void saveEdit()} />
						{/key}
					{:else if sourceLoaded}
						<!-- highlight.js escapes the text it colours, so a file's markup is
						     shown, never parsed. The language is the file's extension (its
						     aliases cover html, svg, mjs, md...); unknown ones are guessed. -->
						<SyntaxHighlightedCode code={sourceText} language={sourceLanguage(sourcePath)}
							class="min-h-0 min-w-0 flex-1 rounded-none border-0 bg-transparent p-3" maxHeight="none" />
					{:else}
						<pre class="min-w-0 flex-1 overflow-auto p-3 font-mono text-xs whitespace-pre">{sourceText}</pre>
					{/if}
				</div>
			{:else}
				<div class="min-w-0 flex-1 overflow-auto {frameWidth ? 'bg-muted/40 p-4' : ''}">
					{#if viewUrl}
						{#key frameKey}
							<!-- Sandboxed, cross-origin, no referrer: see the header. -->
							<iframe
								src={viewUrl}
								title={detail.title}
								sandbox="allow-scripts allow-forms allow-modals"
								referrerpolicy="no-referrer"
								class="mx-auto block border-0 bg-white {frameWidth ? 'shadow-lg' : 'h-full w-full'}"
								style={frameWidth ? `width:${frameWidth}px;height:${frameHeight ? `${frameHeight}px` : '100%'};min-height:${frameHeight ? 0 : 600}px` : ''}
							></iframe>
						{/key}
					{:else}
						<div class="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
							{viewError || 'Loading…'}
						</div>
					{/if}
				</div>
			{/if}
		</div>

		{#if mode === 'page'}
			<div class="border-t px-3 py-2">
				<details>
					<summary class="cursor-pointer text-xs text-muted-foreground">History ({revisions.length} revisions)</summary>
					<ul class="mt-1 max-h-48 overflow-y-auto text-xs">
						{#each revisions as r (r.n)}
							<li class="flex items-center gap-2 py-0.5">
								<button type="button" class="hover:underline" onclick={() => guard(() => void pick(String(r.n)))}>Revision {r.n}</button>
								<span class="text-muted-foreground">{new Date(r.sealedAt).toLocaleString()}{r.byName ? ` · ${r.byName}` : ''}{r.restoredFrom ? ` · restored from ${r.restoredFrom}` : ''}{r.via === 'editor' ? ' · edited by hand' : ''}</span>
							</li>
						{/each}
					</ul>
				</details>
			</div>
		{/if}

		<DialogConfirmation
			bind:open={discardOpen}
			title="Discard your changes?"
			description="Your edits to {sourcePath ?? 'this file'} have not been saved."
			confirmText="Discard"
			cancelText="Keep editing"
			variant="destructive"
			onConfirm={confirmDiscard}
			onCancel={keepEditing}
		/>

		{#if canManage}
			<ArtifactShareDialog bind:open={shareOpen} artifact={detail} onChanged={(a) => (detail = detail ? { ...detail, ...a } : detail)} />
		{/if}
	{/if}
</div>
