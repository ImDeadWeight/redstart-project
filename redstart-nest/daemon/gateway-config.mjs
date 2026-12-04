// Tool gateway config builder + live-refresh.
//
// buildGatewayConfig resolves a profile's tool settings (group/tool IDs, plus
// the globally-configured capability providers) into the flat config the
// gateway and MCP server consume. It is pure over its inputs — every
// collaborator is imported directly, so it takes no injected deps.
//
// createRefreshLiveToolsConfig closes over the live `serverState` (owned by
// index.mjs) and returns the no-arg refreshLiveToolsConfig used as a dep by the
// capabilities/tools IPC handlers, so a capability config change takes effect on
// an already-running server without a restart.
//
// Note: tools-gateway.mjs RUNS the gateway (proxy, auth, allow-list, system
// context) and CONSUMES this config; this module PRODUCES it. No overlap.
import * as fs from 'fs'
import * as path from 'path'
import { configDir } from './platform-paths.mjs'
import { runtimeDir } from './python-runtime.mjs'
import { BUILTIN_TOOLS, BUILTIN_GROUPS, BUILTIN_CAPABILITIES, expandDisabledToolIds } from './tools-definitions.mjs'
import { getUserTools, getUserGroups, getCapabilities, getDeferralOverrides } from './tools-storage.mjs'
import { deferredCapabilities } from './tool-deferral.mjs'
import { updateGatewayConfig, getGatewayPort } from './tools-gateway.mjs'
import { updateMcpConfig } from './mcp-server.mjs'
import { syncFilesystemProvider } from './filesystem-mcp-provider.mjs'
import { decryptSecret } from './secrets.mjs'
import { listPlugins } from './plugin-registry.mjs'
import { syncPluginProviders, stopAllPlugins } from './plugin-provider.mjs'
import { resolveEngine } from './web-search-engines.mjs'
import { retrievalOnFor } from './tool-filter.mjs'
import { toolTextArmOf } from './tool-text-arms.mjs'

// The general web search engine for this profile (web_search source "web").
//
// Choice per profile, connection global: the admin picks an engine for each
// profile, and says once where SearXNG lives / what the Brave key is. Absent
// choice, an unknown value, or a chosen engine with no connection all resolve
// to { kind: 'none' } — OFF is the default and the fail direction (plan D1).
// A key that fails to decrypt is also off, logged, never a half-configured
// engine.
function searchEngineFor(toolSettings, capabilities) {
  const choice = toolSettings?.webSearchEngine
  const conn = capabilities?.web_search || {}
  let braveApiKey = null
  if (choice === 'brave' && conn.braveApiKeyEnc) {
    try { braveApiKey = decryptSecret(conn.braveApiKeyEnc) } catch {
      // Nothing from the error is logged, not even its code: a decrypt failure is
      // derived from handling the ciphertext, and this log is plaintext on disk.
      console.warn('Failed to decrypt the Brave Search API key; web search engine is off.')
    }
  }
  return resolveEngine(choice, { searxngUrl: conn.searxngUrl, braveApiKey })
}

// Tool retrieval's per-profile setting, carried through to the gateway.
//
// ON by default since 2026-11-18, per profile; only an explicit `false` turns
// it off (tool-filter.mjs retrievalOnFor). On means the catalog (master plan
// 3.3): the deferred tools leave the list and are reached through
// search_tools and call_tool. `enabled` is the only field read; a profile's
// older fields (mode, scorer, growth, textVersion, the floors, minTools,
// callTool) tuned per-turn selection and are ignored where they lie.
function retrievalSettings(llamaConfig) {
  return { enabled: retrievalOnFor(llamaConfig?.tools) }
}

