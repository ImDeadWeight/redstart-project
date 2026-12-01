'use strict'

// =============================================================================
// Redstart Nest — finding the vision projector for a model already on disk
// =============================================================================
// A model downloaded before Nest fetched projectors (before 2026-11-20), or
// copied in by hand, has none, and nothing told the user one existed: both
// models on the owner's machine (Qwen 3.6 35B-A3B, Ornith 9B) turned out to
// have a projector published beside them. This module answers "where did this
// file come from, and does that repo have a projector?" so the Model page can
// offer "Add vision" (projector.mjs does the pairing and the launch).
//
// Where a file came from:
//   1. The record a download writes (SOURCES_INDEX in the models folder,
//      beside projectors.json, travelling with the folder). Every download
//      from 2026-11-30 on records one.
//   2. Otherwise a Hub search on the file's name without its quant suffix,
//      and a candidate counts ONLY when it holds a file with this exact name
//      AND this exact size. A byte-for-byte size match on a multi-gigabyte
//      file is the identity check; a similar name alone is never trusted,
//      since anyone can upload a repo with any name.
//
// Privacy: the search sends the model's file name to Hugging Face. It runs
// only when the user asks (the Model page's "Look for vision"), never on a
// listing or at launch.
// =============================================================================

import * as fs from 'fs'
import * as path from 'path'
import { getRepoFiles, searchGgufRepoIds, isValidRepoId } from './hf-catalog.mjs'
import { pickProjector, isProjectorFile } from './projector.mjs'

/** model basename → { repoId, revision, rfilename }. Not a .gguf, so no listing shows it. */
export const SOURCES_INDEX = 'model-sources.json'

/** At most this many search results are opened to look for the file. */
export const MAX_CANDIDATES = 8

function indexPath(modelsDir) { return path.join(modelsDir, SOURCES_INDEX) }

/** Unreadable or malformed reads as empty; entries that are not well-formed are dropped. */
export function readSources(modelsDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath(modelsDir), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (k !== path.basename(k) || !v || typeof v !== 'object') continue
      if (!isValidRepoId(v.repoId) || typeof v.rfilename !== 'string') continue
      out[k] = { repoId: v.repoId, revision: typeof v.revision === 'string' ? v.revision : null, rfilename: v.rfilename }
    }
    return out
  } catch {
    return {}
  }
}

function writeSources(modelsDir, index) {
  const tmp = indexPath(modelsDir) + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2))
  fs.renameSync(tmp, indexPath(modelsDir))
}

/** Remember which repo a model file came from. */
export function recordSource(modelsDir, modelFile, { repoId, revision = null, rfilename }) {
  if (!isValidRepoId(repoId) || typeof rfilename !== 'string') return
  const index = readSources(modelsDir)
  index[path.basename(modelFile)] = { repoId, revision: revision ?? null, rfilename }
  writeSources(modelsDir, index)
}

/** Forget a file's source (the file is going away). */
export function forgetSource(modelsDir, modelFile) {
  const index = readSources(modelsDir)
  const name = path.basename(modelFile)
  if (!(name in index)) return
  delete index[name]
  writeSources(modelsDir, index)
}

// Quant and precision tags that end a GGUF name: "-UD-Q4_K_XL", "-Q6_K",
// "-IQ3_XXS", "-BF16", "-i1-Q4_K_M". Everything from the first one on goes.
const QUANT_TOKEN = /^(ud|q\d|iq\d|bf16|f16|f32|fp16|i1|imatrix)/i
const SHARD = /-\d{5}-of-\d{5}$/i

/**
 * What to search the Hub for, from a file name: the name without .gguf, a
 * shard suffix or its quant tags. "Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf" →
 * "Qwen3.6-35B-A3B".
 */
export function searchTermFor(fileName) {
  const stem = path.basename(String(fileName)).replace(/\.gguf$/i, '').replace(SHARD, '')
  const parts = stem.split('-')
  const cut = parts.findIndex((p, i) => i > 0 && QUANT_TOKEN.test(p))
  return (cut > 0 ? parts.slice(0, cut) : parts).join('-') || stem
}

const sizeOf = (s) => (typeof s?.size === 'number' ? s.size : (typeof s?.lfs?.size === 'number' ? s.lfs.size : null))

/**
 * Find the repo a model file came from and its projector.
 *
 * @param {{ modelsDir: string, file: string, size: number, hub?: { getRepoFiles: Function, searchGgufRepoIds: Function } }} args
 * @returns {Promise<
 *   { found: true, via: 'recorded'|'search', repoId: string, revision: string|null,
 *     projector: { rfilename: string, size: number|null, sha256: string|null } | null }
 *   | { found: false, searched: number }>}
 *   `projector: null` means the file's repo was found and publishes none.
 */
export async function findVisionFor({ modelsDir, file, size, hub = { getRepoFiles, searchGgufRepoIds } }) {
  const name = path.basename(String(file))
  if (!name.toLowerCase().endsWith('.gguf') || isProjectorFile(name)) return { found: false, searched: 0 }
  const recorded = readSources(modelsDir)[name] ?? null

  const candidates = recorded
    ? [recorded.repoId]
    : (await hub.searchGgufRepoIds(searchTermFor(name), MAX_CANDIDATES)).slice(0, MAX_CANDIDATES)

  for (const repoId of candidates) {
    let repo
    try { repo = await hub.getRepoFiles(repoId) } catch { continue }
    const match = repo.siblings.find((s) => typeof s?.rfilename === 'string' &&
      path.posix.basename(s.rfilename) === name &&
      // The recorded repo is trusted by name (a re-upload may change the
      // size); a searched one only on an exact size match.
      (recorded || (size != null && sizeOf(s) === size)))
    if (!match) continue
    return { found: true, via: recorded ? 'recorded' : 'search', repoId: repo.repoId, revision: repo.revision, projector: pickProjector(repo.siblings) }
  }
  return { found: false, searched: candidates.length }
}
