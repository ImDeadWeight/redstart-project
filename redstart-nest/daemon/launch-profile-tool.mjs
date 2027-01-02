'use strict'

// =============================================================================
// Redstart Nest — MCP Provider: propose_launch_profile (redstart-info plan,
// piece 4)
// =============================================================================
// The assistant may SAVE a new launch profile for a model on disk, after an
// administrator approves it. It never launches, applies, overwrites or deletes
// one (plan D3): launching stays in the launcher, where a person sees the
// server restart.
//
// A MODEL NEVER PRODUCES THE NUMBERS (plan D4). It says what it wants: which
// model (a file name from the models folder, never a path), what for (chat,
// agent work, long documents), roughly how much context, and optionally how
// hard to save memory. Nest computes the rest: the context from the fit
// calculator (fit-calc.mjs) against this machine's hardware and llama.cpp's
// own memory plan for the file (fit-probe.mjs; the file's header when the
// bundled build has no planner), threads from the CPU (ipc/profiles.mjs inferenceThreads), batch
// and port fixed. gpuLayers and nCpuMoe stay unset so llama-server's --fit
// decides them at launch. additionalArgs is always empty: a field the model
// could fill would be a way to hand llama-server any flag (plan, Gaps:
// --model-url, --rpc, --log-file...). Any argument beyond the five below is
// refused, so the model learns that numbers are not its to set.
//
// THE CARD SHOWS THE COMPUTED PROFILE (plan U7). The approval ledger binds an
// approval to the exact arguments; this tool registers a summarizer that runs
// the same deterministic computation, so the card says "ctx 32768, 8
// threads..." rather than echoing the model's intent. The save recomputes from
// the same arguments, and the same file on the same hardware gives the same
// profile. Hardware is read from the last scan (never free memory, which the
// running chat model is holding): with no scan yet the card says so and the
// save is refused, so nothing is ever saved that the card did not show.
//
// EVERY SAVE IS ITS OWN DECISION (plan U8). The approval rule is 'always'
// (tools-definitions.mjs APPROVAL_OVERRIDES): no standing grant covers it, and
// a client's "always allow" counts as once.
//
// WHO. Administrators, or anyone while sign-in is off (auth.mjs
// hasAssistantAdminAccess), as for reading the profiles in redstart_info. With
// sign-in off there is nobody else to keep it from (user, 2026-12-03; until
// then auth off counted as nobody). mcp-server.mjs's configFor also switches
// the capability off for everyone else, so it is not offered.
//
// FOUND THROUGH search_tools (plan U9). It belongs to the launch_profiles
// capability, deferred by default (tool-deferral.mjs), so it is out of the
// prompt's list; product-docs/launch-profiles.md names it.
// =============================================================================

import * as fs from 'fs'
import * as path from 'path'
import { fitContext, modelGeometry, projectorCostBytes, tensorMeasured } from './fit-calc.mjs'
import { readLocalSplit } from './gguf-tensors.mjs'
import { readGgufGeneral } from './gguf-meta.mjs'
import { classifyArchitecture } from './model-compat.mjs'
import { isProjectorFile, resolveProjector } from './projector.mjs'
import { isDraftHeadFile } from './hf-catalog.mjs'
import { EMBED_MODEL } from './embed-model.mjs'
import { PART_SUFFIX } from './model-download.mjs'
import { inferenceThreads } from './ipc/profiles.mjs'
import { hasAssistantAdminAccess } from './auth.mjs'
import { logEvent, logPolicy } from './logger.mjs'
import { setApprovalSummarizer } from './approval-ledger.mjs'

export const TOOL_NAME = 'propose_launch_profile'

