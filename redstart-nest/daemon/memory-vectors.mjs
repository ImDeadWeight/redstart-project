'use strict'

// =============================================================================
// Redstart Nest — cached memory vectors (agent-memory plan Phase 3.2, D17)
// =============================================================================
// One embedding per memory, kept beside memories.json so nothing that ranks
// memories has to re-embed a whole scope: memory_search embedded every memory
// on every call, and recall (D12) runs on every request, where it may never
// wait on the sidecar at all.
//
//   <config>/memory-vectors.json
//   { model: "bge-small-en-v1.5",
//     scopes: { "<scope key>": { "<memory id>": { h: "<text hash>", v: "<base64 Float32>" } } } }
//
// A vector counts only while its hash matches the memory's current text, so an
// edit makes it stale with no bookkeeping. The file names the embed model, and
// a different model drops every vector (a cosine between two models' vectors
// is noise). JSON, not the document index's SQLite: memories are JSON, a
// scope is at most 200 memories, and one store per mechanism keeps deletes
// simple (implementation doc R2).
//
// Filled, never waited for:
//   - after a memory is written (memory-storage's change hook), debounced per
//     scope, when the sidecar runs;
//   - when the daemon's sidecar starts (warmAllScopes);
//   - by memory_search, before it ranks.
// A fill also drops vectors of memories that are gone.
//
// THESE ARE NEVER EVIDENCE. A vector only ranks; nothing about trust (marks,
// the citation rule, the context rule) reads one.
// =============================================================================

import * as crypto from 'crypto'
import * as path from 'path'
import { configDir } from './platform-paths.mjs'
import { readJsonOr, writeJsonAtomic } from './json-store.mjs'
import { EMBED_MODEL } from './embed-model.mjs'

export const FILL_BATCH = 32
export const FILL_DEBOUNCE_MS = 2000

function file() { return path.join(configDir(), 'memory-vectors.json') }

/** Case- and space-insensitive, as the memory store compares texts. */
export function vectorHash(text) {
  const norm = String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 24)
}

const toB64 = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')
function fromB64(s) {
  const b = Buffer.from(String(s ?? ''), 'base64')
  if (b.length === 0 || b.length % 4 !== 0) return null
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
}

// The file, parsed once per process; this module is its only writer. Decoded
// vectors are kept beside it so a request decodes each at most once.
let cache = null   // { file, data, decoded: Map<scope, Map<id, { h, vec }>> }

function load() {
  const f = file()
  if (cache && cache.file === f) return cache
  let data = readJsonOr(f, { model: EMBED_MODEL.label, scopes: {} })
  if (!data || typeof data !== 'object' || data.model !== EMBED_MODEL.label || !data.scopes || typeof data.scopes !== 'object') {
    data = { model: EMBED_MODEL.label, scopes: {} }
  }
  cache = { file: f, data, decoded: new Map() }
  return cache
}

function save() {
  writeJsonAtomic(cache.file, cache.data)
}

function decodedScope(key) {
  const c = load()
  if (!c.decoded.has(key)) {
    const out = new Map()
    for (const [id, e] of Object.entries(c.data.scopes[key] ?? {})) {
      const vec = fromB64(e?.v)
      if (vec && vec.length === EMBED_MODEL.dimensions && typeof e.h === 'string') out.set(id, { h: e.h, vec })
    }
    c.decoded.set(key, out)
  }
  return c.decoded.get(key)
}

/**
 * The cached vectors of these memories, by id: only those whose hash matches
 * the memory's text now. Synchronous; never embeds.
 *
 * @param {string} key a scope key (memory-storage scopeKey)
 * @param {{ id: string, text: string }[]} memories
 * @returns {Map<string, Float32Array>}
 */
export function cachedVectors(key, memories) {
  const scope = decodedScope(key)
  const out = new Map()
  for (const m of memories) {
    const e = scope.get(m.id)
    if (e && e.h === vectorHash(m.text)) out.set(m.id, e.vec)
  }
  return out
}

/**
 * Embed the memories of one scope that have no current vector, and drop the
 * vectors of memories no longer in it. `memories` is the WHOLE scope. Never
 * throws; a sidecar that fails part way keeps what it already returned.
 *
 * @param {string} key
 * @param {{ id: string, text: string }[]} memories
 * @param {(texts: string[]) => Promise<Float32Array[] | null>} embed
 * @returns {Promise<number>} how many vectors were added
 */
