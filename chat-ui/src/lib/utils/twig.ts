import type { OpenAIToolDefinition } from '$lib/types';

/**
 * Bridge to the Redstart Twig (Windows) desktop shell.
 *
 * When the chat-ui runs inside Twig, its preload exposes `window.redstartTwigAPI`.
 * The `fs` surface lets the chat-ui execute `fs_*` tool calls against a folder on
 * the user's own machine — the "Claude Desktop" model — instead of running them
 * on the remote Redstart Nest server. On plain web / Android these helpers return
 * null and callers fall back to the normal server-side path.
 */

/** MCP-shaped result returned by the local fs tool executor. */
export interface TwigFsResult {
	isError?: boolean;
	content?: Array<{ type: string; text: string }>;
}

export interface TwigFsApi {
	/**
	 * OpenAI-shaped tool definitions, plus the class of each one
	 * ('read' | 'write' | 'destructive'). Empty until the user grants a folder.
	 *
	 * The array form is what older Twig builds return; the chat-ui ships
	 * independently of the desktop shell, so both shapes stay supported. The
	 * classes matter because these tools never travel over MCP — there is
	 * nowhere in an OpenAI function definition to put an annotation, and
	 * fs_delete_file must never become "always allowed".
	 */
	getTools: () => Promise<
		OpenAIToolDefinition[] | { tools: OpenAIToolDefinition[]; classes?: Record<string, string> }
	>;
	/** Execute an fs_* tool locally against the granted folder. */
	execute: (name: string, args: unknown) => Promise<TwigFsResult>;
	/** Prompt the user to grant a folder; resolves with the chosen root. */
	pickRoot: () => Promise<{ rootDir: string | null }>;
	/** Current granted root, or null if none. */
	getRoot: () => Promise<{ rootDir: string | null }>;

	/**
	 * Structured explorer API, mirroring Redstart Nest's /files/* shapes so one
	 * component can browse either machine. Optional throughout: an older Twig
	 * predates these channels, and the Files tab hides the local view when they
	 * are absent rather than calling something that does not exist.
	 *
	 * These resolve with `{ error }` instead of rejecting — the bridge cannot
	 * carry an Error across IPC — so callers convert. See file-browser.ts.
	 */
	browse?: (path: string) => Promise<{ path: string; entries: LocalFileEntry[]; error?: string }>;
	preview?: (path: string) => Promise<{ text: string; truncated: boolean; error?: string }>;
	mkdir?: (path: string) => Promise<{ path?: string; error?: string }>;
	move?: (from: string, to: string) => Promise<{ path?: string; error?: string }>;
	trash?: (
		path: string
	) => Promise<{ path?: string; recoverable?: string; hint?: string; error?: string }>;
}

/** One row in the local folder listing. Same shape the server's explorer uses. */
export interface LocalFileEntry {
	name: string;
	path: string;
	type: 'file' | 'folder';
	size: number | null;
	modified: string;
	previewable: boolean;
}

/** A local stdio MCP server entry as configured in twig-mcp.json. */
export interface TwigMcpServerEntry {
	id: string;
	command: string;
	args: string[];
	running: boolean;
}

export interface TwigMcpApi {
	/** List servers configured in the desktop-local twig-mcp.json. */
	list: () => Promise<TwigMcpServerEntry[]>;
	/** Spawn (or reuse) the child process for a configured server. */
	start: (id: string) => Promise<{ ok: boolean; error?: string }>;
	/** Stop a running server (no crash-restart follows a deliberate stop). */
	stop: (id: string) => Promise<{ ok: boolean }>;
	/** Send one serialized JSON-RPC message; main appends the newline frame. */
	send: (id: string, line: string) => Promise<{ ok: boolean; error?: string }>;
	/** Add or replace a server entry in twig-mcp.json. */
	add: (
		id: string,
		config: { command: string; args?: string[]; env?: Record<string, string> }
	) => Promise<{ ok: boolean; error?: string }>;
	/** Remove a server entry from twig-mcp.json (stops it if running). */
	remove: (id: string) => Promise<{ ok: boolean }>;
	/** Subscribe to whole JSON-RPC lines from the child; returns unsubscribe. */
	onMessage: (id: string, callback: (line: string) => void) => () => void;
	/** Subscribe to child exit events; returns unsubscribe. */
	onExit: (
		id: string,
		callback: (info: { code?: number | null; signal?: string | null; error?: string }) => void
	) => () => void;
}

