// =============================================================================
// Redstart Nest — renderer-side control-plane API
// =============================================================================
// The type every RedstartAPI method lives under, and typed access to the
// installed implementation (api/http.ts). Renderer code calls api() (throws
// loudly if no session is installed yet) or getAPI() (returns undefined) —
// the full API surface is documented in exactly one place.
// =============================================================================

import type {
  TlsStatus, TlsPatch,
  HardwareSpecs, WebFetchTool, CapabilityConfig, ToolGroup, ToolContextEstimate, RetrievalStatus,
  ExternalMcpServer, LlamaConfig, ClientApp, ControlPlaneState, StartupState, UpdateState, UpdateStatus,
  CatalogModel, ModelDetail, ModelDescription, ModelArtifact, LocalModelFile, DownloadProgress, ImageGenerationStatus, ImageCatalogModel, ImageRepoDetail, ImageProgress, ImageTransferProgress, SearchSort, VisionLookup, FitCheck, LaunchFit, SetupSuggestion, ModelPick } from '../types'

// browse:roots / browse:list shapes (daemon/admin/browse-routes.mjs).
export type BrowseRoot = {
  path: string
  label: string
  group?: 'library' | 'quick' | 'drive'
  kind?: 'library' | 'home' | 'folder' | 'drive'
  free?: number
  total?: number
}
export type BrowseEntry = {
  name: string
  kind: 'directory' | 'file'
  readable?: boolean
  writable?: boolean
  size?: number
  modified?: number
  /** Present only when listed with allFiles: does it match the extensions? */
  match?: boolean
}

