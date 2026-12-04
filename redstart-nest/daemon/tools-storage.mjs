'use strict'

import * as fs from 'fs'
import * as path from 'path'
import { configDir } from './platform-paths.mjs'
import { readJsonOr, writeJsonAtomic } from './json-store.mjs'

function getPath() {
  return path.join(configDir(), 'tools.json')
}

function read() {
  return readJsonOr(getPath(), { tools: [], groups: [] })
}

function write(data) {
  writeJsonAtomic(getPath(), data)
}

export function getUserTools() { return read().tools }
export function getUserGroups() { return read().groups }

export function addUserTool(tool) {
  const data = read()
  data.tools = data.tools.filter(t => t.id !== tool.id)
  data.tools.push({ ...tool, builtIn: false })
  write(data)
  return true
}

export function deleteUserTool(id) {
  const data = read()
  data.tools = data.tools.filter(t => t.id !== id)
  write(data)
  return true
}

export function addUserGroup(group) {
  const data = read()
  data.groups = data.groups.filter(g => g.id !== group.id)
  data.groups.push({ ...group, builtIn: false })
  write(data)
  return true
}

export function deleteUserGroup(id) {
  const data = read()
  data.groups = data.groups.filter(g => g.id !== id)
  write(data)
  return true
}

// ---------------------------------------------------------------------------
// Deferral overrides (master plan Phase 3.1): capability id → boolean, for
// built-ins and plugins alike. Absent means the default (tool-deferral.mjs).
// ---------------------------------------------------------------------------

export function getDeferralOverrides() {
  const d = read().deferral
  return d && typeof d === 'object' && !Array.isArray(d) ? d : {}
}

/**
 * @param {string} id a capability or plugin id (the caller validates it)
 * @param {boolean | null} deferred null clears the override
 */
export function setDeferralOverride(id, deferred) {
  const data = read()
  const next = { ...(data.deferral && typeof data.deferral === 'object' ? data.deferral : {}) }
  if (deferred === null) delete next[id]
  else next[id] = deferred === true
  data.deferral = next
  write(data)
  return next
}

// ---------------------------------------------------------------------------
// External MCP servers
// { id, name, url, enabled }
// ---------------------------------------------------------------------------

export function getExternalServers() { return read().externalServers || [] }

export function addExternalServer(server) {
  const data = read()
  if (!data.externalServers) data.externalServers = []
  data.externalServers = data.externalServers.filter(s => s.id !== server.id)
  data.externalServers.push(server)
  write(data)
  return true
}

export function deleteExternalServer(id) {
  const data = read()
  data.externalServers = (data.externalServers || []).filter(s => s.id !== id)
  write(data)
  return true
}

// ---------------------------------------------------------------------------
// Built-in capability providers (Postgres, Documents)
// Configured once globally here; per-profile activation lives in each
// profile's tools.activeToolIds, same as web sources.
// ---------------------------------------------------------------------------

