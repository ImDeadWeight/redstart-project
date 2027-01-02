'use strict'

// =============================================================================
// Redstart Nest — This installation, in words (redstart-info plan, piece 2)
// =============================================================================
// The live half of redstart_info: what this server has and is doing, so a
// model can answer "why is it slow", "which models do I have", "is HTTPS
// working" from the machine rather than from a guess.
//
// READ-ONLY, AND FROM THE DAEMON'S OWN MODULES. The daemon hands in readers
// (initInstallationState, from setupAdminApi): the hardware scan, the models
// folder listing, the server state, the profiles file, the LAN status. Nothing
// here opens a file a model named, and nothing here writes.
//
// WHAT IS NEVER SAID (plan piece 2). Tokens, keys, passwords, the bootstrap
// token, accounts, any folder path, the contents of a profile's extra
// arguments, a custom chat template's or projector's path. Each field below
// is picked by name; nothing is copied through wholesale, so a field added to
// a profile or to the LAN status later stays out until someone writes it in
// here. test-redstart-info.mjs plants a secret in every field and checks.
//
// WHO SEES WHAT (U6). Hardware, models on disk, the running model and what
// its log says about speed and memory (server-diagnostics.mjs; the
// reply-by-reply list is for administrators) are for everyone: the chat model picker already shows the models, and hardware is
// the answer to "why is it slow". Launch profiles and the network are for
// administrators; anyone else is told they exist and who can see them, so a
// model does not conclude the feature is missing.
//
// HOW MUCH (U3). A short summary always (hardware, the chat model and its
// state), so a model can notice what it was not asked about. The full
// sections only when the question's words are about them (sectionsFor), a
// match Nest makes, not the model.
// =============================================================================

import * as path from 'path'
import { readGgufGeneral } from './gguf-meta.mjs'
import { BEACON_PORT } from './ports.mjs'
import { findings as diagnosticFindings, formatDiagnostics } from './server-diagnostics.mjs'

/** How long a reader waits on a hardware scan nobody has run yet. The scan goes on, and the next call has it. */
export const HARDWARE_WAIT_MS = 4000
/** Models listed by name; past this, a count. */
export const MAX_MODELS_LISTED = 25

/**
 * @typedef {{
 *   hardware: () => Promise<object | null>,
 *   models: () => Promise<{ ok: boolean, dir?: string, files: object[] }>,
 *   server: () => Promise<{ running: boolean, health: string | null, suspended?: object, config: object | null }>,
 *   profiles: () => { profiles?: Record<string, object>, last?: object },
 *   network: () => { lan: object, discovery: { networkMode: boolean, gatewayPort: number } },
 *   modelsDir: () => string,
 *   trainedContext?: (filePath: string) => number | null,
 *   modelsDisk?: () => Promise<{ freeBytes: number, totalBytes: number, kind: 'ssd' | 'hdd' | 'unknown' } | null>,
 * }} Sources
 *   modelsDisk: the drive the models folder is on (disk-info.mjs). Space and
 *   kind only, never the path, so it is shown to everyone with the models.
 */

/** @type {Sources | null} */
let sources = null

/** The daemon's readers. Until this runs (tests of the docs half), there is no live state. */
export function initInstallationState(s) {
  sources = s
}

/** Tests only: null clears. */
export function _setSources(s) {
  sources = s
}

export function isAvailable() {
  return sources !== null
}

// ---------------------------------------------------------------------------
// Which sections a question is about (pure)
// ---------------------------------------------------------------------------

const TOPICS = {
  hardware: /\b(gpus?|vram|graphics|cuda|vulkan|metal|rocm|cpus?|processor|cores?|threads?|ram|hardware|specs?|slow|slowly|speed|fast|faster|performance|tokens? per second)\b/i,
  models: /\b(models?|gguf|downloaded|download|quant\w*|context|loaded|running|load|vision|disk|drive|storage|space|ssd|hdd)\b/i,
  profiles: /\b(profiles?|presets?|launch settings|launcher settings)\b/i,
  // What llama-server's log says about this run (server-diagnostics.mjs).
  diagnostics: /\b(slow\w*|speed|fast\w*|performance|tokens? per second|t\/s|tok\/s|lag\w*|sluggish|diagnos\w*|troubleshoot\w*|crash\w*|errors?|out of memory|oom|offload\w*|layers?|flash attention|kv cache|context cache|gpu memory|stuck|freez\w*|hang\w*|stops?|cut off|truncat\w*)\b/i,
  network: /\b(network|lan|wi-?fi|https?|tls|certificate|cert|caddy|address|url|domain|duckdns|desec|discover\w*|connect\w*|phone|twig|port|firewall|reach\w*|remote\w*|outside|internet)\b/i,
}
const WHOLE = /\b(this (server|installation|install|machine|computer|pc|laptop|box|setup|nest)|my (server|installation|install|setup|nest|machine|computer|pc|laptop)|what do i have|status)\b/i

