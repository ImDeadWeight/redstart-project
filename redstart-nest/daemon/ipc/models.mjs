// Models IPC namespace — Hugging Face discovery and GGUF downloads.
//
// Thin: catalog logic lives in ../hf-catalog.mjs and transfer logic in
// ../model-download.mjs, both free of Electron so the security suite can drive
// them directly. This module owns only the parts that need the app — the
// models folder and the single-flight rule that keeps two multi-gigabyte
// downloads from fighting over one disk. Every method here is owner-gated
// over the control plane like any other admin/api-table.mjs namespace —
// reveal-folder used to be the one exception and retired along with the
// rest of the local/remote distinction.
//
// Handler bodies are exported as plain functions so an HTTP route can call them
// directly without dragging IPC registration in — importing this module never
// registers anything; only registerModelsHandlers() does that. The
// single-flight `active` download tracker used to be a variable local to
// registerModelsHandlers' closure; it is module-level state now (same shape
// as auth.mjs's `sessions` map) so a plain function and the IPC handler that
// wraps it see the exact same live download, not two independent trackers.
import { hasRecycleBin, moveToRecycleBin } from '../desktop-integration.mjs'
import { publish } from '../event-broker.mjs'
import { logEvent } from '../logger.mjs'
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'

import { searchModels, getModelDetail, getModelDescription, TRUSTED_PUBLISHERS, isDraftHeadFile, getRepoScan, artifactFlagged } from '../hf-catalog.mjs'
import { readGgufGeneral } from '../gguf-meta.mjs'
import { classifyArchitecture } from '../model-compat.mjs'
import { downloadArtifact, downloadFile, diskSpaceFor, discardPartials, projectorTarget, PART_SUFFIX } from '../model-download.mjs'
import { EMBED_MODEL } from '../embed-model.mjs'
import { isProjectorFile, readProjectorIndex, forgetProjectorPairing, projectorMismatch, recordProjector } from '../projector.mjs'
import { findVisionFor, recordSource, forgetSource, readSources } from '../vision-finder.mjs'
import { checkHubFit } from '../hub-fit.mjs'
import { recommendModels } from '../recommended-models.mjs'
import { cachedHardwareScan } from './hardware.mjs'

// Shard 2..N of a split GGUF ("-00002-of-00003.gguf"). Only shard 1 is a
// loadable path — llama-server finds the rest itself — so the others must not
// be offered as a model to select.
const LATER_SHARD = /-(\d{5})-of-\d{5}\.gguf$/i

// general.architecture per file, keyed by path and invalidated by size and
// mtime: the header read is up to 1 MB, and the list is fetched often.
const archCache = new Map()
function fileArchitecture(filePath, st) {
  const hit = archCache.get(filePath)
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.architecture
  const architecture = readGgufGeneral(filePath)?.architecture ?? null
  archCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, architecture })
  return architecture
}
import { isPlainObject, isNonEmptyString, optional } from './validate.mjs'

// Progress fires per chunk, which is thousands of times a second on a fast
// link. The renderer only needs enough to animate a bar.
const PROGRESS_INTERVAL_MS = 250

// One download at a time — see the file header. { repoId, artifactId,
// controller, artifact, modelsDir } while a download is running, else null.
let active = null

export function listTrustedPublishers() {
  return TRUSTED_PUBLISHERS
}