/** What each use is for, and the context it asks for when the model names none. */
export const USE_CASES = Object.freeze({
  chat: { ctx: 8192, label: 'chat' },
  agent: { ctx: 32768, label: 'agent work and tools' },
  long_documents: { ctx: 65536, label: 'long documents' },
})
export const KV_PRESETS = Object.freeze(['off', 'conservative', 'balanced', 'aggressive'])
const KV_LABEL = { off: 'Off', conservative: 'Light', balanced: 'Balanced', aggressive: 'Maximum' }
const ALLOWED_ARGS = new Set(['name', 'model', 'useCase', 'contextTarget', 'kvCache'])
export const DEFAULT_KV = 'balanced'
export const BATCH_SIZE = 512
export const DEFAULT_PORT = 19080
export const MAX_NAME_CHARS = 64
const MAX_CONTEXT_TARGET = 1048576
const SHARD = /-(\d{5})-of-(\d{5})\.gguf$/i

const GB = 1024 ** 3
const gb = (b) => `${(b / GB).toFixed(1)} GB`

// ---------------------------------------------------------------------------
// The daemon's readers
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   modelsDir: () => string,
 *   readProfiles: () => { profiles?: Record<string, object>, last?: { config?: object } },
 *   writeProfiles: (data: object) => void,
 *   lastHardware: () => object | null,
 *   scanHardware: () => Promise<object | null>,
 *   readMeta?: (filePath: string) => any,
 *   statFile?: (filePath: string) => { size: number, isFile: () => boolean },
 *   measure?: (filePath: string, preset: string, meta: any) => Promise<void>,
 *   measured?: (filePath: string, preset: string, meta: any) => import('./fit-calc.mjs').Measured | null,
 *   projectorFor?: (filePath: string) => string | null,
 *   tensorSplit?: (paths: string[], geo: { blockCount: number | null, nextn: number | null }) => import('./gguf-tensors.mjs').TensorSplit | null,
 * }} Readers
 *   readMeta, statFile: tests only (a header and a size without a real
 *   multi-GB file)
 *   measure / measured: llama.cpp's own memory plan for the file
 *   (fit-probe.mjs fitReaders). measure() runs in prepare, before any card is
 *   made; measured() is what computeProposal reads, so the card and the save
 *   use the same figures. Absent, or null for a file: the arithmetic.
 *   projectorFor: the vision projector a launch of this file would load (the
 *   models folder's pairing, projector.mjs); tests replace it.
 *   tensorSplit: where the file's tensors go, from its own headers
 *   (gguf-tensors.mjs readLocalSplit), used when measured() has nothing: the
 *   same split the Hugging Face browser's Check fit uses, so the two agree.
 *   Null (unreadable): the size-only arithmetic, the last resort.
 */

/** The projector a launch of this model loads, as ipc/server.mjs decides it (no profile override: a new profile has none). */
function pairedProjector(filePath) {
  return resolveProjector({ modelPath: filePath }).config.mmprojPath ?? null
}

/** @type {Readers | null} */
let readers = null

/** The daemon's readers (setupAdminApi). Until this runs, the tool refuses. */
export function initLaunchProfileTool(r) {
  readers = r
}

/** Tests only: null clears. */
export function _setReaders(r) {
  readers = r
}

// ---------------------------------------------------------------------------
// The computation (pure, given the readers)
// ---------------------------------------------------------------------------

/**
 * The model file a name refers to, or why it cannot be used. Only a chat
 * model in the models folder: not a path, not a projector, a draft head, the
 * embedding model, a later shard or an unfinished download.
 *
 * @param {string} dir the models folder
 * @param {string} name
 * @param {(p: string) => any} readMeta
 * @param {(p: string) => { size: number, isFile: () => boolean }} [statFile]
 * @returns {{ ok: true, filePath: string, weightsBytes: number, meta: any } | { ok: false, error: string }}
 */
export function resolveModelFile(dir, name, readMeta, statFile = fs.statSync) {
  const listed = 'Use a model name exactly as redstart_info lists it under "Models on disk".'
  if (typeof name !== 'string' || !name.trim()) return { ok: false, error: `model is required. ${listed}` }
  const n = name.trim()
  if (/[\\/:]/.test(n) || n === '.' || n === '..') return { ok: false, error: `"${n}" is a path. Give the model's file name only, never a path. ${listed}` }
  if (!n.toLowerCase().endsWith('.gguf')) {
    if (n.toLowerCase().endsWith(PART_SUFFIX)) return { ok: false, error: `"${n}" is an unfinished download.` }
    return { ok: false, error: `"${n}" is not a model file name (they end in .gguf). ${listed}` }
  }
  if (n === EMBED_MODEL.rfilename) return { ok: false, error: `"${n}" is the embedding model document search uses, not a chat model.` }
  if (isProjectorFile(n)) return { ok: false, error: `"${n}" is a vision projector, not a chat model.` }
  if (isDraftHeadFile(n)) return { ok: false, error: `"${n}" is a speculative-decoding head, not a chat model.` }
  const shard = SHARD.exec(n)
  if (shard && shard[1] !== '00001') return { ok: false, error: `"${n}" is a later part of a split model. Use its first part (-00001-of-${shard[2]}).` }
  if (!dir) return { ok: false, error: 'The models folder is not set.' }
  const filePath = path.join(dir, n)
  let size = 0
  try {
    const st = statFile(filePath)
    if (!st.isFile()) throw new Error('not a file')
    size = st.size
  } catch {
    return { ok: false, error: `No model named "${n}" in the models folder. ${listed}` }
  }
  if (shard) {
    const total = Number(shard[2])
    for (let i = 2; i <= total; i++) {
      const part = n.replace(SHARD, `-${String(i).padStart(5, '0')}-of-${shard[2]}.gguf`)
      try { size += statFile(path.join(dir, part)).size } catch {
        return { ok: false, error: `"${n}" is split in ${total} parts and part ${i} is missing.` }
      }
    }
  }
  const meta = readMeta(filePath)
  if (!meta) return { ok: false, error: `"${n}" could not be read as a GGUF model.` }
  const role = classifyArchitecture(meta.architecture).role
  if (role !== 'chat') return { ok: false, error: `"${n}" is not a chat model (its header says it is ${({ projector: 'a vision projector', draft: 'a draft head', embedding: 'an embedding model' })[role] ?? `a ${role} model`}).` }
  const parts = [filePath]
  if (shard) {
    for (let i = 2; i <= Number(shard[2]); i++) parts.push(path.join(dir, n.replace(SHARD, `-${String(i).padStart(5, '0')}-of-${shard[2]}.gguf`)))
  }
  return { ok: true, filePath, parts, weightsBytes: size, meta }
}

/**
 * Check the model's arguments. Pure.
 *
 * @returns {{ ok: true, name: string, model: string, useCase: keyof typeof USE_CASES, contextTarget: number | null, kvCache: string }
 *   | { ok: false, error: string }}
 */
export function checkArgs(args) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  const extra = Object.keys(a).filter((k) => !ALLOWED_ARGS.has(k))
  if (extra.length) {
    return { ok: false, error: `Unknown argument${extra.length === 1 ? '' : 's'}: ${extra.join(', ')}. Only name, model, useCase, contextTarget and kvCache can be given; Nest works out threads, batch size, GPU layers and the rest from this machine.` }
  }
  const name = typeof a.name === 'string' ? a.name.trim() : ''
  if (!name) return { ok: false, error: 'name is required: what the profile is called in the launcher, e.g. "Chat 4B".' }
  if (name.length > MAX_NAME_CHARS) return { ok: false, error: `name is too long (${MAX_NAME_CHARS} characters at most).` }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, error: 'name cannot contain control characters.' }
  const useCase = typeof a.useCase === 'string' ? a.useCase.trim() : ''
  if (!Object.hasOwn(USE_CASES, useCase)) return { ok: false, error: `useCase must be one of: ${Object.keys(USE_CASES).join(', ')}.` }
  let contextTarget = null
  if (a.contextTarget !== undefined && a.contextTarget !== null) {
    const n = Number(a.contextTarget)
    if (!Number.isFinite(n) || n <= 0) return { ok: false, error: 'contextTarget must be a positive number of tokens, e.g. 32768.' }
    contextTarget = Math.min(MAX_CONTEXT_TARGET, Math.floor(n))
  }
  let kvCache = DEFAULT_KV
  if (a.kvCache !== undefined && a.kvCache !== null) {
    if (typeof a.kvCache !== 'string' || !KV_PRESETS.includes(a.kvCache)) return { ok: false, error: `kvCache must be one of: ${KV_PRESETS.join(', ')}.` }
    kvCache = a.kvCache
  }
  return { ok: true, name, model: typeof a.model === 'string' ? a.model.trim() : a.model, useCase: /** @type {any} */ (useCase), contextTarget, kvCache }
}

