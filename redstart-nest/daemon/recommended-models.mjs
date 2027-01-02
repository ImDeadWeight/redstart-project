'use strict'

// =============================================================================
// Redstart Nest — "Recommended for this PC" in the Hugging Face browser
// =============================================================================
// A short list of models Redstart has been run on, best first, and the first
// one that runs at a comfortable speed HERE. The list is a person's judgement
// (user, 2027-01-01); what fits is measured: each size's own headers, by the
// same check as the browser's "Check fit" (hub-fit.mjs).
//
// THE ORDER is by what Redstart's own tests say (docs/model-testing.md), not by
// speed. Qwen3.6 and Qwen4 are not settled: Qwen4 passed 94% of the agent bench
// (2027-01-01), but Qwen3.6's best, 21 of 24, is one run on an older, smaller
// set. Qwen3.6 stays first, the smaller download, until both ran the same set.
//
// COMFORTABLE means one of:
//   - all of it on the GPU, with room for tools (MIN_CTX)
//   - a mixture of experts shared with RAM, where the experts can be pinned
//     beside everything else: launch-tuning.mjs pins them only with 4 GB to
//     spare, and about 8 GB was in use on the PC measured (Windows, a browser).
//     That is what separates Qwen4 Q3 from Q4 on 32 GB.
//   - no GPU: only the small model. Nothing bigger was tried on a CPU.
// When nothing is, the smallest that runs at all is given, and marked slow.
//
// Reached only after Connect, like everything else that contacts the Hub.
// =============================================================================

const GiB = 1024 ** 3

/**
 * Best first. quants: the sizes to consider, best first; each is the one
 * tested, then smaller ones of the same model.
 */
export const RECOMMENDED = Object.freeze([
  { repoId: 'unsloth/Qwen3.6-35B-A3B-GGUF', label: 'Qwen3.6 35B', quants: ['UD-Q4_K_XL', 'UD-Q3_K_XL'], why: 'Did very well in Redstart’s own tests, and it reads images.' },
  { repoId: 'unsloth/Qwen4-35B-A3B-GGUF', label: 'Qwen4 35B', quants: ['UD-Q4_K_XL', 'UD-Q3_K_XL'], why: 'Newer than Qwen3.6, and a larger download. Also did very well in Redstart’s own tests.' },
  { repoId: 'ornith-ai/Ornith-1.5-9B-GGUF', label: 'Ornith 1.5 9B', quants: ['Q6_K', 'Q4_K_M'], why: 'Good with tools for its size, and it reads images.' },
  { repoId: 'unsloth/Qwen3-4B-Instruct-2507-GGUF', label: 'Qwen3 4B', quants: ['UD-Q4_K_XL'], cpu: true, why: 'Small and quick. Best for simple chats.' },
])

/** Tools need about this much; a model that only fits with less is not comfortable. */
export const MIN_CTX = 16384
/** RAM to leave beside pinned experts: 4 GB to spare and 8 for the system and other programs. */
export const RAM_BESIDE_EXPERTS = 12 * GiB
/** An expert cache on a smaller card has not been measured. */
export const MIN_EXPERTS_GPU = 8 * GiB
/** Left on the models drive after the download. */
export const DISK_SPARE = 5 * GiB

/**
 * Whether a checked size runs at a comfortable speed. Pure.
 *
 * @param {{ verdict: string, ctx: number | null, expertBytes?: number }} fit hub-fit.mjs's
 * @param {any} hw the hardware scan
 * @param {{ cpu?: boolean }} model
 */
export function isComfortable(fit, hw, model) {
  const gpuBytes = (Number(hw?.gpu?.vram) || 0) * 1024 ** 2
  const usesGpu = hw?.gpu?.unifiedMemory === true || (Array.isArray(hw?.gpu?.devices) && hw.gpu.devices.length > 0)
  if (!fit || fit.verdict === 'wont-fit' || !(fit.ctx >= MIN_CTX)) return false
  if (!usesGpu) return model.cpu === true
  if (fit.verdict === 'comfortable' || fit.verdict === 'tight') return true
  if (fit.verdict !== 'experts-offload' || hw.gpu.unifiedMemory === true) return false
  return gpuBytes >= MIN_EXPERTS_GPU && (Number(hw.memory?.total) || 0) * GiB - (fit.expertBytes ?? Infinity) >= RAM_BESIDE_EXPERTS
}

const bytesOf = (a) => (a.totalBytes === null ? null : a.totalBytes + (a.projector?.size ?? 0))

/**
 * @param {{
 *   detail: (repoId: string) => Promise<{ ok: boolean, detail?: any }>,
 *   check: (req: object) => Promise<{ ok: boolean, fit?: any }>,
 *   hardware: () => Promise<any>,
 *   freeBytes: () => Promise<number | null>,
 *   isLocal?: (artifact: any) => boolean,
 *   models?: typeof RECOMMENDED,
 * }} d isLocal: already in the models folder, so it needs no disk space
 * @returns {Promise<{ ok: true, picks: object[] } | { ok: false, error: string }>}
 *   picks: the recommended one first, then the others that are comfortable too.
 *   `slow` marks the fallback when none is. Empty: none of them runs here.
 */
export async function recommendModels({ detail, check, hardware, freeBytes, isLocal = () => false, models = RECOMMENDED }) {
  const hw = await hardware().catch(() => null)
  if (!hw) return { ok: false, error: 'This computer\'s hardware could not be read.' }
  const free = await freeBytes().catch(() => null)
  let reached = false
  const looked = await Promise.all(models.map(async (model) => {
    const found = { model, good: null, slow: null }
    try {
      const got = await detail(model.repoId)
      if (!got.ok || !got.detail) return found
      reached = true
      const d = got.detail
      if (d.gated || !d.revision || d.compat?.usable === false || d.compat?.support === 'unsupported') return found
      for (const quant of model.quants) {
        const artifact = d.artifacts.find((a) => a.quantLabel === quant && a.complete && !a.flagged)
        if (!artifact) continue
        const size = bytesOf(artifact)
        if (free !== null && !isLocal(artifact) && !(size + DISK_SPARE <= free)) continue
        const { ok, fit } = await check({ repoId: model.repoId, revision: d.revision, artifact })
        if (!ok || !fit || fit.verdict === 'wont-fit') continue
        const pick = { repoId: model.repoId, label: model.label, why: model.why, revision: d.revision, artifact, fit, slow: false }
        if (isComfortable(fit, hw, model)) { found.good = pick; break }
        found.slow = { ...pick, slow: true }
      }
    } catch { /* one model that cannot be read leaves the others */ }
    return found
  }))
  if (!reached) return { ok: false, error: 'Hugging Face could not be reached.' }
  const good = looked.map((f) => f.good).filter(Boolean)
  if (good.length) return { ok: true, picks: good }
  // The list runs from large to small, so the last that runs is the quickest.
  const slow = looked.map((f) => f.slow).filter(Boolean).at(-1)
  return { ok: true, picks: slow ? [slow] : [] }
}
