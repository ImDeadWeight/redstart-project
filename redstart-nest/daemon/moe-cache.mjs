'use strict'

// =============================================================================
// Redstart Nest — `--moe-cache-mib auto`: size the GPU expert cache from the
// memory a launch leaves free
// =============================================================================
// llama-server (the bundled b13002, and some custom builds) takes --moe-cache-mib N: a
// GPU cache of N MiB for the mixture-of-experts weights kept in RAM by
// --cpu-moe / --n-cpu-moe. A bigger cache means fewer experts copied over PCIe
// a token, so it is worth every MiB the GPU can spare, and NOT ONE MORE: on
// Windows the NVIDIA driver does not fail an allocation past the card's size,
// it quietly backs it with system RAM ("shared GPU memory"), and every token
// then reads across PCIe. 2026-12-14, RTX 3060 12 GB, Qwen4-35B-A3B at 131k:
// a fixed 4096 fit with a q8_0/q4_0 cache (32 t/s), and the same 4096 with
// q8_0/q8_0 (+340 MiB) left 143 MiB free and ran at 17 t/s.
//
// So a profile can say `--moe-cache-mib auto` in its extra flags, and each
// launch (and each reload after image generation) puts a number there:
//
//   cache = free - planner self x PLANNER_MARGIN - draft - projector - headroom
//
//   free       the device's free memory now, from llama-fit-params' breakdown
//              (the old chat server has already stopped: a launch only starts
//              when none runs). On one NVIDIA GPU, the lower of that and
//              nvidia-smi's: under Windows' WDDM, CUDA's own free figure can
//              count memory that is already overcommitted (8,927 MiB "free"
//              with nvidia-smi showing 143, measured the same minute).
//   self       the planner's model + context + compute for this launch's own
//              memory flags (plannerArgsFromLaunch). On the run above it said
//              4,821 MiB against 4,955 allocated, hence PLANNER_MARGIN.
//   draft      --spec-type draft-mtp: a second context the planner does not
//              take (it rejects --spec-type). Measured: 512 MiB compute + 320
//              MiB of f16 KV at 131k, against the main context's 539 + 1,957:
//              costed as the planner's compute + DRAFT_CONTEXT_SHARE of its
//              context.
//   projector  --mmproj: fit-calc.mjs's projectorCostBytes() rule (measured
//              858 + 248 MiB; the rule gives 1,158).
//   headroom   for the CUDA runtime's own buffers and the desktop growing:
//              HEADROOM_SHARE of the card, at least HEADROOM_MIN.
//
// With several GPUs the build splits the cache like the layers, so each
// device's spare room is divided by its share of the model and the smallest
// answer wins. A launch that cannot be sized (no planner beside the binary, a
// separate draft model, no GPU) or leaves less than MIN_CACHE_MIB starts with
// the cache off and says why in the run log: slow, but never past the card.
// =============================================================================

import * as fs from 'fs'
import { plannerFor, runPlanner, SLOTS } from './fit-probe.mjs'
import { projectorCostBytes } from './fit-calc.mjs'

const MiB = 1024 ** 2

export const MOE_CACHE_FLAG = '--moe-cache-mib'
export const AUTO = 'auto'
/** The planner's self figure, raised by this share (2.8% under on the one measurement). */
export const PLANNER_MARGIN = 1.05
/** An MTP draft context, as a share of the main context's cache. Measured 0.16; rounded up. */
export const DRAFT_CONTEXT_SHARE = 0.25
export const HEADROOM_SHARE = 0.03
export const HEADROOM_MIN_MIB = 256
/** Below this a cache is not worth starting. */
export const MIN_CACHE_MIB = 256
/** Cache sizes are whole multiples of this. */
export const CACHE_STEP_MIB = 64

// ---------------------------------------------------------------------------
// The flag (pure)
// ---------------------------------------------------------------------------

/** Where the flag's value is in an argument list: { index, value } (index of the value), or null. */
function findFlag(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === MOE_CACHE_FLAG) return { at: i, value: args[i + 1] ?? null, joined: false }
    if (typeof args[i] === 'string' && args[i].startsWith(`${MOE_CACHE_FLAG}=`)) return { at: i, value: args[i].slice(MOE_CACHE_FLAG.length + 1), joined: true }
  }
  return null
}

/** Whether a launch's arguments ask for an automatic expert cache. */
export function wantsAutoMoeCache(args) {
  return findFlag(args)?.value === AUTO
}

/**
 * The arguments with `auto` replaced by `mib`, or the flag dropped when mib is
 * null. Arguments without `auto` come back unchanged (a number is the
 * admin's). Never mutates.
 */