/**
 * What a model file needs on this computer, and the context that fits: the one
 * calculation behind a proposed profile and the launcher's own set-up of a
 * model (auto-setup.mjs). Call r.measure first, or the file's header is used.
 *
 * @param {{ filePath: string, parts: string[], weightsBytes: number, meta: any }} file from resolveModelFile
 * @param {{ hw: object, kvCache: string, targetCtx: number }} p kvCache: a preset
 * @param {Readers} r
 * @returns {{ fit: import('./fit-calc.mjs').FitResult, projector: string | null }}
 */
export function fitModel(file, { hw, kvCache: preset, targetCtx }, r) {
  // A paired projector loads with the profile (vision on), so it is costed.
  const projector = (r.projectorFor ?? pairedProjector)(file.filePath)
  let projectorBytes = 0
  if (projector) {
    try { projectorBytes = projectorCostBytes((r.statFile ?? fs.statSync)(projector).size) } catch {}
  }
  const geometry = modelGeometry(file.meta.geometry)
  const kvCache = preset === 'off' ? undefined : preset
  // llama.cpp's planner first; when it has nothing (no planner beside a
  // custom binary, a failure or a timeout), the file's own tensor list, which
  // gives the planner's weight split (an n-gram table read from disk, experts
  // that can sit in RAM); the size-only arithmetic only when neither is there.
  let measured = r.measured?.(file.filePath, preset, file.meta) ?? null
  if (!measured && geometry) {
    const ints = file.meta.geometry?.ints ?? {}
    const split = (r.tensorSplit ?? readLocalSplit)(file.parts, { blockCount: ints.block_count ?? null, nextn: ints.nextn_predict_layers ?? null })
    if (split) measured = tensorMeasured({ split, geometry, kvCache })
  }
  const fit = fitContext({
    weightsBytes: file.weightsBytes,
    geometry,
    hw,
    kvCache,
    targetCtx,
    trainedCtx: file.meta.contextLength ?? null,
    // The saved profile leaves memory-mapping on, so mmap is the default.
    measured,
    projectorBytes,
  })
  return { fit, projector }
}

