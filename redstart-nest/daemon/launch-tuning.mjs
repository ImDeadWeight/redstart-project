'use strict'

// =============================================================================
// Redstart Nest — launch tuning: the speed flags that suit THIS model
// =============================================================================
// Every model used to be launched the same way. This reads the model's GGUF
// header and its size against the card, and adds the flags that measured
// faster for that kind of model. Two rules, each from the launch bench on an
// RTX 3060 (docs/model-testing.md, "Launch flags"):
//
//   experts   a mixture-of-experts model bigger than the GPU that fits in RAM: experts in RAM
//             with a GPU cache for the busy ones, sized by moe-cache.mjs.
//             Faster than llama-server's own --fit on Qwen4 Q3 (29 GB), by 19-34%.
//             On Qwen3.6 (21 GB) about even while memory-mapped, and 5-23% faster
//             with the profile's memory-mapping off. Not on Qwen4 Q4
//             (34 GB, with 31 of RAM): there a miss in the cache reads the disk.
//   drafting  any other model that fits the GPU: --spec-default, which drafts
//             from text already in the context. Nothing lost writing or
//             thinking, 2-5x when the answer repeats the prompt (an edit). A model
//             with its own draft head uses both: on Ornith 9B that kept the
//             edits (3.2x) and added 37% thinking, for 20% slower reading.
//
// What it does NOT touch, because they change answers or cost something a
// person should choose: context size, cache precision, sampling, thinking,
// memory-mapping (RAM and a slower load), the draft head of an MoE (on
// Qwen3.6 a clear gain only with memory-mapping off; slower on Qwen4).
//
// HAND-SET WINS. A rule stands aside when the profile already sets anything in
// its area, in a field or in the extra flags, and `tuning: false` turns it all
// off. Nothing is written to the profile: it is decided at each launch, so a
// profile whose model is changed does not carry the last model's flags.
//
// Only what was measured: one NVIDIA card, and a build whose --help lists the
// flag. Anything unknown means no tuning.
// =============================================================================

import * as fs from 'fs'
import * as os from 'os'
import { readGgufGeneral } from './gguf-meta.mjs'
import { splitExtraArgs } from './extra-args.mjs'
import { MOE_CACHE_FLAG, AUTO } from './moe-cache.mjs'

const MiB = 1024 ** 2

/** A model past this share of the card does not fit beside its context. */
export const FITS_SHARE = 0.9
/** A smaller expert cache than this was never measured to beat --fit, so the rule is dropped. */
export const MIN_TUNED_CACHE_MIB = 2048

const PLACEMENT_FLAGS = new Set([
  '-ngl', '--gpu-layers', '--n-gpu-layers', '-fit', '--fit', '-cmoe', '--cpu-moe', '-ncmoe', '--n-cpu-moe',
  MOE_CACHE_FLAG, '--moe-cache-cpu-share', '-ot', '--override-tensor', '-ts', '--tensor-split', '-sm', '--split-mode',
  '-mg', '--main-gpu', '-dev', '--device', '-ncffn', '--n-cpu-ffn',
])
const isDraftFlag = (f) => /^--(spec|draft|model-draft)/.test(f) || f === '-md'

/** Bytes of a model on disk, all its shards together, or null. */
export function modelBytes(file, { statSync = fs.statSync } = {}) {
  try {
    const m = /^(.*-)\d{5}-of-(\d{5})(\.gguf)$/i.exec(file)
    if (!m) return statSync(file).size
    let total = 0
    for (let i = 1; i <= Number(m[2]); i++) total += statSync(`${m[1]}${String(i).padStart(5, '0')}-of-${m[2]}${m[3]}`).size
    return total
  } catch { return null }
}

/**
 * The flags to add, and why. Pure.
 *
 * @param {{
 *   config: object, meta: ReturnType<typeof readGgufGeneral>, bytes: number | null,
 *   gpuMiB: number[], ramBytes: number,
 *   help: { specDefault?: boolean, specMix?: boolean, moeCache?: boolean } | null,
 * }} input gpuMiB: each NVIDIA card's total memory; ramBytes: the computer's
 * @returns {{ rule: 'experts' | 'drafting' | null, args: string[], why: string }}
 */