export type RedstartAPI = {
  hardware: {
    scan: () => Promise<HardwareSpecs>
  }
  llama: {
    generateCommand: (config: LlamaConfig) => Promise<string>
    fit: (config: LlamaConfig) => Promise<LaunchFit>
    suggestSetup: (ask: { modelPath: string; kvCache?: string }) => Promise<SetupSuggestion>
    launch: (config: LlamaConfig) => Promise<{ success: boolean; error?: string; pid?: number }>
  }
  server: {
    stop: (config: LlamaConfig) => Promise<{ success: boolean }>
    status: (config: LlamaConfig) => Promise<{ running: boolean; health: string | null; pid?: number }>
    getIp: () => Promise<string>
    // Pushes updated tools settings (activeToolIds/disabledToolIds/
    // activeGroupIds/enabled) to an already-running server without a
    // restart. { live: false } when nothing is running to push to — not an
    // error, the next launch reads the saved profile fresh regardless.
    syncTools: (tools: LlamaConfig['tools']) => Promise<{ live: boolean }>
  }
  // The control plane's own exposure — read-only from the launcher.
  admin: {
    getControlPlane: () => Promise<ControlPlaneState>
    // The full status endpoint — active profile is
    // deliberately absent, see the comment above getFullStatus() in
    // ipc/admin.mjs for why; the model path is absent on the same privacy
    // stance server.mjs already takes for the event log.
    getStatus: () => Promise<{
      running: boolean
      /** The running model's file name (not the selected profile's), or null. */
      model?: string | null
      pid: number | null
      startedAt: number | null
      uptimeMs: number | null
      lastError: string | null
      port: number | null
      networkMode: boolean | null
      gateway: { port: number | null }
      mcp: { running: boolean }
      adminListener: ControlPlaneState
    }>
    // Rebinds the control plane immediately — an admin
    // flipping this may be doing it to recover access, so it never waits for
    // a restart. `host` is a bind address, not a boolean;
    // NetworkPanel.tsx's exposure toggle only ever sends '127.0.0.1' or '0.0.0.0'.
    // Rejected addresses (and a failed bind) restore the previous one and
    // report why in `error`; `state` is always the listener's state after
    // the call, success or not, so the caller never has to re-fetch.
    setBindHost: (host: string) => Promise<{ ok: boolean; error?: string; state: ControlPlaneState }>
    // Reconciled against the OS's own login-item record, not
    // just settings.json — see StartupState's own comment for why.
    getStartup: () => Promise<StartupState>
    // Owner-gated like every control-plane route. Persists to settings.json
    // AND calls app.setLoginItemSettings() so a later launch (background or
    // not) and the Startup toggle here never disagree with Windows' own
    // Task Manager view of it.
    setStartup: (startAtLogin: boolean) => Promise<StartupState>
    // The only way to stop the daemon now that the window no
    // longer means anything. Owner-gated. The daemon answers 200 and
    // THEN quits on the next tick, so this always resolves before the
    // connection drops — a caller does not need to treat a network error
    // here as ambiguous between "it worked" and "it crashed".
    shutdown: () => Promise<{ ok: boolean }>
    // The Windows auto-updater. `supported: false` on any install that does
    // not update itself (headless, dev, macOS). See UpdateState.
    getUpdate: () => Promise<UpdateState>
    // Turns the automatic checks on or off (settings.json autoUpdate).
    // Turning them on also starts a check.
    setUpdate: (enabled: boolean) => Promise<UpdateState & { error?: string }>
    // Checks now whatever the setting says. Resolves once GitHub has answered
    // and any download has started. Progress arrives as onUpdateStatus.
    checkUpdate: () => Promise<UpdateState & { error?: string }>
    // Restarts Nest into the downloaded update, for every client. Answers
    // before the daemon stops, like shutdown. ok: false when nothing is
    // downloaded yet.
    installUpdate: () => Promise<{ ok: boolean; error?: string }>
  }
  // The FolderPicker.tsx mechanism — one component behind
  // all nine former per-site pickers. Native picking (pickNative) is retired
  // along with IPC — roots/list/mkdir is the only picker there
  // is now, used identically by every caller.
  // The decision log and every account's standing grants (agent-runtime
  // Phase 2; daemon/ipc/approvals.mjs). Owner-only, like every method here.
  audit: {
    list: (opts?: { limit?: number; before?: string }) => Promise<{ records: PolicyRecord[]; more: boolean }>
  }
  approvals: {
    // null: the shared set used while login is off.
    listGrants: (username: string | null) => Promise<{ ok: true; grants: StandingGrant[] } | { ok: false; error: string }>
    revokeGrant: (id: string) => Promise<{ ok: true; tool: string } | { ok: false; error: string }>
  }
  // HTTPS on the LAN: the Network panel's "Secure address" (daemon/ipc/tls.mjs).
  // `token` goes in on set and never comes back; status.settings.hasToken says
  // whether one is stored.
  tls: {
    get: () => Promise<TlsStatus>
    set: (patch: TlsPatch) => Promise<{ ok: true; status: TlsStatus } | { ok: false; error: string; status: TlsStatus }>
    check: () => Promise<TlsStatus>
    retry: () => Promise<TlsStatus>
  }
  // Every account's background tasks (agent-runtime Phase 3; daemon/ipc/tasks.mjs).
  tasks: {
    list: () => Promise<{ tasks: TaskSummary[] }>
    cancel: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>
  }
  browse: {
    // The picker's sidebar: model libraries other tools keep, the usual
    // folders, then drives (free/total bytes when the drive answers).
    roots: () => Promise<BrowseRoot[]>
    // readable/writable are the daemon's own access() probe on
    // each path - best-effort and not a promise (a share can drop, and on
    // Windows W_OK reflects the read-only attribute rather than the ACL), but
    // a definite `false` is what lets the picker refuse a folder the daemon
    // cannot use while the admin is still looking at it.
    // extensions (e.g. ['gguf']) also returns matching files as kind 'file'.
    // allFiles also returns non-matching files, each with `match`.
    // size (files) and modified (ms) are metadata only, never contents.
    list: (opts: { path: string; extensions?: string[]; allFiles?: boolean; showHidden?: boolean }) => Promise<{ path: string; parent: string | null; entries: BrowseEntry[]; reason?: string; readable?: boolean; writable?: boolean }>
    mkdir: (opts: { path: string; name: string }) => Promise<{ ok: boolean; path?: string; error?: string }>
  }
  profiles: {
    list: () => Promise<string[]>
    save: (name: string, config: LlamaConfig) => Promise<boolean>
    load: (name: string) => Promise<LlamaConfig | null>
    delete: (name: string) => Promise<boolean>
    generateDefaults: (hardware: HardwareSpecs) => Promise<LlamaConfig[]>
    // The working settings, restored when the launcher opens (profiles.json `last`).
    getLast: () => Promise<{ profile: string | null; config: LlamaConfig } | null>
    setLast: (profile: string | null, config: LlamaConfig) => Promise<boolean>
  }
  tools: {
    listAll: () => Promise<{ builtinTools: WebFetchTool[], builtinGroups: ToolGroup[], builtinCapabilities: WebFetchTool[], clientApps: ClientApp[], userTools: WebFetchTool[], userGroups: ToolGroup[] }>
    addTool: (tool: Omit<WebFetchTool, 'builtIn'>) => Promise<boolean>
    deleteTool: (id: string) => Promise<boolean>
    addGroup: (group: Omit<ToolGroup, 'builtIn'>) => Promise<boolean>
    deleteGroup: (id: string) => Promise<boolean>
    applyConfig: (config: LlamaConfig) => Promise<boolean>
    retrievalStatus: (config: LlamaConfig) => Promise<RetrievalStatus>
    syncRetrieval: (config: LlamaConfig) => Promise<{ enabled: boolean; downloading?: boolean }>
  }
  settings: {
    getBinaryPath: () => Promise<string | null>
    setBinaryPath: (p: string | null) => Promise<boolean>
    getResolvedBinary: () => Promise<string | null>
    // Always resolves to a real path — the user's choice, or the provisioned
    // <Documents>\Redstart\Models default. Never null.
    getModelsDir: () => Promise<string>
    setModelsDir: (p: string | null) => Promise<string>
  }
  models: {
    publishers: () => Promise<{ id: string; label: string; note: string }[]>
    search: (opts: { query?: string; publisher?: string; limit?: number; sort?: SearchSort })
      => Promise<{ ok: boolean; models?: CatalogModel[]; error?: string }>
    detail: (repoId: string) => Promise<{ ok: boolean; detail?: ModelDetail; error?: string }>
    describe: (repoId: string) => Promise<{ ok: boolean; description?: ModelDescription | null; error?: string }>
    // Reads one quant's GGUF headers from Hugging Face (a few MB), so it runs only on a click.
    recommend: () => Promise<{ ok: boolean; picks?: ModelPick[]; error?: string }>
    checkFit: (req: { repoId: string; revision: string; artifact: ModelArtifact })
      => Promise<{ ok: boolean; fit?: FitCheck; error?: string }>
    local: () => Promise<{ ok: boolean; dir: string; files: LocalModelFile[]; error?: string }>
    diskSpace: () => Promise<{ ok: boolean; dir: string; freeBytes?: number; totalBytes?: number; error?: string }>
    deleteLocal: (name: string) => Promise<{ ok: boolean; error?: string }>
    download: (req: { repoId: string; revision: string | null; artifact: ModelArtifact })
      => Promise<{ ok: boolean; cancelled?: boolean; error?: string; result?: { modelPath: string; totalBytes: number } }>
    cancelDownload: () => Promise<{ ok: boolean; error?: string }>
    downloadStatus: () => Promise<{ active: boolean; repoId?: string; artifactId?: string }>
    // "Add vision" for a model already on disk (vision-finder.mjs). findVision
    // contacts Hugging Face, so it runs only on a click.
    findVision: (name: string) => Promise<VisionLookup>
    addVision: (name: string) => Promise<{ ok: boolean; cancelled?: boolean; error?: string; repoId?: string; projector?: string }>
    pairProjector: (req: { model: string; projector: string | null }) => Promise<{ ok: boolean; error?: string }>
  }
  github: { checkReleases: () => Promise<Record<string, string>> }
  auth: {
    getConfig: () => Promise<{ authRequired: boolean; hasOwner: boolean }>
    setRequired: (required: boolean) => Promise<boolean>
  }
  mcp: {
    listExternal: () => Promise<ExternalMcpServer[]>
    // Registration is validated in the main process — an external MCP server is
    // its own trust boundary, and this IPC channel is the only way into the
    // registry. `warnings` are non-blocking cautions to surface in the UI.
    // Passing an existing `id` upserts that entry instead of creating a new
    // one — this is also how editing a server works, there is no separate
    // update channel. `apiKey` is plaintext on the wire in (like Postgres's
    // connectionString) but never comes back out — see hasApiKey on
    // ExternalMcpServer. Blank/absent on an edit keeps the existing key.
    addExternal: (server: Omit<ExternalMcpServer, 'id' | 'hasApiKey'> & { id?: string; apiKey?: string | null }) => Promise<
      { ok: true; server: ExternalMcpServer; warnings: string[] } | { ok: false; error: string }
    >
    validateExternal: (url: string) => Promise<{ ok: boolean; error?: string; warnings: string[]; isRemote?: boolean }>
    removeExternal: (id: string) => Promise<boolean>
    // `id` resolves and decrypts a saved server's key server-side — the
    // renderer never holds it. `apiKey` inline is for testing a not-yet-saved
    // value from the add/edit form.
    testExternal: (server: { id?: string; url: string; apiKey?: string | null }) => Promise<{ ok: boolean; message: string }>
  }
  capabilities: {
    get: () => Promise<CapabilityConfig>
    setPostgres: (config: { connectionString?: string; maxRows?: number; enabled?: boolean }) => Promise<{ ok: boolean; error?: string }>
    testPostgres: (connectionString?: string) => Promise<{ ok: boolean; message: string }>
    setDocumentsFolder: (config: { outputDir?: string; enabled?: boolean }) => Promise<{ ok: boolean }>
    setSqlite: (config: { rootDir?: string; maxRows?: number; enabled?: boolean }) => Promise<{ ok: boolean }>
    estimateToolContext: (config: LlamaConfig) => Promise<ToolContextEstimate>
    setGit: (config: { rootDir?: string; enabled?: boolean }) => Promise<{ ok: boolean }>
    setFileSystem: (config: { enabled?: boolean; allowWrite?: boolean; allowDestructive?: boolean }) => Promise<{ ok: boolean }>
    setScholar: (config: { venueFilter?: string; enabled?: boolean }) => Promise<{ ok: boolean }>
    setWebSearch: (config: { searxngUrl?: string | null; braveApiKey?: string; clearBraveApiKey?: boolean }) => Promise<{ ok: boolean; error?: string }>
    setPython: (config: { maxKernels?: number; timeoutS?: number; workspaceCapMb?: number; accountCapMb?: number }) => Promise<{ ok: boolean; error?: string }>
    installPython: () => Promise<{ ok: boolean; error?: string }>
    // Catalog-only per capability (master plan Phase 3.1); null = the default.
    setDeferred: (config: { id: string; deferred: boolean | null }) => Promise<{ ok: boolean; error?: string }>
    // Shared Documents' folder (master plan 6.2); { clear: true } removes it.
    setSharedDocuments: (config: { rootDir?: string; clear?: boolean }) => Promise<{ ok: boolean; error?: string }>
    // Image generation (ipc/image-generation.mjs).
    imageGeneration: () => Promise<ImageGenerationStatus>
    setImageGeneration: (config: { model?: string | null; backend?: ImageGenerationStatus['backend']; timeoutS?: number }) => Promise<{ ok: boolean; error?: string }>
    installImageEngine: () => Promise<{ ok: boolean; error?: string }>
    searchImageModels: (opts: { query?: string; publisher?: string; sort?: SearchSort; family?: string }) => Promise<{ ok: boolean; error?: string; results: ImageCatalogModel[] }>
    imageRepo: (repoId: string) => Promise<ImageRepoDetail>
    downloadImageModel: (req: { repoId: string; rfilename: string; family: string }) => Promise<{ ok: boolean; error?: string; cancelled?: boolean; file?: string }>
    cancelImageDownload: () => Promise<{ ok: boolean }>
    deleteImageModel: (file: string) => Promise<{ ok: boolean; error?: string }>
  }
  plugins: {
    list: () => Promise<PluginSummary[]>
    get: (id: string) => Promise<(PluginSummary & { tools: PluginToolInfo[] }) | null>
    // Fetches/resolves the source and probes it. Nothing is persisted — see
    // confirmInstall. `env` values are plaintext for this one round trip only.
    install: (req: {
      id: string
      // `constraints` narrow a dependency's version on top of the package's
      // own ranges: "zod@^3" for npm, "mcp<2" for pypi. Validated server-side.
      source: { kind: 'npm'; packageName: string; version: string; constraints?: string[] }
        // Installed via uv, not npm. Field is `identifier` (pypi's
        // own term, matches the registry API's package entries) rather than
        // `packageName`, so the source object's own shape says which
        // resolver it needs.
        | { kind: 'pypi'; identifier: string; version: string; constraints?: string[] }
        | { kind: 'command'; command: string; args?: string[] }
        | { kind: 'path'; path: string }
      env?: Record<string, { value: string; isSecret: boolean }>
      timeoutMs?: number
    }) => Promise<
      { ok: true; tools: PluginToolInfo[]; resolvedCommand: string; resolvedArgs: string[]
        resolvedVersion: string | null; integrity: string | null; installDir: string | null; runAsNode: boolean }
      // Two distinct failure shapes, both real: the npm/probe pipeline
      // (daemon/plugin-install.mjs) reports { reason, detail }; the
      // handler's own up-front validation (bad id, id already installed,
      // malformed source, ...) goes through ipc/plugins.mjs's shared
      // refuse() helper and reports { error } instead.
      | { ok: false; reason: string; detail?: string }
      | { ok: false; error: string }
    >
    cancelInstall: () => Promise<{ ok: boolean; error?: string }>
    installStatus: () => Promise<{ active: boolean; id?: string }>
    // Persists the reviewed entry. Always saved enabled:false regardless of
    // what is sent — enabling is a separate, deliberate act.
    confirmInstall: (entry: {
      id: string; displayName?: string
      source: { kind: 'npm' | 'pypi' | 'path' | 'command' } & Record<string, unknown>
      resolvedCommand: string; resolvedArgs: string[]
      resolvedVersion: string | null; integrity: string | null; installDir: string | null; runAsNode: boolean
      timeoutMs?: number
      tools: PluginToolInfo[]
      env?: Record<string, { value: string; isSecret: boolean }>
    }) => Promise<{ ok: boolean; error?: string }>
    setEnabled: (id: string, enabled: boolean) => Promise<{ ok: boolean; error?: string }>
    // Display only. The id — the ban handle and the tools' namespace prefix —
    // is deliberately not renameable; see setPluginDisplayName in ipc/plugins.mjs.
    setDisplayName: (id: string, displayName: string) => Promise<{ ok: boolean; error?: string; displayName?: string }>
    setClass: (id: string, toolName: string, cls: PluginToolInfo['class']) => Promise<{ ok: boolean; error?: string }>
    setClasses: (id: string, toolNames: string[], cls: PluginToolInfo['class']) => Promise<{ ok: boolean; updated?: number; error?: string }>
    uninstall: (id: string) => Promise<{ ok: boolean; folderRemoved?: boolean; error?: string }>
    test: (id: string) => Promise<{ ok: boolean; message: string }>
    search: (opts: { query?: string; cursor?: string }) => Promise<
      { ok: true; entries: RegistrySearchResult[]; nextCursor: string | null } | { ok: false; error: string }
    >
    /** Which plugin runtimes this machine has: versions only, never a path. */
    runtimes: () => Promise<PluginRuntimes>
  }
  events: {
    onTokensPerMinute: (cb: (tpm: number) => void) => void
    offTokensPerMinute: () => void
    onServerLog: (cb: (line: string) => void) => void
    offServerLog: () => void
    // `error`: why it stopped, when nobody asked it to (a model that failed
    // to load, in plain words; model-compat.mjs explainLoadFailure).
    onServerStopped: (cb: (info?: { error?: string }) => void) => void
    offServerStopped: () => void
    // Broadcast to every SSE subscriber on a successful launch, from
    // whichever client launched it — see useServerLifecycle.ts, which is
    // the only thing this is for: a client that did NOT launch the server
    // (a second tab, or the Electron window while admingate launches from a
    // phone) has no other way to learn a launch just happened. Mirrors
    // server:stopped, which already covered the reverse direction.
    onServerStarted: (cb: () => void) => void
    offServerStarted: () => void
    onModelDownloadProgress: (cb: (p: DownloadProgress) => void) => void
    offModelDownloadProgress: () => void
    // The chat model paused for image generation, and back (ipc/server.mjs).
    onServerSuspended: (cb: () => void) => void
    offServerSuspended: () => void
    onServerResumed: (cb: () => void) => void
    offServerResumed: () => void
    onImageProgress: (cb: (p: ImageProgress) => void) => void
    offImageProgress: () => void
    onImageDownloadProgress: (cb: (p: ImageTransferProgress) => void) => void
    offImageDownloadProgress: () => void
    onImageRuntimeProgress: (cb: (p: ImageTransferProgress) => void) => void
    offImageRuntimeProgress: () => void
    onPluginInstallProgress: (cb: (p: PluginInstallProgress) => void) => void
    offPluginInstallProgress: () => void
    // Every change in the updater's state, to every admin UI. A remote admin
    // has no tray, so this is how they learn an update is ready.
    onUpdateStatus: (cb: (s: UpdateStatus) => void) => void
    offUpdateStatus: () => void
  }
}