/** The full sections a query asks about, by its words. Pure. */
export function sectionsFor(query) {
  const q = String(query ?? '')
  if (WHOLE.test(q)) return new Set(Object.keys(TOPICS))
  return new Set(Object.entries(TOPICS).filter(([, re]) => re.test(q)).map(([k]) => k))
}

// ---------------------------------------------------------------------------
// Gathering
// ---------------------------------------------------------------------------

const settle = async (fn) => { try { return await fn() } catch { return null } }

/** Resolves to `onTimeout` if `p` takes longer than `ms`. */
function within(p, ms, onTimeout) {
  let timer
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve(onTimeout), ms) }),
  ])
}

/** Trained context per file, cached on path + size + mtime: a header read is 1 MB. */
const contextCache = new Map()
function trainedContextOf(file) {
  const key = `${file.path}\0${file.size}\0${file.modified}`
  if (contextCache.has(key)) return contextCache.get(key)
  const read = sources?.trainedContext ?? ((p) => readGgufGeneral(p)?.contextLength ?? null)
  let n = null
  try { n = read(file.path) } catch { n = null }
  contextCache.set(key, n)
  return n
}

/**
 * Everything the words below are made from, read now. A reader that fails
 * leaves its part null; this never throws.
 *
 * @param {{ sections: Set<string>, admin: boolean, hardwareWaitMs?: number }} opts
 */
export async function gatherState({ sections, admin, hardwareWaitMs = HARDWARE_WAIT_MS }) {
  if (!sources) return null
  const s = sources
  const [hardware, server] = await Promise.all([
    settle(() => within(Promise.resolve(s.hardware()), hardwareWaitMs, 'pending')),
    settle(() => s.server()),
  ])
  const state = { hardware, server, models: null, modelsDisk: null, profiles: null, network: null, modelsDir: null }
  if (sections.has('models')) {
    // The first ask on Windows takes ~2 s (the storage cmdlets); past the
    // hardware wait it is left out this time, and cached for the next.
    if (s.modelsDisk) state.modelsDisk = await settle(() => within(Promise.resolve(s.modelsDisk()), hardwareWaitMs, null))
    const listing = await settle(() => s.models())
    state.models = listing?.ok
      ? listing.files.map((f) => (isChatModel(f) && !f.partial ? { ...f, contextLength: trainedContextOf(f) } : f))
      : null
  }
  if (admin && (sections.has('profiles') || sections.has('models'))) {
    state.modelsDir = await settle(() => s.modelsDir())
  }
  if (admin && sections.has('profiles')) state.profiles = await settle(() => s.profiles())
  if (admin && sections.has('network')) state.network = await settle(() => s.network())
  return state
}

// ---------------------------------------------------------------------------
// Words (pure)
// ---------------------------------------------------------------------------