// Registry of built-in capabilities and their global-config defaults.
// Adding a new capability provider (sqlite, vault, filesystem, ...) means
// adding ONE entry here (its defaults) plus its entry in
// tools-definitions.mjs BUILTIN_CAPABILITIES — getCapabilities/
// setCapabilityConfig below are registry-driven and need no edits.
//
// Convention: every capability has `enabled` plus whatever config it needs.
// NOTE: `enabled` is vestigial as of the single-toggle Tools tab — it is still
// written and read here so existing tools.json files keep parsing and
// capabilities:get keeps a stable shape, but it no longer gates anything.
// A capability is on for a profile when that profile's activeToolIds contains
// it and it is configured (see buildGatewayConfig). Directory-scoped
// capabilities name their root `rootDir` (Documents predates this and keeps
// `outputDir` for back-compat with existing tools.json files).
const DEFAULT_CAPABILITIES = {
  postgres:    { enabled: false, connectionStringEnc: null, maxRows: 200 },
  documents:   { enabled: false, outputDir: null },
  sqlite:      { enabled: false, rootDir: null, maxRows: 200, maxFileBytes: 200 * 1024 * 1024 },
  vault:       { enabled: false, rootDir: null },
  git:         { enabled: false, rootDir: null },
  // allowWrite / allowDestructive are the per-capability permission policy:
  // writes are on by design (File System is the read/write capability), and
  // allowDestructive stays off by default so a future delete tool would be
  // gated until an admin opts in. NOTE: the current provider
  // (@modelcontextprotocol/server-filesystem) exposes no delete tool, so no
  // 'destructive'-class file_system tool exists today — allowDestructive is
  // reserved, not yet load-bearing. Enforced server-side at the MCP tools/call
  // chokepoint (see mcp-server.mjs + tools-definitions classify).
  //
  // No folder of its own since 2026-12-03 (unified-files plan D1): it works in
  // each account's Documents folder. A rootDir stored before then is ignored.
  file_system: { enabled: false, allowWrite: true, allowDestructive: false },
  scholar:     { enabled: false, venueFilter: null },
  // run_python (chat-tooling Phase 1). No folder of its own: it works in the
  // Documents capability's per-account chats/ tree. The runtime is not
  // recorded here; python-runtime.mjs checks the files themselves.
  python:      { enabled: false, maxKernels: 2, timeoutS: 30, workspaceCapMb: 200, accountCapMb: 2048 },
  // generate_image (docs/notes/image-generation-plan.md). model: a file name in
  // <models>/image/ (image-models.mjs index), null until an admin picks one.
  // backend: 'auto' (CUDA with an NVIDIA GPU, else Vulkan/Metal) or forced.
  // Its PNGs land in the Documents capability's per-account chats/ tree, under
  // the same workspace caps as run_python.
  image_generation: { enabled: false, model: null, backend: 'auto', timeoutS: 240 },
  // Memory (chat-tooling Phase 3). Nothing to configure but the size of the
  // prompt block: ≈300 tokens of the most recent memories (plan §3).
  memory:      { enabled: false, promptBudgetChars: 1200 },
  // Document search (chat-tooling Phase 5a). Its index is Nest's own state
  // (<config>/document-index.sqlite); it searches the Documents root.
  // sharedRootDir: Shared Documents (master plan 6.2), one admin-chosen
  // folder search_documents also searches, read-only, narrowed per role by
  // grants.shared_documents. null: none.
  document_search: { enabled: false, sharedRootDir: null },
  // NOT a capability id: the global CONNECTION for Web Access's "web" search
  // source (chat-tooling Phase 4b). Which engine a profile uses is that
  // profile's tools.webSearchEngine; this only says where each engine is.
  // The Brave key is encrypted at rest like Postgres's connection string and
  // never returned to the renderer.
  web_search:  { searxngUrl: null, braveApiKeyEnc: null },
}

export function getCapabilities() {
  const data = read()
  const out = {}
  for (const [name, defaults] of Object.entries(DEFAULT_CAPABILITIES)) {
    out[name] = { ...defaults, ...(data.capabilities?.[name] || {}) }
  }
  return out
}

// Maps each folder-scoped capability to the subfolder it gets under the
// Redstart base directory (created at startup). Postgres has no folder.
const DEFAULT_FOLDER_NAMES = {
  documents:   { field: 'outputDir', folder: 'Documents' },
  sqlite:      { field: 'rootDir',   folder: 'Databases' },
  vault:       { field: 'rootDir',   folder: 'Notes' },
  git:         { field: 'rootDir',   folder: 'Repos' },
}

// Pre-provisions default folders for folder-scoped capabilities so enabling
// one is a single click instead of configure-then-enable. Called at startup
// with e.g. <user Documents>\Redstart as the base. Idempotent, and never
// touches a capability whose path the user has already set — only fills
// null/missing paths. Capabilities stay DISABLED; this sets paths only, so
// the two-key activation model (enable globally + activate per profile) is
// unchanged.
export function ensureDefaultCapabilityFolders(baseDir) {
  const capabilities = getCapabilities()
  const applied = {}
  for (const [name, { field, folder }] of Object.entries(DEFAULT_FOLDER_NAMES)) {
    if (capabilities[name][field]) continue // user already chose a path — leave it
    const dir = path.join(baseDir, folder)
    try {
      fs.mkdirSync(dir, { recursive: true })
      setCapabilityConfig(name, { [field]: dir })
      applied[name] = dir
    } catch (err) {
      // Non-fatal: the capability just stays "Not configured" as before.
      console.warn(`Could not provision default folder for ${name}:`, err.message)
    }
  }
  return applied
}

export function setCapabilityConfig(name, patch) {
  if (!DEFAULT_CAPABILITIES[name]) throw new Error(`Unknown capability: ${name}`)
  const data = read()
  if (!data.capabilities) data.capabilities = {}
  data.capabilities[name] = { ...DEFAULT_CAPABILITIES[name], ...(data.capabilities[name] || {}), ...patch }
  write(data)
  return data.capabilities[name]
}
