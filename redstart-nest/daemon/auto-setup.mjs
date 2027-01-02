'use strict'

// =============================================================================
// Redstart Nest — the settings a model is first set up with on this computer
// =============================================================================
// Choosing a model used to leave a 4K context and 4 threads, whatever the
// computer. This works out both, for the launcher to apply when nothing was set
// by hand and to offer when something was (src/launcher/autoSetup.ts decides).
//
// The sizes come from the same calculation as a profile the assistant saves
// (launch-profile-tool.mjs fitModel): llama.cpp's own memory plan where there
// is one, on any computer it runs on. Only the two things that depend on the
// computer are set. Speed flags are launch-tuning.mjs's, at each launch.
// =============================================================================

import * as path from 'path'
import { fitModel, resolveModelFile } from './launch-profile-tool.mjs'
import { readGgufGeneral } from './gguf-meta.mjs'
import { inferenceThreads } from './ipc/profiles.mjs'

/** Room for long documents and tools. More is there to choose, and makes a model that only just fits slower in every chat. */
export const FULL_CTX = 65536
/** When the CPU runs the model or whole layers of it: enough for tools, and a long context would only slow it down. */
export const SLOW_CTX = 16384
const ON_GPU = new Set(['comfortable', 'tight', 'experts-offload'])

/**
 * @param {{ modelPath?: unknown, kvCache?: unknown }} ask
 * @param {import('./launch-profile-tool.mjs').Readers} r
 * @returns {Promise<{ ok: true, ctxSize: number, threads: number, verdict: string } | { ok: false, reason: 'wont-fit' | 'unknown' }>}
 *   verdict: fit-calc.mjs's, for that context; 'cpu' when no GPU is used. Never throws.
 */
export async function suggestSetup(ask, r) {
  const unknown = { ok: /** @type {const} */ (false), reason: /** @type {const} */ ('unknown') }
  try {
    const modelPath = typeof ask?.modelPath === 'string' ? ask.modelPath.trim() : ''
    if (!modelPath) return unknown
    const readMeta = r.readMeta ?? readGgufGeneral
    const file = resolveModelFile(path.dirname(modelPath), path.basename(modelPath), readMeta, r.statFile)
    if (!file.ok) return unknown
    const kv = typeof ask.kvCache === 'string' ? ask.kvCache : 'off'
    const hw = r.lastHardware() ?? await r.scanHardware()
    if (!hw) return unknown
    try { await r.measure?.(file.filePath, kv, file.meta) } catch { /* the file's own header is the fallback */ }
    let { fit } = fitModel(file, { hw, kvCache: kv, targetCtx: FULL_CTX }, r)
    const gpu = (fit.budget?.gpuBytes ?? 0) > 0
    if (fit.verdict !== 'wont-fit' && !(gpu && ON_GPU.has(fit.verdict))) ({ fit } = fitModel(file, { hw, kvCache: kv, targetCtx: SLOW_CTX }, r))
    if (fit.verdict === 'wont-fit' && fit.reasons.includes('weights-exceed-memory')) return { ok: false, reason: 'wont-fit' }
    if (fit.verdict === 'wont-fit' || fit.ctx === null) return unknown
    return { ok: true, ctxSize: fit.ctx, threads: inferenceThreads(/** @type {any} */ (hw).cpu), verdict: gpu ? fit.verdict : 'cpu' }
  } catch { return unknown }
}

/** @type {import('./launch-profile-tool.mjs').Readers | null} */
let readers = null

/** The daemon's readers, the ones initLaunchProfileTool gets (setupAdminApi). */
export function initAutoSetup(r) { readers = r }

export function autoSetupHandlers() {
  return {
    'llama:suggest-setup': (ask) => (readers ? suggestSetup(ask, readers) : { ok: false, reason: 'unknown' }),
  }
}