const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`
const gbFromMb = (mb) => `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB`
const gbFromGb = (g) => `${Math.round(g)} GB`
const fileName = (p) => (typeof p === 'string' && p ? path.basename(p.replace(/\\/g, '/')) : '')

function isChatModel(f) {
  return !f.embedding && !f.projector && !f.mtpHead && !f.extraShard
}

/** "NVIDIA GeForce RTX 3060, 12 GB (CUDA)" or why there is none. */
function gpuPhrase(hw) {
  const g = hw?.gpu ?? {}
  const devices = Array.isArray(g.devices) ? g.devices : []
  if (g.unifiedMemory && g.vram) {
    return `${g.name || 'Apple GPU'}, shares the ${gbFromGb(hw.memory?.total ?? 0)} of RAM (up to ${gbFromMb(g.vram)} for the GPU)${devices[0]?.backend ? ` (${devices[0].backend})` : ''}`
  }
  if (devices.length) {
    const list = devices.map((d) => `${d.name}, ${gbFromMb(d.totalMb)} VRAM (${d.backend})`)
    return list.join('; ')
  }
  if (g.name) return `${g.name}${g.vram ? `, ${gbFromMb(g.vram)} VRAM` : ''} (reported by the system; the bundled llama.cpp listed no GPU it can use, so models run on the CPU)`
  return 'none the bundled llama.cpp can use; models run on the CPU'
}

const HEALTH = { ok: 'ready', 'loading model': 'still loading', error: 'reporting an error', unreachable: 'started but not answering' }

/** The chat model and its state, in one line. */
function serverPhrase(server, { admin }) {
  if (!server) return 'Chat model: unknown (the server state could not be read).'
  if (server.suspended) return `Chat model: ${fileName(server.config?.modelPath) || 'loaded'}, paused while an image is generated.`
  if (!server.running) return 'Chat model: none running. An administrator starts one from the launcher.'
  const c = server.config ?? {}
  const parts = [`Chat model: ${fileName(c.modelPath) || 'unknown'}`, HEALTH[server.health] ?? 'running']
  if (Number.isFinite(c.ctxSize)) parts.push(`context ${c.ctxSize} tokens`)
  // networkMode, not host: the network-mode owner binds by it (ipc/server.mjs).
  if (admin && typeof c.networkMode === 'boolean') parts.push(c.networkMode ? 'shared on the network' : 'this machine only')
  return parts.join(', ') + '.'
}

/** The always-included lines. Pure. */
export function summaryLines(state, { admin }) {
  if (!state) return []
  const hw = state.hardware
  const lines = []
  if (hw === 'pending') lines.push('Hardware: being scanned now; ask again in a moment.')
  else if (!hw) lines.push('Hardware: unknown (the scan failed).')
  else {
    const ram = hw.memory?.total ? `${gbFromGb(hw.memory.total)} RAM` : null
    lines.push(`GPU: ${gpuPhrase(hw)}.`)
    if (ram || hw.cpu?.name) lines.push(`CPU and memory: ${[hw.cpu?.name, hw.cpu?.cores ? `${hw.cpu.cores} cores` : null, ram].filter(Boolean).join(', ')}.`)
  }
  lines.push(serverPhrase(state.server, { admin }))
  // Problems llama-server's log shows, named in a few words even when the
  // question was not about speed, so a model can notice them.
  const problems = diagnosticFindings(state.server?.diagnostics ?? null).filter((f) => f.level === 'warn')
  if (problems.length) {
    lines.push(`Worth checking: ${problems.slice(0, 2).map((f) => f.short).join('; ')}${problems.length > 2 ? `; and ${problems.length - 2} more` : ''} (ask about speed or diagnostics for details).`)
  }
  return lines
}

function hardwareSection(hw) {
  if (!hw || hw === 'pending') return null
  const out = ['Hardware:']
  const cpu = hw.cpu ?? {}
  out.push(`- CPU: ${cpu.name || 'unknown'}${cpu.cores ? `, ${cpu.cores} cores` : ''}${cpu.threads && cpu.threads !== cpu.cores ? ` / ${cpu.threads} threads` : ''}${cpu.performanceCores ? ` (${cpu.performanceCores} performance cores)` : ''}`)
  if (hw.memory?.total) out.push(`- RAM: ${gbFromGb(hw.memory.total)} total, about ${gbFromGb(hw.memory.available ?? 0)} free at the last hardware scan`)
  const devices = Array.isArray(hw.gpu?.devices) ? hw.gpu.devices : []
  if (devices.length) {
    for (const d of devices) out.push(`- GPU ${d.id}: ${d.name}, ${gbFromMb(d.totalMb)} total, ${gbFromMb(d.freeMb)} free at the last scan, used through ${d.backend}`)
    if (devices.length > 1) out.push('- llama-server spreads a model across all of these GPUs.')
  } else {
    out.push(`- GPU: ${gpuPhrase(hw)}`)
  }
  if (hw.gpu?.unifiedMemory) out.push('- Memory is unified: the GPU and everything else share the same RAM.')
  return out.join('\n')
}

/** "803 GB free of 1908 GB on the models folder's drive (SSD)." Pure. */
export function diskPhrase(disk) {
  if (!disk || !(disk.totalBytes > 0)) return null
  const kind = { ssd: ' (SSD)', hdd: ' (a hard disk, not an SSD: models that read from disk as they run are slow on it)' }[disk.kind] ?? ''
  return `Space for models: ${Math.round(disk.freeBytes / 1024 ** 3)} GB free of ${Math.round(disk.totalBytes / 1024 ** 3)} GB on the models folder's drive${kind}.`
}