export async function searchModelCatalog(opts) {
  try {
    return { ok: true, models: await searchModels(opts || {}) }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

export async function getModelDetailById(repoId) {
  try {
    return { ok: true, detail: await getModelDetail(repoId) }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

// Deliberately NOT folded into getModelDetailById. A description costs one or
// two more round trips (the card, and usually the upstream model's card before
// it), and the artifact list is what the user opened the model to see. Keeping
// them separate lets the tab render the sizes immediately and fill the prose in
// when it arrives, instead of holding the whole panel for it.
// "Check fit" in the Hugging Face browser (hub-fit.mjs): reads one quant's
// GGUF headers with range requests and gives a verdict for this machine. On
// a click only, like Connect: a few MB from Hugging Face per check.
export async function checkModelFit(req, deps, { check = checkHubFit } = {}) {
  if (!isPlainObject(req)) return { ok: false, error: 'A fit check must be an object.' }
  const started = Date.now()
  const result = await check(req, { hardware: () => cachedHardwareScan(deps) })
  logEvent('models', 'fit_check', {
    repoId: typeof req.repoId === 'string' ? req.repoId.slice(0, 200) : null,
    ok: result.ok,
    verdict: result.fit?.verdict ?? null,
    ms: Date.now() - started,
  })
  return result
}

/** "Recommended for this PC" (recommended-models.mjs): a few MB of headers from Hugging Face. */
export async function getRecommendedModels(deps) {
  const started = Date.now()
  let local = new Set()
  try { local = new Set((await listLocalModels(deps)).files.filter((f) => !f.partial).map((f) => f.name.toLowerCase())) } catch { /* then nothing is counted as here */ }
  const result = await recommendModels({
    detail: getModelDetailById,
    check: (req) => checkHubFit(req, { hardware: () => cachedHardwareScan(deps) }),
    hardware: () => cachedHardwareScan(deps),
    freeBytes: async () => (await getModelsDiskSpace(deps)).freeBytes ?? null,
    isLocal: (a) => a.files.some((f) => local.has((f.rfilename.split('/').pop() || '').toLowerCase())),
  })
  logEvent('models', 'recommend', { ok: result.ok, pick: result.ok ? (result.picks[0]?.repoId ?? null) : null, ms: Date.now() - started })
  return result
}

export async function getModelDescriptionById(repoId) {
  try {
    return { ok: true, description: await getModelDescription(repoId) }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

export async function listLocalModels({ resolveModelsDir, ensureModelsDir }) {
  const dir = resolveModelsDir()
  try {
    ensureModelsDir?.()
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    const pairings = readProjectorIndex(dir)
    const sources = readSources(dir)
    const files = []
    for (const e of entries) {
      if (!e.isFile()) continue
      const lower = e.name.toLowerCase()
      // .part files are surfaced too — an interrupted 18 GB download is
      // occupying the disk and the user needs to see it to clean it up.
      if (!lower.endsWith('.gguf') && !lower.endsWith('.gguf' + PART_SUFFIX)) continue
      const st = await fsp.stat(path.join(dir, e.name))
      const partial = lower.endsWith(PART_SUFFIX)
      const extraShard = Number(LATER_SHARD.exec(e.name)?.[1] ?? 1) > 1
      // What the file says it is (model-compat.mjs). Not for a partial file
      // or a later shard: neither carries a header worth reading.
      const compat = partial || extraShard
        ? classifyArchitecture(null)
        : classifyArchitecture(fileArchitecture(path.join(dir, e.name), st))
      files.push({
        name: e.name,
        path: path.join(dir, e.name),
        size: st.size,
        modified: st.mtimeMs,
        partial,
        // Flags for the model selector, decided here because the daemon is
        // the authority on both: the embedding model is fetched by
        // embed-model.mjs for document search and is not a chat model, and a
        // later shard is not a loadable path.
        embedding: e.name === EMBED_MODEL.rfilename,
        extraShard,
        // A vision projector is not a chat model; a model paired with one
        // launches with --mmproj (projector.mjs).
        projector: isProjectorFile(e.name) || compat.role === 'projector',
        // A speculative-decoding head (MTP, DFlash, EAGLE), by name or by its
        // header: llama-server cannot run one as the model.
        mtpHead: isDraftHeadFile(e.name) || compat.role === 'draft',
        architecture: compat.architecture,
        // Loads, but with a caveat worth showing beside it: an architecture
        // the bundled llama.cpp does not know, or an embedding model.
        archWarning: compat.usable ? compat.message : null,
        visionProjector: pairings[e.name] ?? null,
        // The repo it was downloaded from, when Nest recorded it (vision-finder.mjs).
        sourceRepo: sources[e.name]?.repoId ?? null,
      })
    }
    files.sort((a, b) => b.modified - a.modified)
    return { ok: true, dir, files }
  } catch (err) {
    return { ok: false, dir, files: [], error: err.message }
  }
}

export async function getModelsDiskSpace({ resolveModelsDir, ensureModelsDir }) {
  const dir = resolveModelsDir()
  try {
    ensureModelsDir?.()
    return { ok: true, dir, ...await diskSpaceFor(dir) }
  } catch (err) {
    return { ok: false, dir, error: err.message }
  }
}

// revealModelsFolder() is retired. Opening a file-explorer
// window is inherently an action on whichever machine runs it, and once IPC
// no longer distinguishes "the caller is sitting at this machine" from
// "the caller is a browser anywhere on the network", there is no safe
// caller left for it: firing on an anonymous-looking HTTP request would pop
// a window on the daemon's own desktop for whoever is physically there,
// triggered by someone who is not. The UI shows the path as text with a
// copy button instead, for every caller alike.

export async function deleteLocalModel(name, { resolveModelsDir }) {
  // Only ever a bare name from our own listing, resolved against the models
  // folder — never a path from the renderer.
  if (typeof name !== 'string' || !name || name !== path.basename(name)) {
    return { ok: false, error: 'Invalid file name' }
  }
  const dir = resolveModelsDir()
  const target = path.join(dir, name)
  const lower = name.toLowerCase()
  if (!lower.endsWith('.gguf') && !lower.endsWith('.gguf' + PART_SUFFIX)) {
    return { ok: false, error: 'Not a model file' }
  }
  try {
    // Recycle bin rather than unlink where there is one: nothing in Redstart
    // permanently destroys a file the user might not have meant to lose, and
    // a model is a multi-gigabyte re-download.
    if (hasRecycleBin()) {
      await moveToRecycleBin(target)
      forgetProjectorPairing(dir, name)
      forgetSource(dir, name)
      return { ok: true }
    }
    // Headless, there is no recycle bin — and unlike trash.mjs (which moves a
    // user's documents into a .trash/ folder rather than ever destroying
    // them), the right answer for a MODEL is to actually delete it. A 40GB
    // file parked in a directory nothing ever empties is the outcome the
    // admin was trying to avoid by pressing delete, and a model is
    // re-downloadable in a way a user's own file is not. Deliberate
    // divergence from the recoverable-delete rule, for this one file type.
    await fsp.unlink(target)
    forgetProjectorPairing(dir, name)
    forgetSource(dir, name)
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

// Shape only. The values themselves are already checked where they are used
// and that stays authoritative: assertValidRepoId/isValidRevision in
// hf-catalog.mjs build the URL, destinationFor() in model-download.mjs
// contains the filename. What was missing was the edge check — a malformed
// request got as far as `active` before failing, and a request with no
// `files` array died on a bare property read several modules deep.
export async function startModelDownload(req, { resolveModelsDir, sendProgress, scanRepo = getRepoScan }) {
  if (!isPlainObject(req)) return { ok: false, error: 'A download request must be an object.' }
  const { repoId, revision, artifact } = req
  if (!isNonEmptyString(repoId)) return { ok: false, error: 'A download needs a repository id.' }
  if (!optional(revision, isNonEmptyString)) return { ok: false, error: 'Revision must be a string.' }
  if (!isPlainObject(artifact) || !Array.isArray(artifact.files) || artifact.files.length === 0) {
    return { ok: false, error: 'A download needs an artifact with at least one file.' }
  }
  if (!artifact.files.every(isPlainObject)) {
    return { ok: false, error: 'Every artifact file must be an object.' }
  }
  // The Hub's security scan, asked here rather than trusted from the client:
  // the artifact in the request is the browser's copy. A file it flags is
  // never downloaded. A scan that cannot be reached does not block (the
  // download comes from the same Hub, and the sha256 check still holds); it
  // is logged. Before the `active` check, with no await between that check
  // and the claim below, so two requests cannot both pass it.
  let scan = null
  try {
    scan = await scanRepo(repoId)
  } catch (err) {
    logEvent('models', 'scan_unavailable', { repoId, message: err.message })
  }
  if (artifactFlagged(artifact, scan)) {
    logEvent('security', 'download_refused', { reason: 'hub_scan_flagged', repoId, artifactId: artifact.id ?? null })
    return { ok: false, error: 'Hugging Face’s security scan flagged a file in this download, so Redstart will not fetch it. Choose another model or publisher.' }
  }
  if (active) {
    return { ok: false, error: 'A download is already in progress.' }
  }
  const modelsDir = resolveModelsDir()
  const controller = new AbortController()
  active = { repoId, artifactId: artifact?.id, controller, artifact, modelsDir }

  let lastSent = 0
  const onProgress = (p) => {
    const now = Date.now()
    // Always let a terminal state through; only the streaming updates are
    // throttled.
    if (p.state === 'downloading' && now - lastSent < PROGRESS_INTERVAL_MS) return
    lastSent = now
    sendProgress({ repoId, artifactId: artifact?.id, ...p })
  }

  try {
    const result = await downloadArtifact({
      repoId, revision, artifact, modelsDir,
      signal: controller.signal,
      onProgress,
    })
    // Where it came from, so "Add vision" can find its repo later without a
    // search (vision-finder.mjs). Never fails the download.
    try {
      recordSource(modelsDir, path.basename(result.modelPath), { repoId, revision: revision ?? null, rfilename: artifact.files[0].rfilename })
    } catch (err) {
      logEvent('models', 'source_record_failed', { repoId, message: err.message })
    }
    sendProgress({
      repoId, artifactId: artifact?.id, state: 'complete',
      receivedBytes: result.totalBytes, totalBytes: result.totalBytes,
    })
    return { ok: true, result }
  } catch (err) {
    const cancelled = controller.signal.aborted
    if (cancelled) {
      // User cancellation discards the staging file. A network failure does
      // NOT — that .part is what makes the retry a resume.
      await discardPartials(modelsDir, artifact, repoId).catch(() => {})
    }
    sendProgress({
      repoId, artifactId: artifact?.id,
      state: cancelled ? 'cancelled' : 'error',
      error: cancelled ? null : err.message,
    })
    return { ok: false, cancelled, error: cancelled ? 'Download cancelled.' : err.message }
  } finally {
    active = null
  }
}

// ---------------------------------------------------------------------------
// Vision for a model already on disk (vision-finder.mjs)
// ---------------------------------------------------------------------------

/** A bare .gguf model name from our own listing, existing in the folder, or an error string. */
async function localModelFile(name, dir) {
  if (typeof name !== 'string' || !name || name !== path.basename(name) || !name.toLowerCase().endsWith('.gguf')) return { error: 'Invalid file name' }
  if (isProjectorFile(name)) return { error: 'That file is a vision projector, not a model.' }
  try {
    const st = await fsp.stat(path.join(dir, name))
    if (!st.isFile()) return { error: 'Not a file' }
    return { name, size: st.size }
  } catch {
    return { error: 'That model is not in the models folder.' }
  }
}

/**
 * Look for a model's projector on Hugging Face. Contacts the Hub (a search on
 * the file's name, unless its source was recorded), so only on request.
 */
export async function findModelVision(name, { resolveModelsDir, hub } = {}) {
  const dir = resolveModelsDir()
  const local = await localModelFile(name, dir)
  if (local.error) return { ok: false, error: local.error }
  try {
    const found = await findVisionFor({ modelsDir: dir, file: local.name, size: local.size, ...(hub ? { hub } : {}) })
    logEvent('models', 'vision_lookup', { found: found.found, via: found.found ? found.via : null, projector: !!(found.found && found.projector) })
    return { ok: true, ...found }
  } catch (err) {
    return { ok: false, error: `Could not reach Hugging Face: ${err.message}` }
  }
}

/**
 * Download the projector for a model on disk and pair it. Shares the one
 * download slot (and the progress channel) with model downloads; the Hub's
 * scan is asked first, as for any download.
 */
export async function addModelVision(name, { resolveModelsDir, sendProgress, hub, scanRepo = getRepoScan, download = downloadFile } = {}) {
  const dir = resolveModelsDir()
  const local = await localModelFile(name, dir)
  if (local.error) return { ok: false, error: local.error }
  if (active) return { ok: false, error: 'A download is already in progress.' }

  let found
  try {
    found = await findVisionFor({ modelsDir: dir, file: local.name, size: local.size, ...(hub ? { hub } : {}) })
  } catch (err) {
    return { ok: false, error: `Could not reach Hugging Face: ${err.message}` }
  }
  if (!found.found) return { ok: false, error: 'Could not find where this model came from on Hugging Face.' }
  if (!found.projector) return { ok: false, error: `${found.repoId} publishes no vision projector for this model.` }

  let scan = null
  try { scan = await scanRepo(found.repoId) } catch (err) { logEvent('models', 'scan_unavailable', { repoId: found.repoId, message: err.message }) }
  if (artifactFlagged({ files: [], projector: found.projector }, scan)) {
    logEvent('security', 'download_refused', { reason: 'hub_scan_flagged', repoId: found.repoId, artifactId: 'vision' })
    return { ok: false, error: 'Hugging Face’s security scan flagged this projector, so Redstart will not fetch it.' }
  }
  if (active) return { ok: false, error: 'A download is already in progress.' }

  const target = projectorTarget(dir, found.repoId, found.revision ?? 'main', found.projector)
  const artifactId = `vision:${local.name}`
  const controller = new AbortController()
  active = { repoId: found.repoId, artifactId, controller, artifact: null, modelsDir: dir }
  const totalBytes = target.size ?? null
  let lastSent = 0
  try {
    if (!fs.existsSync(target.destPath)) {
      await download({
        url: target.url, destPath: target.destPath, expectedSha256: target.sha256, expectedSize: target.size,
        signal: controller.signal,
        onChunk: (received) => {
          const now = Date.now()
          if (now - lastSent < PROGRESS_INTERVAL_MS) return
          lastSent = now
          sendProgress?.({ repoId: found.repoId, artifactId, state: 'downloading', fileIndex: 0, fileCount: 1, receivedBytes: received, totalBytes })
        },
      })
    }
    recordProjector(dir, local.name, path.basename(target.destPath))
    recordSource(dir, local.name, { repoId: found.repoId, revision: found.revision, rfilename: local.name })
    sendProgress?.({ repoId: found.repoId, artifactId, state: 'complete', receivedBytes: totalBytes, totalBytes })
    logEvent('models', 'vision_added', { repoId: found.repoId, projector: path.basename(target.destPath) })
    return { ok: true, repoId: found.repoId, projector: path.basename(target.destPath) }
  } catch (err) {
    const cancelled = controller.signal.aborted
    if (cancelled) await fsp.rm(target.destPath + PART_SUFFIX, { force: true }).catch(() => {})
    sendProgress?.({ repoId: found.repoId, artifactId, state: cancelled ? 'cancelled' : 'error', error: cancelled ? null : err.message })
    return { ok: false, cancelled, error: cancelled ? 'Download cancelled.' : err.message }
  } finally {
    active = null
  }
}

/** Pair a model with a projector file already in the models folder (one the user fetched themselves). */
export async function pairModelProjector(req, { resolveModelsDir }) {
  if (!isPlainObject(req)) return { ok: false, error: 'A request must be an object.' }
  const dir = resolveModelsDir()
  const local = await localModelFile(req.model, dir)
  if (local.error) return { ok: false, error: local.error }
  const projector = req.projector
  if (projector === null) {
    forgetProjectorPairing(dir, local.name)
    return { ok: true }
  }
  if (typeof projector !== 'string' || projector !== path.basename(projector) || !projector.toLowerCase().endsWith('.gguf') || !isProjectorFile(projector)) {
    return { ok: false, error: 'Choose a vision projector file (its name contains "mmproj").' }
  }
  if (!fs.existsSync(path.join(dir, projector))) return { ok: false, error: 'That projector is not in the models folder.' }
  const mismatch = projectorMismatch(path.join(dir, local.name), path.join(dir, projector))
  if (mismatch) return { ok: false, error: `${mismatch}.` }
  recordProjector(dir, local.name, projector)
  return { ok: true }
}

export function cancelModelDownload() {
  if (!active) return { ok: false, error: 'No download in progress.' }
  active.controller.abort()
  return { ok: true }
}

export function getModelDownloadStatus() {
  return active ? { active: true, repoId: active.repoId, artifactId: active.artifactId } : { active: false }
}

export function modelsHandlers(deps) {
  // One event channel for this namespace, named exactly once so the literal is
  // greppable — scripts/test-ipc-contract.mjs pairs emitted events against
  // preload subscriptions by scanning main-process source for a literal
  // channel, and an event hidden behind a variable would silently drop out
  // of that check.
  //
  // Published to the shared broker, not pushed to the window
  // directly — an HTTP caller subscribed to /admin/events now sees the same
  // progress the window does, closing the gap this comment used to describe.
  const sendProgress = (payload) => publish('models:download-progress', payload)

  return {
    // --- Catalog ---
    'models:publishers': () => listTrustedPublishers(),
    'models:search': async (opts) => searchModelCatalog(opts),
    'models:detail': async (repoId) => getModelDetailById(repoId),
    'models:describe': async (repoId) => getModelDescriptionById(repoId),
    'models:check-fit': async (req) => checkModelFit(req, deps),
    'models:recommend': async () => getRecommendedModels(deps),

    // --- Local storage ---
    'models:local': async () => listLocalModels(deps),
    'models:disk-space': async () => getModelsDiskSpace(deps),
    'models:delete-local': async (name) => deleteLocalModel(name, deps),

    // --- Download ---
    'models:download': async (req) => startModelDownload(req, { ...deps, sendProgress }),
    'models:cancel-download': () => cancelModelDownload(),
    'models:download-status': () => getModelDownloadStatus(),

    // --- Vision for a model on disk ---
    'models:find-vision': async (name) => findModelVision(name, deps),
    'models:add-vision': async (name) => addModelVision(name, { ...deps, sendProgress }),
    'models:pair-projector': async (req) => pairModelProjector(req, deps),
  }
}