export interface TwigShellApi {
	/**
	 * Keep the native window chrome in step with the app: report the theme and
	 * the background colour it is actually painting.
	 *
	 * `background` is optional so an older Twig shell (which ignores the second
	 * argument and uses its own hardcoded colour) still works — the two apps ship
	 * separately. Any CSS colour string; the shell parses it.
	 */
	setTheme: (theme: 'light' | 'dark' | 'system', background?: string) => Promise<void>;
}

/**
 * The Tauri shell's window (redstart-twig/desktop/shell/src/bridge.js). The
 * window has no OS frame on Windows, so the page draws the title bar and its
 * buttons. On macOS the native traffic lights stay and `drawsControls` is false.
 */
export interface TwigWindowApi {
	drawsControls: boolean;
	minimize: () => Promise<void>;
	toggleMaximize: () => Promise<void>;
	close: () => Promise<void>;
	startDragging: () => Promise<void>;
	isMaximized: () => Promise<boolean>;
}

/** What Settings → Updates shows. */
export interface TwigUpdateStatus {
	/** False on a dev run or a platform the shell does not update. */
	supported: boolean;
	/** Automatic checks (every 6 hours). Check now works either way. */
	auto: boolean;
	state: 'idle' | 'checking' | 'downloading' | 'ready' | 'error';
	/** The version being downloaded, or ready to install. */
	version: string | null;
	error: string | null;
	checkedAt: number | null;
	/** The running version. */
	current: string;
}

export interface TwigUpdatesApi {
	status: () => Promise<TwigUpdateStatus>;
	checkNow: () => Promise<TwigUpdateStatus>;
	setAuto: (on: boolean) => Promise<TwigUpdateStatus>;
	/**
	 * Desktop: Restart to update (closes Twig, installs, starts it again).
	 * Android: hands the APK to Android's installer, which asks the person to
	 * confirm; rejects "install-not-allowed: …" (and opens the switch) until
	 * Twig may install apps.
	 */
	install: () => Promise<void>;
	onStatus: (cb: (status: TwigUpdateStatus) => void) => () => void;
}

/**
 * Artifact popouts: a second Twig window with the artifact's own page in it
 * (`#/artifacts/<id>?window=1`), where a browser would open a tab. One per
 * artifact. The agent's writes are seen in the main window, which passes them
 * on with `changed`; the popout hears them through `onChanged`.
 */
export interface TwigArtifactsApi {
	/** Open the artifact's window, or bring the open one forward. Main window only. */
	popout: (id: string, title?: string) => Promise<boolean>;
	/** Tell its window (if one is open) the artifact changed. Main window only. */
	changed: (id: string) => Promise<boolean>;
	/** Close its window: from the main window, or a popout closing itself. */
	close: (id: string) => Promise<boolean>;
	/** In a popout: the main window says this artifact changed. Returns unsubscribe. */
	onChanged: (cb: (id: string) => void) => () => void;
}

/**
 * Whether this page is an artifact popout window rather than the app: the
 * layout then shows only the title bar and the artifact. Read once, at load,
 * so navigating inside the window (to a fork, say) keeps it a window.
 */
export const isArtifactWindow: boolean =
	typeof location !== 'undefined' && /[?&]window=1(&|$)/.test(location.hash);

/**
 * Android 17's local network permission (Twig for Android only). Without it
 * nothing on the LAN answers the app, Nest's https name included, since it
 * resolves to a LAN address. States are Android's as Tauri reports them:
 * 'prompt' is never asked, 'prompt-with-rationale' denied once (may ask
 * again), 'denied' is "don't ask again" (only Settings can change it).
 */
export type LocalNetworkState = 'granted' | 'prompt' | 'prompt-with-rationale' | 'denied';

/**
 * The shell's discovery interface (desktop: twigd's network.mjs; Android: the
 * shell's network.rs). The permission methods exist on Android only.
 */