function modelsSection(files, disk = null) {
  if (!files) return 'Models on disk: the models folder could not be read.'
  const chat = files.filter((f) => isChatModel(f) && !f.partial)
  const partial = files.filter((f) => f.partial)
  const out = [`Models on disk (${chat.length} chat model${chat.length === 1 ? '' : 's'}):`]
  for (const f of chat.slice(0, MAX_MODELS_LISTED)) {
    const bits = [gb(f.size)]
    if (f.architecture) bits.push(f.architecture)
    if (f.contextLength) bits.push(`trained context ${f.contextLength} tokens`)
    if (f.visionProjector) bits.push('can see images')
    if (f.archWarning) bits.push('may not load with the bundled llama.cpp')
    out.push(`- ${f.name}: ${bits.join(', ')}`)
  }
  if (chat.length > MAX_MODELS_LISTED) out.push(`- and ${chat.length - MAX_MODELS_LISTED} more`)
  if (!chat.length) out.push('- none yet. Models are downloaded from the Models page of the launcher.')
  if (partial.length) out.push(`- ${partial.length} unfinished download${partial.length === 1 ? '' : 's'}: ${partial.map((f) => f.name).join(', ')}`)
  if (files.some((f) => f.embedding)) out.push('- also the embedding model document search uses (not a chat model)')
  const helpers = files.filter((f) => f.projector || f.mtpHead).length
  if (helpers) out.push(`- also ${helpers} helper file${helpers === 1 ? '' : 's'} (vision projectors, draft heads), not chat models`)
  const space = diskPhrase(disk)
  if (space) out.push(space)
  return out.join('\n')
}

// kv-cache.mjs's presets, by the names the launcher shows (product-docs/models-and-hardware.md).
const KV = { off: 'Off', conservative: 'Light', balanced: 'Balanced', aggressive: 'Maximum' }

/** One profile in words, from named fields only. Pure; exported for the suite. */
export function profilePhrase(name, p, { modelsDir } = {}) {
  const c = p && typeof p === 'object' ? p : {}
  const bits = []
  const model = fileName(c.modelPath)
  if (model) {
    const inLibrary = modelsDir && typeof c.modelPath === 'string' &&
      path.resolve(path.dirname(c.modelPath)).toLowerCase() === path.resolve(modelsDir).toLowerCase()
    bits.push(`model ${model}${modelsDir && !inLibrary ? ' (outside the models folder)' : ''}`)
  } else bits.push('no model chosen')
  if (Number.isFinite(c.ctxSize)) bits.push(`context ${c.ctxSize}`)
  if (Number.isFinite(c.batchSize)) bits.push(`batch ${c.batchSize}`)
  if (Number.isFinite(c.threads)) bits.push(`${c.threads} threads`)
  if (typeof c.kvCache === 'string' && c.kvCache) bits.push(`memory saving ${KV[c.kvCache] ?? 'custom'}`)
  bits.push(Number.isFinite(c.gpuLayers) ? `GPU layers ${c.gpuLayers}` : 'GPU layers automatic (llama-server fits them)')
  if (Number.isFinite(c.nCpuMoe)) bits.push(`${c.nCpuMoe} expert layers on the CPU`)
  if (Number.isFinite(c.maxReplyTokens)) bits.push(`replies up to ${c.maxReplyTokens} tokens`)
  if (Number.isFinite(c.port)) bits.push(`port ${c.port}`)
  if (typeof c.networkMode === 'boolean') bits.push(c.networkMode ? 'shared on the network' : 'this machine only')
  if (c.mmprojPath) bits.push('with a vision projector')
  if (c.chatTemplateFile || c.chatTemplate) bits.push('with a chat template override')
  if (c.noMmap === true) bits.push('memory mapping off')
  if (c.tuning === false) bits.push('automatic speed tuning off')
  if (typeof c.additionalArgs === 'string' && c.additionalArgs.trim()) bits.push('extra llama-server arguments set (not shown)')
  if (c.createdBy === 'assistant') bits.push('proposed by the assistant')
  return `- "${name}": ${bits.join(', ')}`
}