export async function fillVectors(key, memories, embed) {
  const have = cachedVectors(key, memories)
  const missing = memories.filter((m) => !have.has(m.id))
  const fresh = []
  for (let i = 0; i < missing.length; i += FILL_BATCH) {
    const batch = missing.slice(i, i + FILL_BATCH)
    let vectors = null
    try { vectors = await embed(batch.map((m) => m.text)) } catch { vectors = null }
    if (!Array.isArray(vectors) || vectors.length !== batch.length) break
    batch.forEach((m, j) => {
      if (vectors[j]?.length === EMBED_MODEL.dimensions) fresh.push({ m, vec: Float32Array.from(vectors[j]) })
    })
  }
  // Written after the awaits, against the file as it is now: another fill may
  // have run meanwhile, and its vectors are kept.
  const c = load()
  const ids = new Set(memories.map((m) => m.id))
  const stored = { ...(c.data.scopes[key] ?? {}) }
  let changed = false
  for (const id of Object.keys(stored)) {
    if (!ids.has(id)) { delete stored[id]; changed = true }
  }
  for (const { m, vec } of fresh) {
    stored[m.id] = { h: vectorHash(m.text), v: toB64(vec) }
    changed = true
  }
  if (!changed) return 0
  if (Object.keys(stored).length) c.data.scopes[key] = stored
  else delete c.data.scopes[key]
  c.decoded.delete(key)
  try { save() } catch { /* the next fill writes it */ }
  return fresh.length
}

// ---------------------------------------------------------------------------
// Scheduling: after a write, and when the sidecar comes up
// ---------------------------------------------------------------------------

let embedder = () => null          // () => embed function, or null when the sidecar is down
let listScope = () => []           // (key) => the scope's memories
let listScopes = () => []          // () => every scope key
const timers = new Map()

/**
 * Wire the fill to the daemon: which embedder to use (null while the sidecar
 * is down) and how to read a scope. daemon.mjs calls this once; the suites
 * pass their own.
 */
export function configureVectorFill({ embed, scope, scopes }) {
  if (embed) embedder = embed
  if (scope) listScope = scope
  if (scopes) listScopes = scopes
}

/** The embedder while the sidecar runs, else null (the review's ranking uses it). */
export function currentEmbedder() { return embedder() }

/** A scope was written: fill it shortly, once per burst of writes. */
export function scheduleFill(key) {
  if (timers.has(key)) clearTimeout(timers.get(key))
  const t = setTimeout(() => { timers.delete(key); fillNow(key) }, FILL_DEBOUNCE_MS)
  t.unref?.()
  timers.set(key, t)
}

/** Fill one scope now if the sidecar runs. Resolves to how many were added. */
export async function fillNow(key) {
  const embed = embedder()
  if (!embed) return 0
  try { return await fillVectors(key, listScope(key), embed) } catch { return 0 }
}

/** Fill every scope (the sidecar just started). */
export async function warmAllScopes() {
  let n = 0
  for (const key of listScopes()) n += await fillNow(key)
  return n
}

// ---------------------------------------------------------------------------
// The recall query (agent-memory D12, implementation doc R3)
// ---------------------------------------------------------------------------
// The recall note must be the same on every turn of one flow, or the prompt
// cache breaks at the latest user message on every tool turn (D3). So the
// latest message's vector is decided ONCE: the first request that needs it
// asks the sidecar with a short timeout, and the outcome, a vector or null,
// is kept by the message's text. A sidecar that answers on the second turn
// cannot change what the first one decided. Concurrent requests share the
// one ask.

export const RECALL_QUERY_TIMEOUT_MS = 300
const QUERY_MEMO_MAX = 500
/** @type {Map<string, Promise<Float32Array | null>>} */
const queryMemo = new Map()

/**
 * The latest user message's vector for recall, or null (no sidecar, a slow
 * one, an empty message). Never throws; at most one short wait per message.
 *
 * @param {string} latest
 * @returns {Promise<Float32Array | null>}
 */
export function recallQueryVector(latest) {
  if (typeof latest !== 'string' || !latest.trim()) return Promise.resolve(null)
  const h = vectorHash(latest)
  const known = queryMemo.get(h)
  if (known) return known
  const embed = embedder()
  const p = (async () => {
    if (!embed) return null
    try {
      const r = await embed([latest], { timeoutMs: RECALL_QUERY_TIMEOUT_MS })
      return Array.isArray(r) && r[0]?.length === EMBED_MODEL.dimensions ? Float32Array.from(r[0]) : null
    } catch {
      return null
    }
  })()
  queryMemo.set(h, p)
  if (queryMemo.size > QUERY_MEMO_MAX) queryMemo.delete(queryMemo.keys().next().value)
  return p
}

/** Tests: forget the cached file, pending fills and decided queries. */
export function _resetVectors() {
  for (const t of timers.values()) clearTimeout(t)
  timers.clear()
  queryMemo.clear()
  cache = null
}
