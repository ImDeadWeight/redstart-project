'use strict'

// =============================================================================
// Redstart Nest — launch tuning: the speed flags that suit THIS model
// =============================================================================
// Every model used to be launched the same way. This reads the model's GGUF
// header, asks llama.cpp's planner what it needs at this context, and adds the flags that measured
// faster for that kind of model. What sets a model's speed is where its weights
// sit and how much has to move for each token, so the rules go by how it fits
// this computer, not by its name. Three fits are handled, each from the launch
// bench on an RTX 3060 (docs/model-testing.md, "Launch flags"):
//
//   experts   a mixture-of-experts model bigger than the GPU: experts in RAM with a
//             GPU cache for the busy ones, sized by moe-cache.mjs, and
//             memory-mapping off (planPinning). CUDA copies from pinned memory
//             at the link's full speed, and mapped files cannot be pinned
//             (llama.cpp's docs/moe-cache.md). Against llama-server's own --fit,
//             writing gained 23% on Qwen3.6, 37% on Qwen4 Q3, 39% on Qwen4 Q4.
//             Only when that RAM is free: mapped, the same cache gained nothing
//             on Qwen4 Q4 and little on Qwen3.6, so then it is left alone.
//             An engram (n-gram) table needs no RAM: llama.cpp reads its rows
//             from the file in every load mode.
//   fits      any other model that fits the GPU. First a smaller reserve:
//             llama-server keeps 1 GB of the card free and moves layers to the
//             CPU to get it. Ornith at 128k missed by 195 MiB, lost 2 layers of
//             34, and wrote 27% slower for it. Then drafting: --spec-default,
//             from text already in the context. Nothing lost writing or
//             thinking, 2-5x when the answer repeats the prompt (an edit). A model
//             with its own draft head uses both: on Ornith 9B that kept the
//             edits (3.2x) and added 37% thinking, for 20% slower reading.
//             Where it turns out slower, draft-record.mjs drops it at a later launch.
//   spills    the same, for a model a little too big at this context: Ornith at
//             256k, with 16 of its 34 layers on the CPU, thought 2.1x faster.
//
// What it does NOT touch, because they change answers or cost something a
// person should choose: context size, cache precision, sampling, thinking, the draft head of an MoE (on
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
import { MOE_CACHE_FLAG, AUTO, launchExtras, nvidiaFreeMiB, plannerArgsFromLaunch, resolveMoeCache } from './moe-cache.mjs'
import { modelParts, onDemandTableBytes } from './gguf-tensors.mjs'
import { projectorCostBytes } from './fit-calc.mjs'
import { plannerFor, runPlanner } from './fit-probe.mjs'
import { MMAP_OFF_ARGS } from './server-help.mjs'
import { draftHeadChoice, draftKey } from './draft-record.mjs'

const MiB = 1024 ** 2

/** Only when llama.cpp's planner cannot say: a file past this share of the card does not fit beside its context. */
export const FITS_SHARE = 0.9
/** A smaller expert cache than this was never measured to beat --fit, so the rule is dropped. */
export const MIN_TUNED_CACHE_MIB = 2048
/** GPU memory left free beside a model that fits, in MiB (llama-server's own default is 1024). */
export const RESERVE_MIB = 768
/**
 * How far past the GPU's room a model may reach and still be tuned as one that
 * nearly fits. Measured to 1.18 (Ornith 9B at 256k, Qwen3-4B at 128k).
 */
export const SPILL_SHARE = 1.2
/** A suggested context is a whole multiple of this. */
const CTX_STEP = 4096
/** RAM that must stay free after a model is pinned. Pinned memory cannot be paged out. */
export const PINNED_SPARE_MIB = 4096
/** llama-server's own limit for its cache of earlier prompts. */
const PROMPT_CACHE_MIB = 8192
/** Kept clear of it when pinned: about 1.4 GB more than the weights went at launch (Qwen3.6, 128k, vision), and room for other programs. */
const PROMPT_CACHE_CLEAR_MIB = 3072