/**
 * The profile these arguments become on this machine, or why there is none.
 * Deterministic: the card's summary and the save both come from here.
 *
 * @param {unknown} args the model's arguments
 * @param {Readers} r
 * @returns {{ ok: true, profile: object, fit: import('./fit-calc.mjs').FitResult, asked: number, model: string }
 *   | { ok: false, error: string, fit?: import('./fit-calc.mjs').FitResult, model?: string }}
 */
export function computeProposal(args, r) {
  const c = checkArgs(args)
  if (!c.ok) return c
  const data = r.readProfiles() ?? {}
  const existing = Object.keys(data.profiles ?? {})
  const clash = existing.find((n) => n.toLowerCase() === c.name.toLowerCase())
  if (clash) return { ok: false, error: `A profile named "${clash}" already exists. Profiles are never overwritten from chat; choose another name.` }
  const file = resolveModelFile(r.modelsDir(), c.model, r.readMeta ?? readGgufGeneral, r.statFile)
  if (!file.ok) return file
  const hw = r.lastHardware()
  if (!hw) return { ok: false, error: 'This machine\'s hardware has not been scanned yet, so nothing can be computed. Try again in a moment.' }
  const asked = c.contextTarget ?? USE_CASES[c.useCase].ctx
  const { fit, projector } = fitModel(file, { hw, kvCache: c.kvCache, targetCtx: asked }, r)
  if (fit.verdict === 'wont-fit' || fit.ctx === null) {
    return { ok: false, error: `${c.model} will not fit on this machine.`, fit, model: c.model }
  }
  const last = data.last?.config && typeof data.last.config === 'object' ? data.last.config : {}
  const port = Number.isInteger(last.port) && last.port >= 1024 && last.port <= 65534 ? last.port : DEFAULT_PORT
  /** @type {Record<string, unknown>} */
  const profile = {
    name: c.name,
    modelPath: file.filePath,
    ctxSize: fit.ctx,
    batchSize: BATCH_SIZE,
    threads: inferenceThreads(/** @type {any} */ (hw).cpu),
    port,
    host: '127.0.0.1',
    kvCache: c.kvCache,
    additionalArgs: '',
    createdBy: 'assistant',
  }
  // The launcher's current tool settings come along: a profile without them
  // would load with every tool off. Copied as the launcher holds them; they
  // are the admin's own settings, not the model's.
  if (last.tools && typeof last.tools === 'object' && !Array.isArray(last.tools)) profile.tools = structuredClone(last.tools)
  return { ok: true, profile, fit, asked, model: c.model, projector: projector ? path.basename(projector) : null }
}