export function applyMoeCache(args, mib) {
  const f = findFlag(args)
  if (!f || f.value !== AUTO) return args
  const out = args.slice()
  const width = f.joined ? 1 : 2
  if (Number.isSafeInteger(mib) && mib > 0) out.splice(f.at, width, ...(f.joined ? [`${MOE_CACHE_FLAG}=${mib}`] : [MOE_CACHE_FLAG, String(mib)]))
  else out.splice(f.at, width)
  return out
}

// llama-server arguments that change what the planner would put on a device,
// and whether each takes a value. Everything else (ports, templates, the
// cache flags themselves, --spec-type, which the planner rejects) is left out.
const PLANNER_FLAGS = new Map([
  ['-m', true], ['--model', true],
  ['-c', true], ['--ctx-size', true],
  ['-b', true], ['--batch-size', true],
  ['-ub', true], ['--ubatch-size', true],
  ['-np', true], ['--parallel', true],
  ['-ngl', true], ['--gpu-layers', true], ['--n-gpu-layers', true],
  ['-ncmoe', true], ['--n-cpu-moe', true],
  ['-cmoe', false], ['--cpu-moe', false],
  ['-ot', true], ['--override-tensor', true],
  ['-ts', true], ['--tensor-split', true],
  ['-sm', true], ['--split-mode', true],
  ['-mg', true], ['--main-gpu', true],
  ['-dev', true], ['--device', true],
  ['-ctk', true], ['--cache-type-k', true],
  ['-ctv', true], ['--cache-type-v', true],
  ['-fa', true], ['--flash-attn', true],
  ['-nkvo', false], ['--no-kv-offload', false],
  ['-kvu', false], ['--kv-unified', false], ['--no-kv-unified', false],
  ['--swa-full', false],
  ['--fit', true],
])

/**
 * The planner's arguments for a launch: its memory flags only, in order (a
 * later one wins, as in llama-server), plus the slots llama-server keeps by
 * default and the verbosity the breakdown needs.
 */
export function plannerArgsFromLaunch(args) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const t = args[i]
    if (typeof t !== 'string') continue
    const eq = t.indexOf('=')
    const name = t.startsWith('--') && eq > 0 ? t.slice(0, eq) : t
    if (!PLANNER_FLAGS.has(name)) continue
    if (name !== t) { out.push(t); continue }
    if (PLANNER_FLAGS.get(name)) {
      if (i + 1 >= args.length) break
      out.push(t, args[++i])
    } else {
      out.push(t)
    }
  }
  if (!out.some((t) => t === '-np' || t === '--parallel' || t.startsWith('--parallel='))) out.push('-np', String(SLOTS))
  out.push('-lv', '4')
  return out
}

/** The value of the last of these flags in a list, or null. */
function lastValue(args, names) {
  let v = null
  for (let i = 0; i < args.length; i++) {
    const t = args[i]
    if (names.includes(t)) v = args[i + 1] ?? null
    else for (const n of names) if (n.startsWith('--') && typeof t === 'string' && t.startsWith(`${n}=`)) v = t.slice(n.length + 1)
  }
  return v
}

/** What the planner cannot see in a launch: { mtp, separateDraft, mmprojPath (null when not on the GPU) }. */
export function launchExtras(args) {
  const spec = lastValue(args, ['--spec-type']) ?? ''
  const separateDraft = lastValue(args, ['-md', '--model-draft']) !== null
  const offloadOff = args.includes('--no-mmproj-offload')
  return {
    mtp: /mtp/i.test(spec),
    separateDraft,
    mmprojPath: offloadOff ? null : lastValue(args, ['--mmproj']),
  }
}

// ---------------------------------------------------------------------------
// The size (pure)
// ---------------------------------------------------------------------------

/**
 * The cache for one launch, from the planner's first breakdown (fit-probe.mjs
 * DeviceRow, with freeMiB and totalMiB), in MiB, or { mib: null, reason }.
 *
 * @param {{ breakdown: { devices: Array<{ name: string, totalMiB: number, freeMiB: number, modelMiB: number, contextMiB: number, computeMiB: number }>, host: { modelMiB: number } },
 *   extras: ReturnType<typeof launchExtras>, projectorBytes?: number, smiFreeMiB?: number[] | null }} p
 * @returns {{ mib: number, detail: string } | { mib: null, reason: string }}
 */