export function planTuning({ config, meta, bytes, gpuMiB, ramBytes, help }) {
  const none = (why) => ({ rule: null, args: [], why })
  if (config?.tuning === false) return none('turned off in this profile')
  if (!meta?.architecture || !bytes) return none('the model file could not be read')
  if (gpuMiB.length !== 1) return none(gpuMiB.length ? 'only measured with one GPU' : 'only measured on NVIDIA GPUs')

  const set = splitExtraArgs(config.additionalArgs).map((a) => a.split('=')[0])
  const isMoe = (meta.geometry?.ints?.expert_count ?? 0) > 0
  const fits = bytes <= gpuMiB[0] * MiB * FITS_SHARE

  if (isMoe) {
    if (fits) return none('a mixture-of-experts model that fits the GPU')
    if (bytes > ramBytes) return none('bigger than this computer\'s memory, where an expert cache did not help')
    if (!help?.moeCache) return none('this llama-server has no expert cache')
    const placed = (v) => v !== undefined && v !== null
    if (placed(config.gpuLayers) || placed(config.nCpuMoe) || set.some((f) => PLACEMENT_FLAGS.has(f))) return none('the profile places the model itself')
    // Qwen4's n-gram table is 11 GB of lookups: RAM, never the GPU.
    const table = meta.architecture.startsWith('qwen4') ? ['-ot', 'per_layer_token_embd=CPU'] : []
    return {
      rule: 'experts',
      args: ['--fit', 'off', '-ngl', '99', '--cpu-moe', MOE_CACHE_FLAG, AUTO, ...table],
      why: 'a mixture-of-experts model bigger than the GPU: experts in RAM, the busy ones cached on the GPU',
    }
  }
  if (!fits) return none('bigger than the GPU, where nothing has been measured to help')
  if (!help?.specDefault) return none('this llama-server cannot draft from the context')
  if (set.some(isDraftFlag)) return none('the profile sets its own drafting')
  if ((meta.geometry?.ints?.nextn_predict_layers ?? 0) > 0 && help.specMix) {
    return { rule: 'drafting', args: ['--spec-type', 'draft-mtp,ngram-mod'], why: 'drafts with the model\'s own draft head and from text already in the chat' }
  }
  return { rule: 'drafting', args: ['--spec-default'], why: 'drafts from text already in the chat, which speeds up edits' }
}

/** Each NVIDIA card's total memory in MiB; empty when there is none. */
async function nvidiaTotalMiB(execFileAsync) {
  if (typeof execFileAsync !== 'function') return []
  try {
    const { stdout } = await execFileAsync('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 10_000 })
    return stdout.split(/\r?\n/).map((l) => parseInt(l, 10)).filter((n) => n > 0)
  } catch { return [] }
}

/** planTuning with its facts gathered. Never throws. */
export async function tuneLaunch(config, { help, execFileAsync }) {
  if (config?.tuning === false || !(help?.specDefault || help?.moeCache)) {
    return planTuning({ config, meta: null, bytes: null, gpuMiB: [], ramBytes: 0, help })
  }
  return planTuning({
    config,
    meta: config?.modelPath ? readGgufGeneral(config.modelPath) : null,
    bytes: config?.modelPath ? modelBytes(config.modelPath) : null,
    gpuMiB: await nvidiaTotalMiB(execFileAsync),
    ramBytes: os.totalmem(),
    help,
  })
}

/** The run log's line. */
export function tuningLogLine({ rule, args, why }) {
  return rule ? `[redstart] tuning: ${args.join(' ')} (${why})` : `[redstart] tuning: nothing added (${why})`
}

/** The size in a sized argument list, or null when the cache was left off. */
export function sizedCacheMiB(args) {
  const i = args.indexOf(MOE_CACHE_FLAG)
  const n = i === -1 ? NaN : Number(args[i + 1])
  return Number.isFinite(n) ? n : null
}