const PLACEMENT_FLAGS = new Set([
  '-ngl', '--gpu-layers', '--n-gpu-layers', '-fit', '--fit', '-cmoe', '--cpu-moe', '-ncmoe', '--n-cpu-moe',
  MOE_CACHE_FLAG, '--moe-cache-cpu-share', '-ot', '--override-tensor', '-ts', '--tensor-split', '-sm', '--split-mode',
  '-mg', '--main-gpu', '-dev', '--device', '-ncffn', '--n-cpu-ffn', '-fitt', '--fit-target',
])
const LOAD_FLAGS = new Set(['-lm', '--load-mode', '--mmap', '--no-mmap', '--mlock', '-dio', '--direct-io', '--no-host'])
const flagNames = (config) => splitExtraArgs(config?.additionalArgs).map((a) => a.split('=')[0])
/** Whether the profile itself says what goes on the GPU. */
const placesModel = (config) => (config?.gpuLayers ?? null) !== null || (config?.nCpuMoe ?? null) !== null || flagNames(config).some((f) => PLACEMENT_FLAGS.has(f))
const isDraftFlag = (f) => /^--(spec|draft|model-draft)/.test(f) || f === '-md'

/** Bytes of a model on disk, all its shards together, or null. */
export function modelBytes(file, { statSync = fs.statSync } = {}) {
  try {
    return modelParts(file).reduce((n, p) => n + statSync(p).size, 0)
  } catch { return null }
}

/**
 * What a launch needs on the GPU with every layer there, against the room for
 * it: from the planner's first breakdown, which knows this context size, cache
 * precision and slots. A file's size does not: Qwen3-4B is 2.4 GB and needs
 * 12.5 GB at 128k. Pure; null when the breakdown has no single GPU.
 *
 * @param {{ breakdown: import('./fit-probe.mjs').Breakdown | null, projectorBytes?: number, roomMiB: number }} p
 *   roomMiB: GPU memory the launch may use, before the reserve
 * @returns {{ needMiB: number, roomMiB: number, whole: boolean } | null}
 */
export function measureFit({ breakdown, projectorBytes = 0, roomMiB }) {
  const d = breakdown?.devices?.length === 1 ? breakdown.devices[0] : null
  const needMiB = d ? Math.ceil(d.modelMiB + d.contextMiB + d.computeMiB + projectorBytes / MiB) : 0
  if (!(needMiB > 0) || !(roomMiB > 0)) return null
  return { needMiB, roomMiB: Math.floor(roomMiB), whole: needMiB + RESERVE_MIB <= roomMiB }
}

/**
 * The longest context that keeps the whole model on the GPU, from the same
 * model's need at two sizes, or null when even the weights do not fit. Pure.
 * Without a draft head, whose own memory the planner does not see.
 *
 * @param {{ fit: NonNullable<ReturnType<typeof measureFit>>, ctx: number, half: NonNullable<ReturnType<typeof measureFit>>, halfCtx: number }} p
 */
export function longestWholeContext({ fit, ctx, half, halfCtx }) {
  const perToken = (fit.needMiB - half.needMiB) / (ctx - halfCtx)
  if (!(perToken > 0)) return null
  const tokens = ctx - (fit.needMiB + RESERVE_MIB - fit.roomMiB) / perToken
  const whole = Math.floor(tokens / CTX_STEP) * CTX_STEP
  return whole >= CTX_STEP && whole < ctx ? whole : null
}

/**
 * The flags to add, and why. Pure.
 *
 * @param {{
 *   config: object, meta: ReturnType<typeof readGgufGeneral>, bytes: number | null,
 *   gpuMiB: number[], fit?: ReturnType<typeof measureFit>,
 *   help: { specDefault?: boolean, specMix?: boolean, moeCache?: boolean, fitTarget?: boolean } | null,
 *   draftHead?: { use: boolean, why: string | null },
 * }} input gpuMiB: each NVIDIA card's total memory; draftHead: what earlier launches measured (draft-record.mjs)
 * @returns {{ rule: 'experts' | 'fits' | 'spills' | null, args: string[], why: string, draftHead?: boolean | null }}
 *   draftHead: whether the model's own draft head is on, null when it was not for the tuning to say
 */