export function buildGatewayConfig(llamaConfig) {
  const toolSettings = llamaConfig?.tools

  // Server-enforced tool bans. The admin disables capability/tool IDs at the
  // profile level; expand them to the concrete MCP function names the model
  // sees so the gateway can strip them from every completions request.
  const disabledTools = expandDisabledToolIds(toolSettings?.disabledToolIds)

  // Which capabilities are catalog-only (master plan Phase 3.1), resolved once
  // here so nothing reads tools.json per request. It narrows a request only
  // while tool retrieval is on.
  const deferred = deferredCapabilities({
    builtinIds: BUILTIN_CAPABILITIES.map((c) => c.id),
    pluginIds: listPlugins().map((p) => p.id),
    overrides: getDeferralOverrides(),
  })

  const allTools = [
    ...BUILTIN_TOOLS.map(t => ({ ...t, builtIn: true })),
    ...getUserTools(),
  ]
  const allGroups = [
    ...BUILTIN_GROUPS.map(g => ({ ...g, builtIn: true })),
    ...getUserGroups(),
  ]

  if (!toolSettings?.enabled) {
    return {
      disabledTools,
      deferredCapabilities: deferred,
      toolRetrieval: retrievalSettings(llamaConfig),
      toolTextArm: toolTextArmOf(llamaConfig?.toolTextArm),
      ctxSize: llamaConfig?.ctxSize,
      webFetch: { enabled: false, whitelistEnabled: true, allowedBaseUrls: [], activeTools: [], maxFetchTokens: 2000, searchEngine: { kind: 'none' } },
      postgres: { enabled: false },
      documents: { enabled: false },
      sqlite: { enabled: false },
      vault:     { enabled: false },
      fileSystem: { enabled: false },
      git:       { enabled: false },
      scholar: { enabled: false },
      python: { enabled: false },
      imageGeneration: { enabled: false },
      memory: { enabled: false },
      documentSearch: { enabled: false },
      artifacts: { enabled: false },
      assignments: { enabled: false },
      launchProfiles: { enabled: false },
      ...Object.fromEntries(listPlugins().map((p) => [p.id, { enabled: false, isPlugin: true }])),
    }
  }

  const toolIdSet = new Set(toolSettings.activeToolIds || [])

  // Add all tool IDs from active groups
  for (const groupId of (toolSettings.activeGroupIds || [])) {
    const group = allGroups.find(g => g.id === groupId)
    if (group) group.toolIds.forEach(id => toolIdSet.add(id))
  }

  const allowedBaseUrls = []
  const activeTools = []
  for (const id of toolIdSet) {
    const tool = allTools.find(t => t.id === id)
    if (tool?.baseUrl) {
      allowedBaseUrls.push(tool.baseUrl)
      // `id` rides along so a role can narrow the web sources it permits by id
      // (permissions.mjs). Without it the only handle on a source here is its
      // display name or base URL, neither of which is a stable identifier.
      activeTools.push({ id: tool.id, name: tool.name, baseUrl: tool.baseUrl, description: tool.description || '' })
    }
  }

  // A capability is active for this profile when its card is enabled for the
  // profile (activeToolIds) AND it has whatever it needs to run (a folder or a
  // connection string). The stored per-capability `enabled` flag is vestigial —
  // it still exists in tools.json for back-compat but no longer gates anything;
  // the card's Enable/Disable button writes to activeToolIds instead.
  const capabilities = getCapabilities()

  const postgresWanted = toolIdSet.has('postgres') && !!capabilities.postgres.connectionStringEnc
  let postgresConnectionString = null
  if (postgresWanted) {
    try {
      postgresConnectionString = decryptSecret(capabilities.postgres.connectionStringEnc)
    } catch {
      // Same rule as the Brave key above: no error text from a decrypt in the log.
      console.warn('Failed to decrypt the Postgres connection string; Postgres is off.')
    }
  }

  const documentsWanted = toolIdSet.has('documents') && !!capabilities.documents.outputDir
  const sqliteWanted = toolIdSet.has('sqlite') && !!capabilities.sqlite.rootDir
  const vaultWanted = toolIdSet.has('vault') && !!capabilities.vault.rootDir
  const gitWanted = toolIdSet.has('git') && !!capabilities.git.rootDir
  // File System works in each account's Documents folder (unified-files plan
  // D1, 2026-12-03): no folder of its own, so it needs Documents' folder.
  // And Documents itself on (Phase 2, 2026-12-04): reading and listing are
  // Documents' read_file and list_files now, so File System alone would
  // write files the assistant could not read back.
  const fileSystemWanted = toolIdSet.has('file_system') && documentsWanted
  const scholarWanted = toolIdSet.has('scholar')
  // Python needs Documents configured (its workspace lives there, plan §2) and
  // the runtime installed. The runtime check is a cheap existence test here;
  // python-tool.mjs verifies every hash before the first kernel starts.
  const pythonRuntimeDir = runtimeDir(configDir())
  const pythonWanted = toolIdSet.has('python') && !!capabilities.documents.outputDir
    && fs.existsSync(path.join(pythonRuntimeDir, 'pyodide-lock.json'))

  return {
    disabledTools,
    deferredCapabilities: deferred,
    toolRetrieval: retrievalSettings(llamaConfig),
    // The tool-text experiment's arm (tool-text-arms.mjs): 'a' unless the
    // profile names 'b' or 'c'.
    toolTextArm: toolTextArmOf(llamaConfig?.toolTextArm),
    ctxSize: llamaConfig?.ctxSize,
    webFetch: {
      // Absent webAccessEnabled means enabled — see ProfileTools.webAccessEnabled
      // in src/launcher/types.ts for why this is `!== false` and not an activeToolIds check.
      enabled: toolSettings.webAccessEnabled !== false,
      // Per-profile toggle: with the whitelist OFF the model may fetch any
      // public http(s) URL (private/LAN addresses always blocked in the
      // provider). Defaults to ON — restriction is the out-of-box posture.
      whitelistEnabled: toolSettings.whitelistEnabled !== false,
      allowedBaseUrls,
      activeTools,
      maxFetchTokens: toolSettings.maxFetchTokens ?? 2000,
      // The resolved engine, secret included (this config never leaves the
      // main process; GET /egress publishes only kind + host, via
      // deriveEgressFacts). { kind: 'none' } unless chosen AND configured.
      searchEngine: searchEngineFor(toolSettings, capabilities),
    },
    postgres: {
      enabled: postgresWanted && !!postgresConnectionString,
      connectionString: postgresConnectionString,
      maxRows: capabilities.postgres.maxRows,
    },
    documents: {
      enabled: documentsWanted,
      outputDir: capabilities.documents.outputDir,
    },
    sqlite: {
      enabled: sqliteWanted,
      rootDir: capabilities.sqlite.rootDir,
      maxRows: capabilities.sqlite.maxRows,
      maxFileBytes: capabilities.sqlite.maxFileBytes,
    },
    vault: {
      enabled: vaultWanted,
      rootDir: capabilities.vault.rootDir,
    },
    git: {
      enabled: gitWanted,
      rootDir: capabilities.git.rootDir,
    },
    // NOTE: camelCase `fileSystem` — the filesystem provider and the gateway's
    // /files/download endpoint both read cfg.fileSystem (matching the webFetch
    // convention). Emitting snake_case here silently disabled the whole
    // capability in production (tools never advertised, calls rejected).
    //
    // rootDir is the DOCUMENTS folder (unified-files plan D1): an account's
    // files are one tree, so attachments, created documents, run_python's
    // output and the files these tools write are all reachable from either
    // family of tools. Until 2026-12-03 File System had its own folder, and
    // models kept looking for an attachment in the wrong one.
    fileSystem: {
      enabled: fileSystemWanted,
      rootDir: capabilities.documents.outputDir,
      // Permission policy consumed by the MCP tools/call gate. Default posture:
      // writes on, deletes off (see DEFAULT_CAPABILITIES.file_system).
      allowWrite: capabilities.file_system.allowWrite !== false,
      allowDestructive: capabilities.file_system.allowDestructive === true,
    },
    python: {
      enabled: pythonWanted,
      runtimeDir: pythonRuntimeDir,
      documentsRoot: capabilities.documents.outputDir,
      maxKernels: capabilities.python.maxKernels,
      timeoutS: capabilities.python.timeoutS,
      workspaceCapBytes: capabilities.python.workspaceCapMb * 1024 * 1024,
      accountCapBytes: capabilities.python.accountCapMb * 1024 * 1024,
    },
    // Image generation needs Documents (its PNGs go to the chat workspace) and
    // a chosen model; whether the model files and the engine are really there
    // is image-gen-tool.mjs's to say, with a reason the model can relay.
    imageGeneration: {
      enabled: toolIdSet.has('image_generation') && !!capabilities.documents.outputDir && !!capabilities.image_generation.model,
      documentsRoot: capabilities.documents.outputDir,
      model: capabilities.image_generation.model,
      backend: capabilities.image_generation.backend,
      timeoutS: capabilities.image_generation.timeoutS,
      workspaceCapBytes: capabilities.python.workspaceCapMb * 1024 * 1024,
      accountCapBytes: capabilities.python.accountCapMb * 1024 * 1024,
    },
    // camelCase like fileSystem: permissions.mjs CAPABILITY_CONFIG_KEY maps
    // document_search to it.
    documentSearch: {
      enabled: toolIdSet.has('document_search') && !!capabilities.documents.outputDir,
      documentsRoot: capabilities.documents.outputDir,
      // Shared Documents (master plan 6.2): searched beside each account's own
      // files, narrowed per role by grants.shared_documents (sharedGrants).
      sharedRootDir: capabilities.document_search?.sharedRootDir ?? null,
    },
    // Artifacts (artifacts plan D15): on by default, like Web Access. Absent
    // artifactsEnabled means on; only an explicit false switches it off for
    // the profile. Bans and roles narrow it like any capability.
    artifacts: {
      enabled: toolSettings.artifactsEnabled !== false,
    },
    // Tasks people give each other (tasks plan Phase 2). Off until an admin
    // turns it on, like memory; the tasks themselves work without it.
    assignments: {
      enabled: toolIdSet.has('assignments'),
    },
    // The project notebook (agent-memory plan Phase 5): on by default, like
    // artifacts (absent notebookEnabled means on), and only with a Documents
    // folder, since its pages are files in each project's folder.
    notebook: {
      enabled: toolSettings.notebookEnabled !== false && !!capabilities.documents.outputDir,
      documentsRoot: capabilities.documents.outputDir,
    },
    // propose_launch_profile (redstart-info plan piece 4): on by default, like
    // artifacts (absent launchProfilesEnabled means on). Administrators only:
    // mcp-server.mjs's configFor switches it off for every other account.
    launchProfiles: {
      enabled: toolSettings.launchProfilesEnabled !== false,
    },
    memory: {
      enabled: toolIdSet.has('memory'),
      promptBudgetChars: capabilities.memory.promptBudgetChars,
      // Thinking for the automatic review (agent-runtime 8.3). Per profile,
      // since it follows the model: absent reads as off, what shipped before.
      reviewThink: toolSettings.memoryReview?.think === true,
    },
    scholar: {
      enabled: scholarWanted,
      venueFilter: capabilities.scholar.venueFilter,
      // PDFs land in the Documents folder so read_file can pick them up.
      saveDir: capabilities.documents.outputDir,
    },
    // Plugins are capabilities (decision D1), so they obey the same two-key
    // model as every built-in: enabled in the registry by an admin AND
    // activated for this profile via activeToolIds. `isPlugin` is what tells
    // the policy gate in mcp-server.mjs to apply per-plugin write/destructive
    // policy rather than the File System rules.
    ...Object.fromEntries(listPlugins().map((p) => [p.id, {
      enabled: p.enabled === true && toolIdSet.has(p.id),
      isPlugin: true,
      allowWrite: p.allowWrite === true,
      allowDestructive: p.allowDestructive === true,
    }])),
  }
}

// Re-resolves and pushes tool config to the already-running gateway/MCP
// server — used after a capability's global config changes (connection
// string, output folder) so a change takes effect without a full restart.
// No-op if the server isn't running or no profile has been launched yet.
export function createRefreshLiveToolsConfig(serverState, userDataDir) {
  return function refreshLiveToolsConfig() {
    if (!serverState.lastConfig) return
    if (!getGatewayPort(serverState.lastConfig.port ?? 19080)) return
    const cfg = buildGatewayConfig(serverState.lastConfig)
    updateGatewayConfig(cfg)
    updateMcpConfig(cfg)
    // Fire-and-forget: the File System child process takes a moment to spawn
    // and handshake, and this refresh path isn't awaited by its callers.
    syncFilesystemProvider(cfg.fileSystem, path.join(userDataDir, 'mcp-fs-logs'))
      .catch((err) => console.warn('[filesystem-mcp-provider] sync failed:', err.message))
    // Terminates the child of any plugin that has just been disabled. Registry
    // state alone does not kill a process.
    syncPluginProviders(cfg)
  }
}