// --- Plugin types -------------------------------------------------------
// Kept here (not usePlugins.ts) so the IPC surface and its payload shapes live
// in one place, the same way every other namespace above does. usePlugins.ts
// re-exports these under its own names for tab/component call sites.

/**
 * One line of the decision log (logger.mjs logPolicy): what policy decided.
 * Never arguments, paths or summaries; only these fields.
 */
export type PolicyRecord = {
  t: string
  event: 'approval.denied' | 'approval.refused' | 'grant.added' | 'grant.revoked' | 'launch_profile.saved'
  account?: string
  tool?: string
  decision?: string
  grantId?: string
  capability?: string
  role?: string
  by?: string
  source?: string
}

/** One background task as the owner sees it (daemon/ipc/tasks.mjs): the record, never its content. */
export type TaskSummary = {
  id: string
  account: string | null
  status: 'queued' | 'running' | 'waiting_user' | 'waiting_approval' | 'waiting_model' | 'done' | 'failed' | 'cancelled'
  waitingFor: 'question' | 'continue' | 'approval' | 'model' | null
  tool: string | null
  error: string | null
  createdAt: number
  updatedAt: number
  endedAt: number | null
}

/** A standing grant ("Always allow") on the server (approval-grants.mjs). */
export type StandingGrant = {
  id: string
  tool: string
  scope: null
  createdAt: number
  source: 'card' | 'import'
}