export function planTuning({ config, meta, bytes, gpuMiB, help, fit = null, draftHead = { use: true, why: null } }) {
  const none = (why) => ({ rule: null, args: [], why })
  if (config?.tuning === false) return none('turned off in this profile')
  if (!meta?.architecture || !bytes) return none('the model file could not be read')
  if (gpuMiB.length !== 1) return none(gpuMiB.length ? 'only measured with one GPU' : 'only measured on NVIDIA GPUs')

  const set = flagNames(config)
  const placed = placesModel(config)
  const isMoe = (meta.geometry?.ints?.expert_count ?? 0) > 0
  const fits = fit ? fit.whole : bytes <= gpuMiB[0] * MiB * FITS_SHARE
  const spills = !fits && !!fit && fit.needMiB <= fit.roomMiB * SPILL_SHARE

  if (isMoe) {
    if (fits) return none('a mixture-of-experts model that fits the GPU')
    if (!help?.moeCache) return none('this llama-server has no expert cache')
    if (placed) return none('the profile places the model itself')
    return {
      rule: 'experts',
      args: ['--fit', 'off', '-ngl', '99', '--cpu-moe', MOE_CACHE_FLAG, AUTO],
      why: 'a mixture-of-experts model bigger than the GPU: experts in RAM, the busy ones cached on the GPU',
    }
  }
  if (!fits && !spills) return none('bigger than the GPU, where nothing has been measured to help')
  const args = []
  const why = []
  let head = null
  if (help?.fitTarget && !placed) {
    args.push('--fit-target', String(RESERVE_MIB))
    why.push('a smaller reserve keeps more of it on the GPU')
  }
  if (help?.specDefault && !set.some(isDraftFlag)) {
    const ownHead = (meta.geometry?.ints?.nextn_predict_layers ?? 0) > 0 && help.specMix
    const useHead = ownHead && draftHead.use
    if (ownHead) head = useHead
    args.push(...(useHead ? ['--spec-type', 'draft-mtp,ngram-mod'] : ['--spec-default']))
    why.push(useHead ? 'drafts with its own draft head and from text already in the chat' : 'drafts from text already in the chat, which speeds up edits')
    if (ownHead && draftHead.why) why.push(draftHead.why)
  }
  if (!args.length) return none('the profile sets these itself, or this llama-server has no such flags')
  return { rule: fits ? 'fits' : 'spills', args, why: `${fits ? 'fits the GPU' : 'a little too big for the GPU at this context'}: ${why.join('; ')}`, draftHead: head }
}

/**
 * Memory-mapping off for a launch whose experts are in RAM behind a GPU cache,
 * when the RAM is there. Pure. Too little RAM leaves it mapped, which is slower
 * but lets the system take the pages back.
 *
 * llama-server also keeps earlier prompts in RAM, up to 8 GB. Beside a pinned
 * model that could use up the rest, so its limit comes down with what is left.
 * The cost: a chat whose saved state is over the limit is not kept, and is read
 * again in full after another request took its slot.
 *
 * @param {{ config: object, help: { mmapOffFlag?: string | null, cacheRam?: boolean } | null, hostMiB?: number | null, freeMiB: number }} input
 *   hostMiB: the weights the launch keeps in RAM; freeMiB: RAM free now
 * @returns {{ args: string[], logLine: string | null, ram: { needMiB: number, freeMiB: number, enough: boolean } | null }}
 *   ram: the free RAM this takes with its spare; null when it was not for this to decide
 */
export function planPinning({ config, help, hostMiB, freeMiB }) {
  const mapped = (why, ram = null) => ({ args: [], logLine: why && `[redstart] tuning: memory-mapping left on (${why})`, ram })
  const set = flagNames(config)
  if (config?.tuning === false || config?.noMmap || set.some((f) => LOAD_FLAGS.has(f))) return mapped(null)
  if (!help?.mmapOffFlag || !Object.hasOwn(MMAP_OFF_ARGS, help.mmapOffFlag) || !(hostMiB > 0)) return mapped(null)
  const gb = (mib) => (mib / 1024).toFixed(1)
  const spare = Math.floor(freeMiB - hostMiB)
  if (!Number.isFinite(spare)) return mapped(null)
  const ram = { needMiB: Math.ceil(hostMiB + PINNED_SPARE_MIB), freeMiB: Math.floor(freeMiB), enough: spare >= PINNED_SPARE_MIB }
  if (!ram.enough) return mapped(`off is faster, but needs ${gb(hostMiB + PINNED_SPARE_MIB)} GB of free RAM and ${gb(freeMiB)} is free`, ram)
  const args = [...MMAP_OFF_ARGS[help.mmapOffFlag]]
  const promptCache = spare - PROMPT_CACHE_CLEAR_MIB
  if (help.cacheRam && promptCache < PROMPT_CACHE_MIB && !set.some((f) => f === '-cram' || f === '--cache-ram')) args.push('--cache-ram', String(promptCache))
  return { args, logLine: `[redstart] tuning: ${args.join(' ')} (${gb(hostMiB)} GB of experts held in RAM for faster copies to the GPU, ${gb(spare)} GB left)`, ram }
}

