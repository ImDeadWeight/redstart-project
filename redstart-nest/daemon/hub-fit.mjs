'use strict'

// =============================================================================
// Redstart Nest — "Check fit" for a model on Hugging Face, before downloading
// =============================================================================
// The Hugging Face browser draws each download's size against the machine's
// memory. Size alone misleads: Qwen4-35B-A3B's Q4 download is 36 GB, more
// than a 31 GB machine's RAM, yet it runs well there, because 11 GB of it is
// an n-gram table llama-server reads from disk, and its experts can sit in RAM
// while attention stays on the GPU. Only the file's tensor list says that.
//
// So on a click (never for every search result) this reads the HEADER of each
// file in one quant with HTTP range requests: a few MB per file, never the
// weights, kept in memory and never written to disk. gguf-tensors.mjs splits
// the tensors by where llama.cpp puts them, and fit-calc.mjs gives a verdict
// with its arithmetic for the context (tensorMeasured: confidence 'tensors').
// Checked on b13002 against llama.cpp's own planner: Qwen4-35B-A3B and Ornith
// 9B match to the MiB on the weights.
//
// HOST POLICY: the same as downloads. URLs are built by hf-catalog's
// buildDownloadUrl (repo id and revision validated, each path segment
// encoded) and every redirect hop is checked with isHuggingFaceUrl, so this
// can reach huggingface.co and its hf.co CDN and nothing else. A file's size
// is taken from the server's Content-Range, not from the caller.
//
// BOUNDED: the first read is FIRST_READ bytes and each further read doubles
// what has been read, up to MAX_HEADER_BYTES (Qwen4's tokenizer puts its
// tensor list about 9 MB in). A response body is read only up to the bytes
// asked for, even from a server that ignores Range and sends the whole file.
//
// Results are kept per repo revision and file set for the life of the daemon:
// a revision's files never change. A failed read is not kept, so the person
// can press the button again.
// =============================================================================

import { fetchFollowingRedirects } from './http-redirects.mjs'
import { nodeFetch } from './node-fetch-transport.mjs'
import { buildDownloadUrl, isHuggingFaceUrl, isValidRepoId, isValidRevision } from './hf-catalog.mjs'
import { parseGgufLayout, splitTensors, tensorSizes } from './gguf-tensors.mjs'
import { parseGgufGeneral } from './gguf-meta.mjs'
import { fitContext, modelGeometry, projectorCostBytes, tensorMeasured } from './fit-calc.mjs'

const MiB = 1024 ** 2
export const FIRST_READ = 4 * MiB
export const MAX_HEADER_BYTES = 64 * MiB
export const READ_TIMEOUT_MS = 30_000
export const MAX_FILES = 64
/**
 * What the check is asked for. 64K: a realistic context for agent work and
 * long documents (the user's call, 2026-12-13); a model that cannot hold it on
 * the GPU gets the largest context that does, which the verdict line names.
 */
export const CHECK_CTX = 65536
export const CHECK_KV = 'balanced'
const USER_AGENT = 'Redstart/1.0 (local AI assistant)'

/** A message for the person, not a stack: thrown and shown as is. */
class CheckError extends Error {}

/**
 * Bytes [start, start + length) of a file, and the file's whole size.
 *
 * @param {string} url a buildDownloadUrl() URL
 * @param {number} start
 * @param {number} length
 * @param {{ fetchImpl?: Function }} [o]
 * @returns {Promise<{ bytes: Buffer, fileSize: number | null }>}
 */