export interface TwigNetworkApi {
	getLocalNetworkInfo: () => Promise<{ ip: string; subnet: string; gateway: string }>;
	scanForServers: (options: {
		subnet: string;
		timeout?: number;
	}) => Promise<{ servers: Array<{ url: string; ip: string; port: number; secure?: boolean }> }>;
	permission?: () => Promise<{ state: LocalNetworkState }>;
	requestPermission?: () => Promise<{ state: LocalNetworkState }>;
	openSettings?: () => Promise<void>;
}

/**
 * Twig for Android's file saving: the bytes (base64) go to the phone's
 * Downloads. Resolves with the name Android gave the file (it adds " (1)" to
 * a name already taken). Desktop Twig has no such namespace: its WebView
 * downloads `<a download>` clicks itself.
 */
export interface TwigFilesApi {
	save(file: { name: string; mime: string; data: string }): Promise<{ name: string }>;
}

interface TwigApi {
	/** Twig for Android sets this; desktop Twig says it in `shell.platform`. */
	platform?: 'android';
	files?: TwigFilesApi;
	network?: TwigNetworkApi;
	artifacts?: TwigArtifactsApi;
	fs?: TwigFsApi;
	mcp?: TwigMcpApi;
	shell?: TwigShellApi;
	window?: TwigWindowApi;
	updates?: TwigUpdatesApi;
}

function twigApi(): TwigApi | null {
	if (typeof window === 'undefined') return null;
	return (window as Window & { redstartTwigAPI?: TwigApi }).redstartTwigAPI ?? null;
}

/** The Twig window controls, or null outside the Tauri Twig shell. */
export function twigWindowApi(): TwigWindowApi | null {
	return twigApi()?.window ?? null;
}

/** Twig's artifact popouts, or null outside the Tauri Twig shell (or an older one). */
export function twigArtifactsApi(): TwigArtifactsApi | null {
	return twigApi()?.artifacts ?? null;
}

/**
 * The mascot the page shows (greeting, login, loading screen): the bird on its
 * twig inside Twig, the bird in its nest everywhere else. The chat UI is one
 * build for both apps, so it picks at runtime. tooling/make-mascot-assets.mjs
 * writes both files.
 */
export function mascotSrc(): string {
	return twigApi() ? '/redstart-twig.svg' : '/redstart.svg';
}

/**
 * Running inside Redstart Twig (desktop or Android): the shell injected
 * `window.redstartTwigAPI`. Twig talks to a Nest elsewhere on the network, so
 * API paths need the configured server URL and the app must find or be told
 * where that is. In a browser the page is served BY Nest and none of that
 * applies.
 */
export function inTwig(): boolean {
	return twigApi() !== null;
}

/**
 * The `redstart_client` id this page sends: 'twig' inside Twig, else null.
 * Nest places tools by it (client-tool placement, connector-contract §3), and
 * only narrows: with no `fs_*` tools in the request (no folder granted, or
 * Android) it changes nothing. A browser tab is Nest's own page: no id.
 */
export function redstartClientId(): 'twig' | null {
	return inTwig() ? 'twig' : null;
}

/** Which Twig, or null outside one. */
export function twigPlatform(): 'windows' | 'macos' | 'android' | null {
	const api = twigApi() as (TwigApi & { shell?: { platform?: 'windows' | 'macos' } }) | null;
	if (!api) return null;
	return api.platform ?? api.shell?.platform ?? 'windows';
}

/**
 * Whether the composer may focus itself. On a phone, focus opens the
 * keyboard, which covers half the screen, so Twig for Android focuses it only
 * when the person asked for a new chat (`newChat`: the navigation carried
 * `?new_chat`), not on app start, on opening a chat or when a reply ends.
 * Everywhere else it keeps focusing as before.
 */
export function composerMayFocus(newChat = false): boolean {
	return newChat || twigPlatform() !== 'android';
}

/**
 * An overlay the page draws over itself that Escape closes: bits-ui's
 * dialogs, sheets, menus, popovers and selects all mark their open content.
 */
const OPEN_OVERLAY =
	'[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"], [role="listbox"][data-state="open"], [data-slot$="-content"][data-state="open"]';