/** Each NVIDIA card's total memory in MiB; empty when there is none. */
async function nvidiaTotalMiB(execFileAsync) {
  if (typeof execFileAsync !== 'function') return []
  try {
    const { stdout } = await execFileAsync('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 10_000 })
    return stdout.split(/\r?\n/).map((l) => parseInt(l, 10)).filter((n) => n > 0)
  } catch { return [] }
}

/**
 * measureFit for one launch, asked of the planner beside its llama-server
 * (about half a second). Null when it cannot answer. Never throws.
 *
 * `idle`: nothing else of ours holds the GPU, so what is free now is the room.
 * A preview can run beside a loaded model, and goes by the card's size instead.
 */
async function askFit({ config, args, binaryPath, execFileAsync, idle, run }) {
  const planner = plannerFor(binaryPath)
  if (!planner) return null
  try {
    const breakdown = await run(planner, plannerArgsFromLaunch(args))
    const d = breakdown?.devices?.[0]
    if (!d) return null
    const { mmprojPath } = launchExtras(args)
    let projectorBytes = 0
    if (mmprojPath) { try { projectorBytes = projectorCostBytes(fs.statSync(mmprojPath).size) } catch { /* unreadable: llama-server will say so */ } }
    const smi = idle ? await nvidiaFreeMiB(execFileAsync) : null
    const roomMiB = idle ? Math.min(d.freeMiB, smi?.length === 1 ? smi[0] : Infinity) : d.totalMiB * FITS_SHARE
    const fit = measureFit({ breakdown, projectorBytes, roomMiB })
    const ctx = Number(config?.ctxSize)
    if (!fit || fit.whole || !(ctx >= 2 * CTX_STEP)) return fit
    const halfCtx = Math.floor(ctx / 2)
    const half = await run(planner, [...plannerArgsFromLaunch(args), '-c', String(halfCtx)]).then((b) => measureFit({ breakdown: b, projectorBytes, roomMiB }), () => null)
    return { ...fit, wholeCtx: half && longestWholeContext({ fit, ctx, half, halfCtx }) }
  } catch { return null }
}

/** planTuning with its facts gathered, and whether this is the one-NVIDIA-GPU computer the rules were measured on. Never throws. */
export async function tuneLaunch(config, { help, execFileAsync, args = [], binaryPath = null, idle = true, run = runPlanner }) {
  if (config?.tuning === false || !(help?.specDefault || help?.moeCache || help?.fitTarget)) {
    return planTuning({ config, meta: null, bytes: null, gpuMiB: [], help })
  }
  const gpuMiB = await nvidiaTotalMiB(execFileAsync)
  // A profile that places the model itself would be measured as it placed it.
  const fit = gpuMiB.length === 1 && config?.modelPath && !placesModel(config) ? await askFit({ config, args, binaryPath, execFileAsync, idle, run }) : null
  const key = config?.modelPath && binaryPath ? draftKey(config, binaryPath) : null
  const plan = planTuning({
    config,
    meta: config?.modelPath ? readGgufGeneral(config.modelPath) : null,
    bytes: config?.modelPath ? modelBytes(config.modelPath) : null,
    gpuMiB,
    help,
    fit,
    draftHead: draftHeadChoice(key),
  })
  return { ...plan, draftKey: key, fit, oneGpu: gpuMiB.length === 1 }
}

/** What the launch needs on the GPU, for the run log, or null when it was not measured. */
export function fitLogLine(fit) {
  if (!fit) return null
  const gb = (mib) => (mib / 1024).toFixed(1)
  const longest = fit.wholeCtx ? `, and all of it would fit up to a context of about ${fit.wholeCtx.toLocaleString('en-US')}` : ''
  return `[redstart] fit: needs ${gb(fit.needMiB)} GB of GPU memory with everything on it, ${gb(fit.roomMiB)} GB is free (${fit.whole ? 'fits' : `does not fit${longest}`})`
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

/**
 * Everything the tuning adds to one launch, with the run log's lines. Run when
 * the previous server is gone, so its memory is free. Never throws.
 *
 * @returns {Promise<{ args: string[], lines: string[], tuning: Awaited<ReturnType<typeof tuneLaunch>>,
 *   experts: boolean, ram: ReturnType<typeof planPinning>['ram'] }>}
 *   experts: whether the expert cache was kept
 */
export async function prepareLaunch(config, { args, help, execFileAsync, binaryPath, freeRamBytes = os.freemem, run }) {
  const tuning = await tuneLaunch(config, { help, execFileAsync, args, binaryPath, run })
  const sized = await resolveMoeCache([...args, ...tuning.args], { binaryPath, execFileAsync, run })
  const lines = [fitLogLine(tuning.fit), tuningLogLine(tuning), sized.logLine].filter(Boolean)
  const roomy = (sizedCacheMiB(sized.args) ?? 0) >= MIN_TUNED_CACHE_MIB
  // Experts in RAM without a real cache in front of them is slower than
  // leaving the split to llama-server, so then neither.
  if (tuning.rule === 'experts' && !roomy) {
    return { args, lines: [...lines, '[redstart] tuning: dropped, the GPU has too little room for an expert cache'], tuning, experts: false, ram: null }
  }
  // A cache the profile asked for itself (`auto`) gains the same from pinned
  // experts, so this goes by the cache, not by who asked for it.
  const hostMiB = tuning.oneGpu && roomy && sized.hostMiB ? sized.hostMiB - onDemandTableBytes(config.modelPath) / MiB : null
  const pinning = planPinning({ config, help, hostMiB, freeMiB: freeRamBytes() / MiB })
  if (tuning.rule === 'experts' && pinning.ram && !pinning.ram.enough) {
    const gb = (mib) => (mib / 1024).toFixed(1)
    return { args, lines: [...lines, `[redstart] tuning: dropped, left to llama-server: the expert cache needs ${gb(pinning.ram.needMiB)} GB of free RAM and ${gb(pinning.ram.freeMiB)} GB is free`], tuning, experts: false, ram: pinning.ram }
  }
  return { args: [...sized.args, ...pinning.args], lines: [...lines, pinning.logLine].filter(Boolean), tuning, experts: tuning.rule === 'experts', ram: pinning.ram }
}

/**
 * How a profile's model fits this computer, for the launcher.
 *
 * `running`: a model is loaded and holds memory of its own, so this goes by
 * the card's size and leaves the RAM open.
 *
 * @returns {Promise<{ kind: 'fits' | 'spills' | 'experts' | 'experts-short' | 'big' | 'placed' | null, tuned: boolean, running: boolean,
 *   gpuNeedMiB?: number, gpuFreeMiB?: number, wholeCtx?: number | null, ramNeedMiB?: number, ramFreeMiB?: number }>}
 *   gpuNeedMiB counts the reserve; kind null: not known, and nothing to show
 */
export async function describeFit(config, { running, ...deps }) {
  const tuned = config?.tuning !== false
  const unknown = { kind: null, tuned, running }
  if (!config?.modelPath) return unknown
  if (placesModel(config)) return { ...unknown, kind: 'placed' }
  // What fits is worth knowing with the tuning off as well.
  const asked = { ...config, tuning: undefined }
  const got = running ? { tuning: await tuneLaunch(asked, { ...deps, idle: false }), experts: true, ram: null } : await prepareLaunch(asked, deps)
  const { fit, rule } = got.tuning
  if (!fit) return unknown
  const view = { ...unknown, gpuNeedMiB: fit.needMiB + RESERVE_MIB, gpuFreeMiB: fit.roomMiB, wholeCtx: fit.wholeCtx ?? null }
  if (got.ram) Object.assign(view, { ramNeedMiB: got.ram.needMiB, ramFreeMiB: got.ram.freeMiB })
  if (fit.whole) return { ...view, kind: 'fits' }
  if (rule === 'experts') return { ...view, kind: got.experts ? 'experts' : got.ram ? 'experts-short' : 'big' }
  return { ...view, kind: fit.needMiB <= fit.roomMiB * SPILL_SHARE ? 'spills' : 'big' }
}