export async function readRange(url, start, length, { fetchImpl = nodeFetch } = {}) {
  const { response } = await fetchFollowingRedirects(url, {
    isUrlAllowed: isHuggingFaceUrl,
    headers: { 'User-Agent': USER_AGENT, Range: `bytes=${start}-${start + length - 1}` },
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    fetchImpl,
  })
  const cancel = () => response.body?.cancel?.().catch?.(() => {})
  if (response.status === 401 || response.status === 403) {
    cancel()
    throw new CheckError('This model needs a Hugging Face account to read.')
  }
  if (response.status === 416) {
    cancel()
    const total = /\/(\d+)$/.exec(response.headers.get('content-range') ?? '')
    return { bytes: Buffer.alloc(0), fileSize: total ? Number(total[1]) : null }
  }
  let fileSize = null
  if (response.status === 206) {
    const m = /^bytes (\d+)-\d+\/(\d+)$/.exec(response.headers.get('content-range') ?? '')
    if (!m || Number(m[1]) !== start) {
      cancel()
      throw new CheckError('Hugging Face sent a different part of the file than was asked for.')
    }
    fileSize = Number(m[2])
  } else if (response.status === 200 && start === 0) {
    // The server ignored Range: the body is the whole file. Read the start only.
    const n = Number(response.headers.get('content-length'))
    fileSize = Number.isSafeInteger(n) && n > 0 ? n : null
  } else {
    cancel()
    throw new CheckError(`Hugging Face returned HTTP ${response.status}.`)
  }
  const chunks = []
  let got = 0
  const reader = response.body?.getReader()
  if (reader) {
    try {
      while (got < length) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(Buffer.from(value))
        got += value.length
      }
    } finally {
      reader.cancel().catch(() => {})
    }
  }
  const bytes = Buffer.concat(chunks)
  return { bytes: bytes.length > length ? bytes.subarray(0, length) : bytes, fileSize }
}

/**
 * A GGUF file's header, read until its tensor list ends.
 *
 * @param {string} url
 * @param {{ fetchImpl?: Function }} [o]
 */
export async function readHeader(url, o = {}) {
  let buf = Buffer.alloc(0)
  let fileSize = null
  for (let want = FIRST_READ; ; want = Math.min(want * 2, MAX_HEADER_BYTES)) {
    const r = await readRange(url, buf.length, want - buf.length, o)
    fileSize ??= r.fileSize
    buf = buf.length ? Buffer.concat([buf, r.bytes]) : r.bytes
    const layout = parseGgufLayout(buf)
    if (layout.complete) return { buf, layout, fileSize }
    if (layout.bad) throw new CheckError('This file is not a GGUF model Redstart can read.')
    if (r.bytes.length < want - (buf.length - r.bytes.length)) throw new CheckError('The file ended before its header did.')
    if (want >= MAX_HEADER_BYTES) throw new CheckError(`The file's header is larger than ${MAX_HEADER_BYTES / MiB} MB, so it was not read.`)
  }
}

const SAFE_SEGMENT = (s) => s && s !== '.' && s !== '..'

/**
 * The request's file set, checked: GGUF names only, no dot segments, within
 * MAX_FILES, in shard order. Null when unusable.
 *
 * @param {any} artifact
 * @returns {string[] | null}
 */
export function artifactFiles(artifact) {
  const files = artifact?.files
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) return null
  const names = []
  for (const f of [...files].sort((a, b) => (a?.shardIndex ?? 0) - (b?.shardIndex ?? 0))) {
    const name = f?.rfilename
    if (typeof name !== 'string' || name.length > 400 || !name.toLowerCase().endsWith('.gguf')) return null
    if (!name.split('/').every(SAFE_SEGMENT)) return null
    names.push(name)
  }
  return names
}

const layouts = new Map()
/** Tests only. */
export function _clearHubFits() { layouts.clear() }

/**
 * Where one quant's tensors go, from its files' headers. Cached per revision
 * and file set; a failure is forgotten so a retry reads again.
 */