function profilesSection(data, modelsDir) {
  const profiles = data?.profiles && typeof data.profiles === 'object' ? data.profiles : null
  if (!profiles) return 'Launch profiles: the profiles file could not be read.'
  const names = Object.keys(profiles)
  const out = [`Launch profiles (${names.length}):`]
  for (const n of names) out.push(profilePhrase(n, profiles[n], { modelsDir }))
  if (!names.length) out.push('- none saved yet')
  const last = typeof data?.last?.profile === 'string' ? data.last.profile : null
  if (last && names.includes(last)) out.push(`The launcher's settings were last loaded from or saved to "${last}".`)
  return out.join('\n')
}

const LAN = {
  local: 'this machine only (network mode off)',
  'lan-http': 'the local network, over plain HTTP',
  'lan-https': 'the local network, through HTTPS (Caddy)',
  'lan-https-fallback': 'the local network over plain HTTP, because HTTPS failed and "require HTTPS" is off',
  stopping: 'shutting down',
}
const CADDY = { running: 'running', starting: 'starting', stopped: 'stopped', failed: 'failed' }

function networkSection(net) {
  if (!net) return 'Network: its state could not be read.'
  const lan = net.lan ?? {}
  const t = lan.settings ?? {}
  const out = ['Network:']
  out.push(`- Reachable from: ${LAN[lan.state] ?? 'unknown'}`)
  if (t.mode === 'own') out.push(`- HTTPS: own name ${t.name || '(not set)'} through ${t.provider === 'desec' ? 'deSEC' : 'DuckDNS'}; ${t.hasToken ? 'its token is stored' : 'no token stored yet'}`)
  else if (t.mode === 'redstart') out.push(`- HTTPS: automatic name ${t.automatic?.hostname || '(not registered yet)'}`)
  else out.push('- HTTPS: off')
  if (t.mode === 'own' || t.mode === 'redstart') {
    out.push(`- HTTPS serving: ${lan.serving ? 'yes, the certificate checks out' : 'no, not yet'}${lan.caddy?.state ? `; Caddy is ${CADDY[lan.caddy.state] ?? lan.caddy.state}` : ''}`)
    out.push(`- Require HTTPS: ${t.requireHttps ? 'on (no plain-HTTP fallback)' : 'off'}`)
    if (Array.isArray(lan.warnings) && lan.warnings.length) out.push(`- ${lan.warnings.length} warning${lan.warnings.length === 1 ? '' : 's'} on the launcher's Secure address section`)
  }
  if (lan.switching) out.push('- A switch of HTTPS name is in progress')
  const d = net.discovery ?? {}
  out.push(`- Twig finds this server through the discovery beacon on port ${BEACON_PORT}; the last launch used gateway port ${d.gatewayPort ?? 'unknown'}`)
  return out.join('\n')
}

const ADMIN_ONLY = 'Launch profiles and network settings are shown to administrators only; if the question needs them, say an administrator can see them in the launcher.'

/**
 * The whole "This installation" block, or '' when there is no live state.
 * Pure.
 *
 * @param {object | null} state from gatherState
 * @param {{ sections: Set<string>, admin: boolean }} opts
 */
export function formatInstallation(state, { sections, admin }) {
  if (!state) return ''
  const blocks = [['This installation:', ...summaryLines(state, { admin }).map((l) => `- ${l}`)].join('\n')]
  if (sections.has('hardware')) {
    const h = hardwareSection(state.hardware)
    if (h) blocks.push(h)
  }
  if (sections.has('diagnostics')) {
    const srv = state.server
    blocks.push(srv
      ? formatDiagnostics(srv.diagnostics ?? null, { running: !!srv.running, detail: admin })
      : 'Diagnostics: the server state could not be read.')
  }
  if (sections.has('models')) blocks.push(modelsSection(state.models, state.modelsDisk))
  if (admin) {
    if (sections.has('profiles')) blocks.push(profilesSection(state.profiles, state.modelsDir))
    if (sections.has('network')) blocks.push(networkSection(state.network))
  } else if (sections.has('profiles') || sections.has('network')) {
    blocks.push(ADMIN_ONLY)
  }
  return blocks.join('\n\n')
}