export type PluginSummary = {
  id: string
  displayName: string
  source: { kind: 'npm' | 'pypi' | 'path' | 'command'; packageName?: string; identifier?: string; version?: string; constraints?: string[]; path?: string; command?: string } | null
  resolvedVersion: string | null
  enabled: boolean            // registry master switch (Plugins tab), NOT activeToolIds
  allowWrite: boolean
  allowDestructive: boolean
  toolCount: number
  // Of toolCount, how many actually reach tools/list right now — purely a
  // function of classification + this plugin's write/destructive policy, NOT
  // of whether any profile has activated it. A fresh install is 0 until
  // classified (every discovered tool starts 'destructive', D-b).
  advertisedCount: number
  hasSecret: boolean
  lastError: string | null
  lastErrorAt: string | null
  installedAt: string | null
  lastHandshakeAt: string | null
}

export type PluginToolInfo = {
  name: string
  description: string
  class: 'read' | 'write' | 'destructive' | 'network'
  inputSchema?: Record<string, unknown>
}

export type PluginInstallProgress = {
  id: string
  state: 'resolving' | 'installing' | 'probing' | 'done' | 'error'
  message?: string
}

export type PluginRuntimes = {
  npm: { ok: true; version: string; nodeVersion?: string } | { ok: false }
  uv: { ok: true; version: string } | { ok: false }
}