/**
 * Ready what computeProposal reads that takes time: llama.cpp's memory plan
 * for the named model (r.measure). Never throws; arguments that name no usable
 * model need nothing (computeProposal refuses them itself).
 *
 * @param {unknown} args
 * @param {Readers} r
 */
export async function prepareProposal(args, r) {
  if (!r.measure) return
  const c = checkArgs(args)
  if (!c.ok) return
  const file = resolveModelFile(r.modelsDir(), c.model, r.readMeta ?? readGgufGeneral, r.statFile)
  if (!file.ok) return
  try { await r.measure(file.filePath, c.kvCache, file.meta) } catch {}
}

const VERDICT_WORDS = {
  comfortable: 'fits in GPU memory',
  tight: 'fits in GPU memory, with little to spare',
  'experts-offload': 'experts that do not fit the GPU run from RAM (a little slower)',
  'partial-offload': 'part runs on the CPU (slower)',
}

/** One line for the approval card, at most the ledger's 200 characters. Pure. */
export function summarize(p) {
  if (!p.ok) return `Nothing will be saved: ${p.error}`.slice(0, 200)
  const pr = /** @type {any} */ (p.profile)
  const model = p.model.length > 44 ? `${p.model.slice(0, 43)}…` : p.model
  const ctx = pr.ctxSize === p.asked ? `ctx ${pr.ctxSize}` : `ctx ${pr.ctxSize} (asked ${p.asked})`
  const line = `Save profile "${pr.name}": ${model}, ${ctx}, memory saving ${KV_LABEL[pr.kvCache]}, ${pr.threads} threads, batch ${pr.batchSize}; ${VERDICT_WORDS[p.fit.verdict] ?? p.fit.verdict}`
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

// What each reason code means, for the result the model reads. The codes stay
// beside the words so the model can name them; it never sees a number Nest did
// not compute.
const REASON_WORDS = {
  'ctx-capped-to-trained': 'the context was capped to what the model was trained for',
  'ctx-reduced-to-fit': 'the context was lowered so the whole model stays in GPU memory',
  'ctx-reduced-to-memory': 'the context was lowered so the model fits in GPU memory and RAM at all',
  'experts-offload': 'it is a mixture-of-experts model: its attention, context and shared layers stay in GPU memory and the experts that do not fit there run from RAM. Only a few experts are used for each token, so this costs much less speed than moving whole layers',
  'partial-offload': 'some layers will run on the CPU, which is slower',
  'moe-experts-offload': 'it is a mixture-of-experts model: llama-server moves experts to the CPU first, which costs less speed than moving whole layers',
  'moe-all-experts-resident': 'every expert is held in memory, not only the active ones',
  'kv-dominates': 'the context memory (KV cache) is larger than the model itself',
  'no-gpu': 'no GPU the bundled llama.cpp can use; the CPU runs the model',
  'unified-memory': 'the GPU and the CPU share the same RAM',
  'gpu-reserve': 'part of the GPU memory is kept back for the display and other programs',
  'hybrid-attention': 'only some of its layers keep a context cache, so long contexts cost less memory',
  'swa-counted-full': 'sliding-window layers were counted at the full context (an overestimate)',
  'kv-turbo-bound': 'the memory-saving cache was costed at an upper bound',
  'measured-by-llama-cpp': 'the memory figures come from llama.cpp itself, which read the model file for this machine',
  'from-tensor-list': 'the model\'s memory comes from the file\'s own list of its parts (where llama.cpp puts each); the context and working memory are estimated, erring high',
  'tables-read-from-disk': 'part of the model is a large lookup table that llama.cpp reads from the model file a few rows at a time, so it does not have to fit in memory (a fast SSD helps)',
  'vision-projector': 'its vision projector (for reading images) loads with it and was counted in the GPU memory',
  'compute-upper-bound': 'the working memory is llama.cpp\'s upper bound; the server usually needs less, so there is some room to spare',
  'weights-exceed-memory': 'even the smallest context does not fit in GPU memory and RAM together',
  'geometry-missing': 'the model file\'s header does not say enough to compute its memory use',
  'hardware-unknown': 'this machine\'s memory is unknown',
  'weights-unknown': 'the model file\'s size is unknown',
}

function reasonLines(fit) {
  return (fit?.reasons ?? []).map((code) => `- ${code}: ${REASON_WORDS[code] ?? code}`)
}

function footprintLine(fit) {
  const f = fit?.footprint
  const b = fit?.budget
  if (!f || !b) return null
  const where = b.unified
    ? `${gb(b.gpuBytes)} for the GPU, ${gb(b.ramBytes)} in all (shared memory)`
    : b.gpuBytes > 0 ? `${gb(b.gpuBytes)} GPU memory and ${gb(b.ramBytes)} RAM` : `${gb(b.ramBytes)} RAM (no usable GPU)`
  const lead = fit.confidence === 'measured' ? 'Memory, as llama.cpp measured it'
    : fit.confidence === 'tensors' ? 'Memory, from the model file\'s tensor list' : 'Estimated memory'
  const cold = f.coldBytes ? `, tables kept on the CPU ${gb(f.coldBytes)}` : ''
  const vision = f.projectorBytes ? `, vision projector ${gb(f.projectorBytes)}` : ''
  const experts = f.expertBytes ? ` Of the model, ${gb(f.expertBytes)} is experts, which can run from RAM.` : ''
  return `${lead}: ${gb(f.totalBytes)} in all (model ${gb(f.weightsBytes)}${cold}${vision}, context cache ${gb(f.kvBytes)}, working memory ${gb(f.computeBytes + f.overheadBytes + f.recurrentBytes)}), against ${where} usable on this machine.${experts}`
}

// ---------------------------------------------------------------------------
// The approval card
// ---------------------------------------------------------------------------

setApprovalSummarizer(TOOL_NAME, {
  summarize: (args) => (readers ? summarize(computeProposal(args, readers)) : null),
  // Awaited before any card is made (approval-ledger prepareApproval: the
  // preview route, the MCP gate, the task runner): an administrator only, the
  // hardware scanned and the model measured, so the card can show numbers
  // and the save that follows computes the same ones.
  prepare: async (account, args) => {
    if (!readers || !hasAssistantAdminAccess(account ?? null)) return false
    if (!readers.lastHardware()) await readers.scanHardware().catch(() => null)
    await prepareProposal(args, readers)
    return true
  },
})

// ---------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------

export function toolDefs(cfg) {
  if (!cfg?.launchProfiles?.enabled) return []
  return [{
    name: TOOL_NAME,
    description:
      'Save a new launch profile for a model on this server, for an administrator to load later in the launcher. ' +
      'You choose the model, what it is for and roughly how much context; Nest works out the context size that fits, threads and the rest from the model file and this machine, and an administrator approves every save. ' +
      'It never launches, changes or deletes a profile. Read the models on disk with redstart_info first. ' +
      'Example: {"name": "Chat 4B", "model": "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", "useCase": "chat"}',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The new profile\'s name in the launcher. Must not be taken.' },
        model: { type: 'string', description: 'A chat model\'s file name exactly as redstart_info lists it under "Models on disk". Never a path.' },
        useCase: { type: 'string', enum: Object.keys(USE_CASES), description: 'What it is for: "chat", "agent" (tools, longer tasks) or "long_documents".' },
        contextTarget: { type: 'number', description: 'Optional: the context in tokens the person wants. Nest lowers it if it does not fit or is more than the model was trained for.' },
        kvCache: { type: 'string', enum: KV_PRESETS, description: 'Optional memory saving for the context cache, as the launcher names it: off, conservative (Light), balanced (Balanced, the default), aggressive (Maximum).' },
      },
      required: ['name', 'model', 'useCase'],
    },
  }]
}