export function sizeMoeCache({ breakdown, extras, projectorBytes = 0, smiFreeMiB = null }) {
  const devices = breakdown?.devices ?? []
  if (!devices.length) return { mib: null, reason: 'llama.cpp lists no GPU' }
  if (extras.separateDraft) return { mib: null, reason: 'a separate draft model (-md) is not measured' }
  const totalModel = devices.reduce((a, d) => a + d.modelMiB, 0)
  let best = Infinity
  let first = null
  devices.forEach((d, i) => {
    let free = d.freeMiB
    // nvidia-smi only when the two lists are plainly the same one card.
    if (devices.length === 1 && /^CUDA/i.test(d.name) && smiFreeMiB?.length === 1 && Number.isFinite(smiFreeMiB[0])) free = Math.min(free, smiFreeMiB[0])
    const self = (d.modelMiB + d.contextMiB + d.computeMiB) * PLANNER_MARGIN
    // The draft context and the projector go on the main device (the first).
    const draft = i === 0 && extras.mtp ? d.computeMiB + d.contextMiB * DRAFT_CONTEXT_SHARE : 0
    const projector = i === 0 ? projectorBytes / MiB : 0
    const headroom = Math.max(HEADROOM_MIN_MIB, d.totalMiB * HEADROOM_SHARE)
    const left = free - self - draft - projector - headroom
    const share = totalModel > 0 ? d.modelMiB / totalModel : 1 / devices.length
    if (share > 0) best = Math.min(best, left / share)
    if (i === 0) first = { free, self, draft, projector, headroom }
  })
  // No more than the experts in RAM could fill (the host's weights bound them).
  const hostCap = breakdown.host?.modelMiB > 0 ? breakdown.host.modelMiB : Infinity
  const mib = Math.floor(Math.min(best, hostCap) / CACHE_STEP_MIB) * CACHE_STEP_MIB
  const r = (n) => Math.round(n).toLocaleString('en-US')
  const detail = `${r(first.free)} MiB free - ${r(first.self)} model and context - ${r(first.draft)} MTP draft - ${r(first.projector)} vision - ${r(first.headroom)} headroom`
  if (!Number.isFinite(mib) || mib < MIN_CACHE_MIB) return { mib: null, reason: `not enough GPU memory left (${detail})` }
  return { mib, detail }
}

// ---------------------------------------------------------------------------
// At launch
// ---------------------------------------------------------------------------

/** nvidia-smi's free MiB per GPU, or null when it cannot be asked. */
export async function nvidiaFreeMiB(execFileAsync) {
  if (typeof execFileAsync !== 'function') return null
  try {
    const out = await execFileAsync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { timeout: 10_000, windowsHide: true })
    const list = String(out?.stdout ?? '').split(/\r?\n/).map((l) => parseInt(l, 10)).filter(Number.isFinite)
    return list.length ? list : null
  } catch {
    return null
  }
}

/**
 * The arguments a launch runs with, `auto` resolved, and a line for the run
 * log (null when the launch did not ask). Never throws: anything that fails
 * starts the model with the cache off.
 *
 * @param {string[]} args the launch's arguments (buildArgs raw)
 * @param {{ binaryPath: string, execFileAsync?: Function, run?: typeof runPlanner, statSync?: typeof fs.statSync }} d
 * @returns {Promise<{ args: string[], logLine: string | null, hostMiB?: number }>} hostMiB: the weights this launch keeps in RAM
 */
export async function resolveMoeCache(args, { binaryPath, execFileAsync, run = runPlanner, statSync = fs.statSync }) {
  if (!wantsAutoMoeCache(args)) return { args, logLine: null }
  const off = (why) => ({ args: applyMoeCache(args, null), logLine: `[redstart] MoE cache: auto → off (${why})` })
  const planner = plannerFor(binaryPath, { statSync })
  if (!planner) return off('no llama-fit-params beside llama-server to measure with')
  const extras = launchExtras(args)
  let breakdown
  try {
    breakdown = await run(planner, plannerArgsFromLaunch(args))
  } catch (err) {
    return off(`llama-fit-params: ${String(err?.message ?? err).slice(0, 200)}`)
  }
  let projectorBytes = 0
  if (extras.mmprojPath) {
    try { projectorBytes = projectorCostBytes(statSync(extras.mmprojPath).size) } catch { /* unreadable: llama-server will say so */ }
  }
  const smiFreeMiB = await nvidiaFreeMiB(execFileAsync)
  const sized = sizeMoeCache({ breakdown, extras, projectorBytes, smiFreeMiB })
  if (sized.mib === null) return off(sized.reason)
  return { args: applyMoeCache(args, sized.mib), logLine: `[redstart] MoE cache: auto → ${sized.mib} MiB (${sized.detail})`, hostMiB: breakdown.host?.modelMiB }
}