export type RegistrySearchResult = {
  /** The registry's canonical reverse-DNS identifier, e.g. io.github.artokun/comfyui-mcp. */
  name: string
  /** What a person should see: the registry's own `title` where it has one, else derived. */
  suggestedDisplayName: string
  /** The registry's own human title, when the publisher gave one. */
  title?: string
  /** "j0hanz on GitHub" or "pulsemcp.com", read from the verified namespace. */
  publisher: string
  /** When this version was last updated in the registry (ISO), or null. */
  updatedAt: string | null
  /** Absolute https links only; the daemon drops any other scheme. */
  repositoryUrl?: string
  websiteUrl?: string
  /** A remote-only server's https address, for Tools > External MCP. */
  remoteUrl?: string
  description: string
  packageName?: string
  version?: string
  // Which install source kind this result needs ('npm' vs 'pypi') —
  // the two resolvers are not interchangeable, so picking a result has to
  // route to the right one. Absent/other values (oci, mcpb, ...) never reach
  // an installable verdict, so the renderer never needs to branch on them.
  registryType?: string
  verdict: { state: 'installable' | 'needs-setup' | 'needs-runtime' | 'unsupported'; reason?: string }
  fields: { name: string; description: string; format: string; isRequired: boolean; isSecret: boolean; default?: unknown; placeholder?: string }[]
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------
// ONE implementation of the type above now: api/http.ts, installed by
// AdminGate.tsx once it has a session. Every caller — a browser tab, the
// Electron window — is an HTTP client of the admin listener; there is no
// second transport to choose between any more.
//
// This module used to also hold a preload-bridge implementation
// (`window.redstartAPI`, set only inside Electron) and the
// activeTransport()/isRemote()/isDaemonLocal() predicates that branched on
// which one was live. All retired with the bridge itself — "the Electron UI
// is a client of the daemon, like Twig."

let httpApi: RedstartAPI | undefined

/**
 * Install the HTTP implementation.
 *
 * Called once by the shell after it has a session. Kept as an injection rather
 * than constructed here so this module stays free of session handling — a
 * detail that only exists for one of the two transports.
 */
export const setHttpAPI = (impl: RedstartAPI | undefined): void => { httpApi = impl }

export const getAPI = (): RedstartAPI | undefined => httpApi

export const api = (): RedstartAPI => {
  const a = getAPI()
  if (!a) throw new Error('No transport available — no session has been established yet')
  return a
}