export interface BackContext {
	/** document.querySelector, so a test can stand in for the DOM. */
	query: (selector: string) => Element | null;
	/** Sends Escape to whatever has focus (bits-ui closes its top layer on it). */
	escape: () => void;
	sidebarOpen: boolean;
	closeSidebar: () => void;
	/** The Navigation API's canGoBack: whether this tab has a screen to go back to. */
	canGoBack: boolean;
	goBack: () => void;
}

/**
 * What the phone's Back does, innermost first: close an open overlay, else
 * the sidebar, else go back a screen. False when there is nothing to undo;
 * the shell then sends the app to the background (MainActivity.kt).
 */
export function backStep(ctx: BackContext): boolean {
	if (ctx.query(OPEN_OVERLAY)) {
		ctx.escape();
		return true;
	}
	if (ctx.sidebarOpen) {
		ctx.closeSidebar();
		return true;
	}
	if (ctx.canGoBack) {
		ctx.goBack();
		return true;
	}
	return false;
}

/**
 * Twig for Android: answers the phone's Back gesture. The shell calls
 * `window.__redstartTwigBack()` on every Back and leaves only on false.
 * Returns the uninstaller.
 */
export function onTwigBack(sidebar: { open: () => boolean; close: () => void }): () => void {
	const w = window as Window & {
		__redstartTwigBack?: () => boolean;
		navigation?: { canGoBack?: boolean };
	};
	w.__redstartTwigBack = () =>
		backStep({
			query: (s) => document.querySelector(s),
			escape: () =>
				(document.activeElement ?? document).dispatchEvent(
					new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
				),
			sidebarOpen: sidebar.open(),
			closeSidebar: sidebar.close,
			canGoBack: w.navigation?.canGoBack ?? history.length > 1,
			goBack: () => history.back()
		});
	return () => {
		delete w.__redstartTwigBack;
	};
}

/** Twig for Android's file saving, or null anywhere else. */
export function twigFilesApi(): TwigFilesApi | null {
	return twigApi()?.files ?? null;
}

/** The shell's discovery interface, or null outside Twig. */
export function twigNetworkApi(): TwigNetworkApi | null {
	return twigApi()?.network ?? null;
}

/**
 * The local network permission before connecting: asks Android's dialog only
 * if it has never been answered, so the connect loop's retries never re-ask.
 * 'granted' anywhere the permission does not exist (desktop, browser, Android
 * below 17), and if the shell cannot say: the connection attempt then fails
 * or succeeds on its own, as it always has.
 */
export async function ensureLocalNetwork(): Promise<LocalNetworkState> {
	const net = twigNetworkApi();
	if (!net?.permission) return 'granted';
	try {
		let { state } = await net.permission();
		if (state === 'prompt' && net.requestPermission) ({ state } = await net.requestPermission());
		return state;
	} catch {
		return 'granted';
	}
}

/** Twig's updater, or null outside the Tauri Twig shell. */
export function twigUpdatesApi(): TwigUpdatesApi | null {
	return twigApi()?.updates ?? null;
}

/** The Twig fs bridge, or null when not running inside the Twig desktop shell. */
export function twigFsApi(): TwigFsApi | null {
	if (typeof window === 'undefined') return null;
	const api = (window as Window & { redstartTwigAPI?: TwigApi }).redstartTwigAPI;
	return api?.fs ?? null;
}

/**
 * The Twig local-MCP bridge, or null outside the Twig desktop shell.
 * Null on phone/web is the feature gate: without the bridge the UI never
 * offers local servers and createTransport can never be asked for stdio.
 */
export function twigMcpApi(): TwigMcpApi | null {
	if (typeof window === 'undefined') return null;
	const api = (window as Window & { redstartTwigAPI?: TwigApi }).redstartTwigAPI;
	return api?.mcp ?? null;
}

/** The Twig window-chrome bridge, or null outside the Twig desktop shell. */
export function twigShellApi(): TwigShellApi | null {
	if (typeof window === 'undefined') return null;
	const api = (window as Window & { redstartTwigAPI?: TwigApi }).redstartTwigAPI;
	return api?.shell ?? null;
}