export async function callTool(name, args, cfg, ctx) {
  if (name !== TOOL_NAME) return null
  const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] })
  if (!cfg?.launchProfiles?.enabled) return fail('Saving launch profiles from chat is switched off on this server (Tools → Launch profiles).')
  const account = ctx?.account ?? null
  if (!hasAssistantAdminAccess(account)) {
    return fail('Only an administrator can save launch profiles. Tell the person that an administrator can create one in the launcher, or ask one to.')
  }
  if (!readers) return fail('Launch profiles cannot be saved on this server right now.')
  const p = computeProposal(args, readers)
  if (!p.ok) {
    logEvent('launch_profile', 'refused', { account: account?.username, reason: p.fit ? 'wont-fit' : 'invalid' })
    const lines = [p.error]
    if (p.fit) {
      const fp = footprintLine(p.fit)
      if (fp) lines.push(fp)
      lines.push('Why:', ...reasonLines(p.fit))
      lines.push('Explain this from the reasons above; do not suggest numbers they do not give. A smaller model or a smaller quantization of it may fit.')
    }
    return fail(lines.join('\n'))
  }

  // Re-read just before writing: a profile of that name made in the launcher
  // since the computation is never overwritten.
  const data = readers.readProfiles() ?? {}
  data.profiles ??= {}
  const pr = /** @type {any} */ (p.profile)
  if (Object.keys(data.profiles).some((n) => n.toLowerCase() === pr.name.toLowerCase())) {
    return fail(`A profile named "${pr.name}" already exists. Profiles are never overwritten from chat; choose another name.`)
  }
  data.profiles[pr.name] = pr
  readers.writeProfiles(data)
  logPolicy('launch_profile.saved', { account: account?.username ?? '(auth off)', tool: TOOL_NAME, source: 'chat' })
  logEvent('launch_profile', 'saved', { account: account?.username, ctx: pr.ctxSize, verdict: p.fit.verdict })

  const lines = [
    `Saved launch profile "${pr.name}". It is saved, not launched: an administrator loads it from the profile list on the launcher's Model page and starts the server.`,
    `- Model: ${p.model}`,
    `- Context: ${pr.ctxSize} tokens${pr.ctxSize !== p.asked ? ` (${p.asked} was asked for)` : ''}`,
    `- Memory saving: ${KV_LABEL[pr.kvCache]}`,
    `- Threads: ${pr.threads}, batch size ${pr.batchSize}`,
    '- GPU layers: automatic (llama-server fits them when it starts)',
    p.projector ? `- Vision: on (projector ${p.projector}, paired in the models folder)` : '- Vision: off (no projector is paired with this model)',
    pr.tools ? '- Tools: the launcher\'s current tool settings' : '- Tools: none set (the launcher\'s were not available)',
    `Fit: ${VERDICT_WORDS[p.fit.verdict] ?? p.fit.verdict}.`,
  ]
  const fp = footprintLine(p.fit)
  if (fp) lines.push(fp)
  if (p.fit.reasons.length) lines.push('Notes:', ...reasonLines(p.fit))
  return { content: [{ type: 'text', text: lines.join('\n') }] }
}