function artifactLayout(repoId, revision, names, o) {
  const key = `${repoId}@${revision}:${names.join('|')}`
  let p = layouts.get(key)
  if (!p) {
    p = (async () => {
      const tensors = []
      let meta = null
      let headerBytes = 0
      for (const name of names) {
        const h = await readHeader(buildDownloadUrl(repoId, revision, name), o)
        headerBytes += h.buf.length
        meta ??= parseGgufGeneral(h.buf)
        const sizes = h.fileSize ? tensorSizes(h.layout, h.fileSize) : null
        if (!sizes) throw new CheckError('A file\'s tensor list does not match its size.')
        tensors.push(...sizes)
      }
      const ints = meta?.geometry?.ints ?? {}
      return {
        split: splitTensors(tensors, { blockCount: ints.block_count ?? null, nextn: ints.nextn_predict_layers ?? null }),
        geometry: meta?.geometry ?? null,
        contextLength: meta?.contextLength ?? null,
        architecture: meta?.architecture ?? null,
        headerBytes,
      }
    })()
    layouts.set(key, p)
    p.catch(() => layouts.delete(key))
  }
  return p
}

/**
 * Where the memory goes at the chosen context, for the browser's bar: on the
 * GPU, in RAM, and read from the file. Consistent with the verdict: a CPU-only
 * machine counts the tables in RAM, as measuredVerdict does.
 *
 * @param {ReturnType<typeof fitContext>} fit
 */
export function placement(fit) {
  const f = fit.footprint
  if (!f || f.gpuNeedBytes === undefined) return { gpuBytes: 0, ramBytes: 0, diskBytes: 0 }
  const gpuBudget = fit.budget.gpuBytes
  if (gpuBudget <= 0) {
    return { gpuBytes: 0, ramBytes: f.gpuNeedBytes - f.overheadBytes + f.coldBytes, diskBytes: 0 }
  }
  const gpuBytes = Math.min(f.gpuNeedBytes, gpuBudget)
  return { gpuBytes, ramBytes: f.gpuNeedBytes - gpuBytes, diskBytes: f.coldBytes }
}

/**
 * Check one quant of a Hugging Face model against this machine.
 *
 * @param {{ repoId: string, revision: string, artifact: { files: { rfilename: string, shardIndex?: number|null }[], projector?: { size?: number } | null } }} req
 * @param {{ hardware: () => Promise<any>, fetchImpl?: Function }} deps
 */
export async function checkHubFit(req, { hardware, fetchImpl = nodeFetch }) {
  const { repoId, revision, artifact } = req ?? {}
  if (!isValidRepoId(repoId)) return { ok: false, error: 'Not a valid model id.' }
  if (!isValidRevision(revision)) return { ok: false, error: 'The model has no revision to read from; open it again.' }
  const names = artifactFiles(artifact)
  if (!names) return { ok: false, error: 'That download has no GGUF files to check.' }
  const hw = await hardware()
  if (!hw) return { ok: false, error: 'This computer\'s hardware has not been read yet.' }
  let layout
  try {
    layout = await artifactLayout(repoId, revision, names, { fetchImpl })
  } catch (err) {
    return { ok: false, error: err instanceof CheckError ? err.message : `Could not read the model's header: ${err.message}` }
  }
  const geometry = modelGeometry(layout.geometry)
  if (!geometry) return { ok: false, error: 'The model\'s header does not say enough to work out its memory.' }
  const projectorSize = Number(artifact?.projector?.size)
  const projectorBytes = Number.isSafeInteger(projectorSize) && projectorSize > 0 ? projectorCostBytes(projectorSize) : 0
  const fit = fitContext({
    geometry,
    hw,
    kvCache: CHECK_KV,
    targetCtx: CHECK_CTX,
    trainedCtx: layout.contextLength,
    measured: tensorMeasured({ split: layout.split, geometry, kvCache: CHECK_KV }),
    projectorBytes,
  })
  return {
    ok: true,
    fit: {
      verdict: fit.verdict,
      ctx: fit.ctx,
      targetCtx: CHECK_CTX,
      kvCache: CHECK_KV,
      confidence: fit.confidence,
      reasons: fit.reasons,
      ...placement(fit),
      expertBytes: layout.split.expertBytes,
      headerBytes: layout.headerBytes,
    },
  }
}
