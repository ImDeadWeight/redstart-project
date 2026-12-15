<script lang="ts">
	import '../app.css';
	import { base } from '$app/paths';
	import { browser } from '$app/environment';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { untrack } from 'svelte';
	import { onMount } from 'svelte';
	import { fade } from 'svelte/transition';

	import RedstartLoadingScreen from '$lib/components/app/RedstartLoadingScreen.svelte';
	import { LoginForm } from '$lib/components/app';
	import { authStore } from '$lib/stores/auth.svelte';
	import { setUnauthorizedHandler } from '$lib/utils';
	import { getServerBaseUrl } from '$lib/utils/server-url';
	import { SETTINGS_KEYS } from '$lib/constants/settings-keys';

	import {
		DesktopIconStrip,
		DialogConversationTitleUpdate,
		SidebarNavigation
	} from '$lib/components/app';
	import { PwaMetaTags, PwaRefreshAlert } from '$lib/components/pwa';
	import { pwaAssetsHead } from 'virtual:pwa-assets/head';

	import { conversationsStore } from '$lib/stores/conversations.svelte';
	import * as Sidebar from '$lib/components/ui/sidebar/index.js';
	import * as Tooltip from '$lib/components/ui/tooltip';
	import { isRouterMode, serverStore } from '$lib/stores/server.svelte';
	import { config, settingsStore } from '$lib/stores/settings.svelte';
	import {
		ensureLocalNetwork,
		inTwig,
		isArtifactWindow,
		onTwigBack,
		twigPlatform,
		twigNetworkApi,
		twigShellApi,
		twigWindowApi,
		type LocalNetworkState
	} from '$lib/utils/twig';
	import { trackVisualViewport } from '$lib/utils/visual-viewport';
	import { installTitleTooltips } from '$lib/utils/title-tooltips';
	import TwigTitleBar from '$lib/components/app/misc/TwigTitleBar.svelte';
	import NotEncryptedBanner from '$lib/components/app/misc/NotEncryptedBanner.svelte';
	import { ROUTES } from '$lib/constants/routes';
	import { RouterService } from '$lib/services/router.service';
	import { Toaster } from 'svelte-sonner';
	import { modelsStore } from '$lib/stores/models.svelte';
	import { mcpStore } from '$lib/stores/mcp.svelte';
	import { TOOLTIP_DELAY_DURATION } from '$lib/constants';
	import { FAVICON_PATHS, FAVICON_SELECTORS } from '$lib/constants/pwa';
	import { useKeyboardShortcuts } from '$lib/hooks/use-keyboard-shortcuts.svelte';
	import { usePwa } from '$lib/hooks/use-pwa.svelte';
	import { useSettingsNavigation } from '$lib/hooks/use-settings-navigation.svelte';
	import { conversations } from '$lib/stores/conversations.svelte';
	import { isMobile } from '$lib/stores/viewport.svelte';
	import { theme } from '$lib/stores/theme.svelte';

	let { children } = $props();
	let alwaysShowSidebarOnDesktop = $derived(config().alwaysShowSidebarOnDesktop);
	let isDesktop = $derived(!isMobile.current);
	// Pinned: the sidebar is docked beside the page (a box with an edge, full
	// height) instead of floating over it. Collapsing it (Ctrl+B, or its own
	// button) leaves the icon rail, as an unpinned sidebar does.
	let pinned = $derived(alwaysShowSidebarOnDesktop && isDesktop);
	let sidebarOpen = $state(false);
	let mounted = $state(false);
	let appReady = $state(false);
	let loadingPhase = $state<'scanning' | 'connecting'>('connecting');
	let innerHeight = $state<number | undefined>();
	let innerWidth = $state(browser ? window.innerWidth : 0);

	let chatSidebar:
		| {
				activateSearchMode?: () => void;
				editActiveConversation?: () => void;
		  }
		| undefined = $state();

	let titleUpdateDialogOpen = $state(false);
	let titleUpdateCurrentTitle = $state('');
	let titleUpdateNewTitle = $state('');
	let titleUpdateResolve: ((value: boolean) => void) | null = null;

	const panelNav = useSettingsNavigation();
	// Keep the hook object intact: destructuring needRefreshByStorage reads the getter once and freezes it
	const pwa = usePwa();
	const { needRefresh, updateServiceWorker } = pwa;

	// Twig (desktop or Android) talks to a *remote* server, so a reachable
	// connection is not guaranteed the way it is for the web-ui served directly
	// by Redstart Nest. Used to gate the chat and to offer server setup.
	const onNative = inTwig();

	function updateFavicon() {
		const dark = theme.isSystemDark;

		let icoLink = document.querySelector(FAVICON_SELECTORS.ICO_48X48) as HTMLLinkElement | null;
		if (icoLink) {
			icoLink.href = dark ? FAVICON_PATHS.ICO_DARK : FAVICON_PATHS.ICO_LIGHT;
		}

		let svgLink = document.querySelector(FAVICON_SELECTORS.SVG_ANY) as HTMLLinkElement | null;
		if (svgLink) {
			svgLink.href = dark ? FAVICON_PATHS.SVG_DARK : FAVICON_PATHS.SVG_LIGHT;
		}
	}

	function navigateToConversation(direction: -1 | 1) {
		const allConvs = conversations();

		if (allConvs.length === 0) return;

		const currentId = page.params.id;

		if (!currentId) {
			goto(RouterService.chat(allConvs[direction === 1 ? 0 : allConvs.length - 1].id));

			return;
		}

		const idx = allConvs.findIndex((c) => c.id === currentId);

		if (idx === -1) return;

		const targetIdx = idx + direction;

		if (targetIdx >= 0 && targetIdx < allConvs.length) {
			goto(RouterService.chat(allConvs[targetIdx].id));
		} else {
			goto(ROUTES.NEW_CHAT);
		}
	}

	// Global keyboard shortcuts
	const { handleKeydown } = useKeyboardShortcuts({
		editActiveConversation: () => chatSidebar?.editActiveConversation?.(),
		navigateToPrevConversation: () => navigateToConversation(-1),
		navigateToNextConversation: () => navigateToConversation(1)
	});

	function checkApiKey() {
		const apiKey = config().apiKey;

		// No API key configured — server doesn't require auth, no need to validate.
		// This mirrors the early return in validateApiKey() to avoid redundant /props requests.
		if (!apiKey || apiKey.trim() === '') {
			return;
		}

		untrack(() => {
			if (
				(page.route.id === '/(chat)' || page.route.id === '/(chat)/chat/[id]') &&
				page.status !== 401 &&
				page.status !== 403
			) {
				const headers: Record<string, string> = {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${apiKey.trim()}`
				};

				fetch(`${base}/props`, { headers })
					.then((response) => {
						if (response.status === 401 || response.status === 403) {
							window.location.reload();
						}
					})
					.catch((e) => {
						console.error('Error checking API key:', e);
					});
			}
		});
	}

	function handleTitleUpdateCancel() {
		titleUpdateDialogOpen = false;

		if (titleUpdateResolve) {
			titleUpdateResolve(false);
			titleUpdateResolve = null;
		}
	}

	function handleTitleUpdateConfirm() {
		titleUpdateDialogOpen = false;

		if (titleUpdateResolve) {
			titleUpdateResolve(true);
			titleUpdateResolve = null;
		}
	}

	function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
		return Promise.race([
			promise,
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
		]);
	}

	// ---------------------------------------------------------------------------
	// Startup connect, with retries.
	//
	// The common case for a desktop client is being opened BEFORE the server —
	// the person turns on their laptop, then goes and starts the model. A single
	// scan at startup fails in that situation and left the app on the loading
	// screen permanently: nothing re-scanned, no server URL was ever stored, and
	// because the connect step was skipped entirely `serverStore.error` stayed
	// null — so even the error state (which has a Retry button) never rendered.
	// The only way out was restarting Twig.
	//
	// So: keep trying for a couple of minutes, then hand over to the user with a
	// visible Retry. Both halves matter — silent retrying that never ends is just
	// a nicer-looking hang.
	// ---------------------------------------------------------------------------

	const RETRY_INTERVAL_MS = 10_000;
	const RETRY_WINDOW_MS = 120_000;
	// One attempt's limit. Without it a request that never answers held the
	// first attempt, and with it the plain "nesting" spinner, for minutes: on
	// mobile data, Nest's name points at a home-network address that nothing
	// answers (seen on Android, 2026-12-03). After this the screen says it is
	// retrying, and later offers Retry.
	const ATTEMPT_TIMEOUT_MS = 8_000;

	/** attemptConnect, bounded: a hung request counts as a failed attempt. */
	function boundedAttempt(): Promise<boolean> {
		return raceTimeout(attemptConnect(), ATTEMPT_TIMEOUT_MS).catch(() => false);
	}

	/** Retrying in the background; drives the loading screen's "retrying" text. */
	let retrying = $state(false);
	/** The retry window elapsed without a connection — the user takes over. */
	let retriesExhausted = $state(false);
	/**
	 * Twig for Android: Android 17's local network permission. Not granted,
	 * nothing on the LAN answers (Nest's https name included), so the loading
	 * screen asks for it instead of "looking for your server" forever.
	 */
	let localNetworkState = $state<LocalNetworkState>('granted');

	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	/**
	 * Did we reach a server? Reaching the LOGIN screen counts — that is a server
	 * answering, and the retry loop's job is connectivity, not authentication.
	 */
	function isConnected(): boolean {
		if (authStore.serverReachable) return true;
		return !!serverStore.props && !serverStore.error;
	}

	/** One connect attempt: discover if needed, then resolve auth and props. */
	async function attemptConnect(): Promise<boolean> {
		localNetworkState = await ensureLocalNetwork();
		if (localNetworkState !== 'granted') return false;

		const onNativePlatform = inTwig();
		const discovery = twigNetworkApi();

		if (onNativePlatform && !getServerBaseUrl() && discovery) {
			loadingPhase = 'scanning';
			try {
				// Twig's shell finds Nest by its beacon: twigd's network.mjs on
				// desktop, the shell's network.rs on Android. Same interface.
				const info = await raceTimeout(discovery.getLocalNetworkInfo(), 5000);
				const result = await raceTimeout(
					discovery.scanForServers({ subnet: info.subnet, timeout: 400 }),
					8000
				);
				if (result.servers.length > 0) {
					settingsStore.updateConfig(SETTINGS_KEYS.SERVER_URL, result.servers[0].url);
				}
			} catch {
				/* scan failed this round — the caller decides whether to try again */
			}
		}

		loadingPhase = 'connecting';
		if (onNativePlatform && !getServerBaseUrl()) return false; // nothing to connect to yet

		// Resolve auth state BEFORE fetching protected data. Fetching /props
		// first (the old order) meant an unauthenticated device always sent a
		// doomed request when login is required, surfacing a generic "server
		// unavailable" error instead of the login gate below ever getting a
		// chance to show.
		await authStore.init().catch(() => {});
		if (!authStore.authRequired || authStore.user) {
			await serverStore.fetch().catch(() => {});
		}
		return isConnected();
	}

	/** Attempt, then keep attempting on an interval until the window elapses. */
	async function connectWithRetries() {
		retriesExhausted = false;
		if (await boundedAttempt()) {
			retrying = false;
			return;
		}

		retrying = true;
		const deadline = Date.now() + RETRY_WINDOW_MS;
		while (Date.now() < deadline) {
			await sleep(RETRY_INTERVAL_MS);
			// A URL entered in Settings, or a QR deep link, resolves this from
			// elsewhere — stop rather than fighting whatever the user just did.
			if (isConnected()) break;
			if (await boundedAttempt()) break;
		}

		retrying = false;
		if (!isConnected()) retriesExhausted = true;
	}

	async function initApp() {
		// One attempt before revealing the UI, so an already-running server
		// connects instantly with no flash of a "retrying" message.
		await boundedAttempt();
		appReady = true;

		// Not connected yet: keep trying in the background while the loading
		// screen explains what is happening.
		if (!isConnected()) void connectWithRetries();
	}

	// The loading screen's Retry button: restart the whole loop, including
	// rediscovery. Previously this only re-fetched auth + props, so on a device
	// that had never found a server there was nothing to re-fetch and the button
	// did nothing visible.
	async function retryConnect() {
		if (retrying) return; // already trying; a second loop would double the traffic
		await connectWithRetries();
	}

	/**
	 * The loading screen's "Allow" button. Android shows its dialog again after
	 * a first denial; after "don't ask again" only Settings can change it, so
	 * the button opens this app's page there and the check runs again when the
	 * person comes back.
	 */
	async function allowLocalNetwork() {
		const net = twigNetworkApi();
		if (!net) return;
		if (localNetworkState === 'denied') {
			const onReturn = () => {
				if (document.visibilityState !== 'visible') return;
				document.removeEventListener('visibilitychange', onReturn);
				if (!retrying) void connectWithRetries();
			};
			document.addEventListener('visibilitychange', onReturn);
			await net.openSettings?.().catch(() => {});
			return;
		}
		const answer = await net.requestPermission?.().catch(() => null);
		if (answer) localNetworkState = answer.state;
		if (localNetworkState === 'granted' && !retrying) void connectWithRetries();
	}

	// Let the user reach server setup from the loading screen when disconnected.
	function openServerSettings() {
		goto(RouterService.settings('server'));
	}

	// Every `title` tooltip in the app's own style, not the system theme's.
	onMount(() => installTitleTooltips());

	// The app shell follows the visible viewport, so the on-screen keyboard
	// pushes the composer up instead of covering it (.app-shell in app.css).
	onMount(() => trackVisualViewport());

	onMount(() => {
		// Route every authenticated request's 401 through the auth store so a
		// dead session drops back to the login gate. Registered here at runtime
		// (not at module scope in the auth store) to avoid a circular-import
		// evaluation cycle during SvelteKit's prerender analysis. Set before
		// initApp() so the very first auth check is already covered.
		setUnauthorizedHandler(() => authStore.handleUnauthorized());

		updateFavicon();
		mounted = true;
		void initApp();

		// Twig desktop only (no-op elsewhere): mirror local stdio MCP servers
		// from twig-mcp.json into the settings list. Runs on mount, not on
		// server-props load, because local servers exist without a Nest.
		// The main window's job: a popout only shows an artifact.
		if (!isArtifactWindow) void mcpStore.syncLocalServersFromTwig();
	});

	$effect(() => {
		void theme.isSystemDark;

		updateFavicon();
	});

	// Pinning opens it; it can still be collapsed to the rail afterwards.
	$effect(() => {
		if (pinned) untrack(() => (sidebarOpen = true));
	});

	// Twig desktop runs frameless: the page draws the title bar (TwigTitleBar,
	// with the window buttons on Windows). The `twig-desktop` class activates
	// it and the layout offsets that make room for it (see app.css). Electron
	// Twig also needed the overlay's colour reported here (setTheme); the Tauri
	// shell has no overlay, so nothing is reported.
	const inTwigShell = twigShellApi() !== null;
	const twigWindow = twigWindowApi();
	$effect(() => {
		if (inTwigShell) document.documentElement.classList.add('twig-desktop');
		if (isArtifactWindow) document.documentElement.classList.add('artifact-window');
	});

	// Twig for Android: the sidebar button floats over the top-left of every
	// page at phone width, and a page's own header starts right under it
	// (Artifacts' title was half hidden). Those pages get a band at the top as
	// tall as the button and its offset (1rem + 2.5rem), so headers start
	// below it. Settings hides the button there, so it gets no band.
	const twigAndroid = twigPlatform() === 'android';
	let sidebarTriggerShown = $derived(
		!(pinned && sidebarOpen) && !(panelNav.isSettingsRoute && !isDesktop)
	);
	let triggerBand = $derived(twigAndroid && !isDesktop && sidebarTriggerShown);
	// One value for the band, --twig-top-band, so what draws over the page
	// (the artifact viewer's full-screen sheet) starts below the button too.
	$effect(() => {
		document.documentElement.style.setProperty('--twig-top-band', triggerBand ? '3.5rem' : '0px');
	});

	// Twig for Android: the phone's Back closes what is open, then goes back a
	// screen, and only then leaves the app (onTwigBack, MainActivity.kt).
	$effect(() => {
		if (twigPlatform() !== 'android') return;
		return onTwigBack({
			open: () => !isDesktop && sidebarOpen,
			close: () => (sidebarOpen = false)
		});
	});

	// Sync settings when server props are loaded
	$effect(() => {
		const serverProps = serverStore.props;

		if (serverProps) {
			untrack(() => {
				settingsStore.syncWithServerDefaults();
				// MCP servers are managed centrally in Redstart Nest — pull the
				// current list from the host instead of per-device settings.
				void mcpStore.syncServersFromHost();
			});
		}
	});

	// Re-fetch server props once a login succeeds. The initial mount either
	// skipped this fetch entirely (auth required, no session yet) or it
	// already failed with a 401 — nothing else retries it once a session
	// exists, so a successful login would otherwise leave a stale error on
	// screen until a manual refresh.
	let serverFetchedForUser: string | null = null;
	$effect(() => {
		const user = authStore.user;
		if (user && serverFetchedForUser !== user.id && (!serverStore.props || serverStore.error)) {
			serverFetchedForUser = user.id;
			void serverStore.fetch();
		}
	});

	// Inject custom CSS at runtime through an action on the head style node
	// textContent keeps the value as text, never parsed as HTML
	function customCss(node: HTMLStyleElement) {
		$effect(() => {
			node.textContent = (config().customCss as string | undefined) ?? '';
		});
	}

	// Fetch router models when in router mode (for status and modalities)
	// Wait for models to be loaded first, run only once
	let routerModelsFetched = false;

	$effect(() => {
		const isRouter = isRouterMode();
		const modelsCount = modelsStore.models.length;

		// Only fetch router models once when we have models loaded and in router mode
		if (isRouter && modelsCount > 0 && !routerModelsFetched) {
			routerModelsFetched = true;

			untrack(() => {
				modelsStore.fetchRouterModels();
			});
		}
	});

	// Background MCP server health checks.
	//
	// Gated on auth being RESOLVED, and re-run when the identity or the server
	// set changes — the same rule, for the same reason, as the server-props
	// effect above.
	//
	// The server list comes from persisted settings, so it is populated on the
	// very first paint, long before authStore.init() has exchanged a token.
	// Running then sent every check with whatever token localStorage still held
	// — and sessions live in memory server-side, so an app restart invalidates
	// exactly that token. Every cold start therefore failed its health checks
	// with a 401. Nothing retried once the real session arrived a few seconds
	// later, so the server sat in a permanent error state: the MCP toggle showed
	// an error and its tools never appeared, until a manual reload that happened
	// to reuse a still-valid token.
	//
	// Keyed by identity + the enabled server ids, so a login and a host re-sync
	// that provisions new servers both re-check, while a steady state does not
	// re-check on every unrelated settings change.
	let healthCheckKey: string | null = null;
	$effect(() => {
		if (!browser || isArtifactWindow) return;

		// Auth unresolved: a check now would be sent with a stale token or none.
		if (!authStore.checked) return;
		// Login required but not yet done — the gate is up; nothing to authenticate with.
		if (authStore.authRequired && !authStore.user) return;

		const enabledServers = mcpStore.getServers().filter((s) => s.enabled && s.url.trim());
		if (enabledServers.length === 0) return;

		const identity = authStore.user?.id ?? 'anonymous';
		const key = `${identity}|${enabledServers.map((s) => s.id).sort().join(',')}`;
		if (healthCheckKey === key) return;
		healthCheckKey = key;

		untrack(() => {
			// Run health checks in background (don't await)
			mcpStore.runHealthChecksForServers(enabledServers, false).catch((error) => {
				console.warn('[layout] MCP health checks failed:', error);
			});
		});
	});

	// Monitor API key changes and redirect to error page if removed or changed when required
	$effect(() => {
		checkApiKey();
	});

	// Set up title update confirmation callback
	$effect(() => {
		conversationsStore.setTitleUpdateConfirmationCallback(
			async (currentTitle: string, newTitle: string) => {
				return new Promise<boolean>((resolve) => {
					titleUpdateCurrentTitle = currentTitle;
					titleUpdateNewTitle = newTitle;
					titleUpdateResolve = resolve;
					titleUpdateDialogOpen = true;
				});
			}
		);
	});
</script>

<svelte:head>
	{#if pwaAssetsHead.themeColor}
		<meta name="theme-color" content={pwaAssetsHead.themeColor.content} />
	{/if}

	{#if config().customCss}
		<style use:customCss></style>
	{/if}

	{#each pwaAssetsHead.links as link (link.href)}
		<link {...link} />
	{/each}

	<PwaMetaTags />
</svelte:head>

{#if inTwigShell}
	<!-- The frameless window's title bar: drag to move, double-click to
	     maximise, and (Windows) the window buttons. -->
	<TwigTitleBar win={twigWindow} />
{/if}

<!-- Outside every gate below, so the login page shows it too (TLS plan Q3). -->
<NotEncryptedBanner />

<!-- PWA update prompt -->
<div class="fixed right-4 bottom-4 z-9999 flex flex-col items-end gap-1">
	<PwaRefreshAlert
		needRefresh={$needRefresh || pwa.needRefreshByStorage}
		forceReload={pwa.needRefreshByStorage}
		{updateServiceWorker}
	/>
</div>

<Tooltip.Provider delayDuration={TOOLTIP_DELAY_DURATION}>
	<Toaster richColors />

	<!-- Pre-chat gate. The chat is never revealed until there is a live server
	     connection (and a session, when login is required). Loading and
	     connection-error states live HERE, on the loading screen — not inside the
	     chat window. Native shells can still reach server settings while
	     disconnected so they can point the app at a server. -->
	{#if !appReady}
		<RedstartLoadingScreen phase={loadingPhase} />
	{:else if authStore.authRequired && !authStore.user}
		<LoginForm />
	{:else if !(serverStore.props && !serverStore.error) && !(onNative && panelNav.isSettingsRoute)}
		<!-- `error` is null when the connect step never ran (no server found to
		     connect TO), which used to render a bare spinner with no way out.
		     `retrying`/`retriesExhausted` carry that case: keep the user informed
		     while we retry, then show Retry once we stop. -->
		<RedstartLoadingScreen
			phase="connecting"
			error={serverStore.error}
			{retrying}
			showRetry={retriesExhausted || !!serverStore.error}
			onRetry={retryConnect}
			onOpenSettings={onNative ? openServerSettings : undefined}
			localNetwork={localNetworkState === 'granted'
				? undefined
				: { state: localNetworkState, onAllow: allowLocalNetwork }}
		/>
	{:else if isArtifactWindow}
		<!-- A Twig artifact popout: the title bar above, the artifact's page,
		     and nothing of the app around it. -->
		<div class="app-shell flex h-dvh w-full flex-col overflow-hidden">
			{@render children?.()}
		</div>
	{:else}
		<Sidebar.Provider bind:open={sidebarOpen}>
			<div class="app-shell flex h-dvh w-full">
				<Sidebar.Root variant={pinned ? 'sidebar' : 'floating'} class="h-full"
					><SidebarNavigation bind:this={chatSidebar} /></Sidebar.Root
				>

				{#if sidebarTriggerShown}
					{#if mounted}
						<div in:fade={{ duration: 200 }}>
							<!-- z-900 keeps it over a page it overlaps. With Android's
							     band nothing reaches it, so it drops to z-40, under
							     dialogs and sheets (z-50): New task's full-screen
							     form had it sitting on its title. -->
							<Sidebar.Trigger
								class="transition-left absolute left-0 {triggerBand ? 'z-40' : 'z-900'} duration-200 ease-linear {sidebarOpen
									? 'left-[calc(var(--sidebar-width)+0.75rem)] max-md:hidden'
									: 'left-0!'}"
								style="translate: 1rem 1rem;"
							/>
						</div>
					{/if}
				{/if}

				{#if isDesktop}
					<DesktopIconStrip
						{sidebarOpen}
						onSearchClick={() => {
							if (chatSidebar?.activateSearchMode) {
								chatSidebar.activateSearchMode();
							}

							sidebarOpen = true;
						}}
					/>
				{/if}

				<Sidebar.Inset class="flex flex-1 flex-col overflow-hidden pt-[var(--twig-top-band,0px)]">
					{@render children?.()}
				</Sidebar.Inset>
			</div>
		</Sidebar.Provider>
	{/if}

	<DialogConversationTitleUpdate
		bind:open={titleUpdateDialogOpen}
		currentTitle={titleUpdateCurrentTitle}
		newTitle={titleUpdateNewTitle}
		onConfirm={handleTitleUpdateConfirm}
		onCancel={handleTitleUpdateCancel}
	/>
</Tooltip.Provider>

<svelte:window onkeydown={handleKeydown} bind:innerHeight bind:innerWidth />
