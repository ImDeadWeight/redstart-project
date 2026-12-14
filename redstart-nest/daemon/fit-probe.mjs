'use strict'

// =============================================================================
// Redstart Nest — llama.cpp's own memory plan for a model (the fit
// calculator's measured tier; fit-calc.mjs takes what this returns)
// =============================================================================
// llama.cpp ships a planner, llama-fit-params, in the same release archive as
// llama-server (and from the same build). Given a model and the arguments a
// launch would use, it loads the file's metadata (never the weights), asks
// each backend what the model, the context and the compute buffers would take
// on each device, and prints a memory breakdown. It knows what no hand rule
// here keeps up with: Qwen4's n-gram table and the input embedding stay on the
// CPU, an MTP head is not loaded, a sparse-attention indexer has its own
// cache. Measured on an RTX 3060 (b13002), each run takes ~0.5 s to its first
// breakdown.
//
// WHAT IS READ. Only the FIRST breakdown of a run: the one for the arguments
// as given, every layer on the GPU, before the planner starts moving things to
// fit the free memory (which the running chat model holds; the fit calculator
// budgets total memory instead). The process is stopped as soon as that block
// is printed. A row looks like (MiB):
//
//   |   - CUDA0 (RTX 3060)   | 12287 = 11253 + (7446 =  6212 +   713 +   521) +  -6411 |
//   |   - Host               |                   831 =   795 +     0 +    36          |
//
//   device: total = free + (self = model + context + compute) + unaccounted
//   Host:   self = model + context + compute
//
// THREE RUNS for a mixture of experts, two otherwise, all with -np 4 (the
// slots llama-server keeps by default; the recurrent state is per slot):
//   -c CTX_LOW and -c CTX_HIGH   the context's base and its cost per token
//   --cpu-moe at CTX_LOW         the GPU side with every expert in RAM
// and the cache types the launch would pass (kv-cache.mjs, against the server
// binary's own --help).
//
// CACHED per planner (path, size, mtime), model file (path, size, mtime) and
// cache types, failures included: the approval card and the save must compute
// from the same figures (launch-profile-tool.mjs), so a planner that failed
// once keeps the arithmetic answering for that file until something changes.
// =============================================================================

import * as fs from 'fs'
import * as path from 'path'
import { spawn as nodeSpawn } from 'child_process'
import { kvCacheTypes } from './kv-cache.mjs'

const MiB = 1024 ** 2

export const PLANNER_NAME = process.platform === 'win32' ? 'llama-fit-params.exe' : 'llama-fit-params'
export const CTX_LOW = 4096
export const CTX_HIGH = 65536
/** The slope needs two sizes far enough apart; a model trained for less than this gets no measurement. */
export const CTX_HIGH_MIN = 8192
export const SLOTS = 4
/** One run, to its first breakdown. A large model's metadata loads in ~0.5 s on an SSD. */
export const RUN_TIMEOUT_MS = 30000

// ---------------------------------------------------------------------------
// Parsing (pure)
// ---------------------------------------------------------------------------

const DEVICE_ROW = /\|\s+-\s+(.+?)\s+\|\s*(\d+)\s*=\s*(\d+)\s*\+\s*\(\s*(\d+)\s*=\s*(\d+)\s*\+\s*(\d+)\s*\+\s*(\d+)\s*\)/
const HOST_ROW = /\|\s+-\s+Host\s+\|\s*(\d+)\s*=\s*(\d+)\s*\+\s*(\d+)\s*\+\s*(\d+)\s*\|/

/**
 * @typedef {{ name: string, totalMiB: number, freeMiB: number, modelMiB: number, contextMiB: number, computeMiB: number }} DeviceRow
 *   freeMiB: free when the planner ran (moe-cache.mjs sizes from it)
 * @typedef {{ devices: DeviceRow[], host: { modelMiB: number, contextMiB: number, computeMiB: number } }} Breakdown
 */

/**
 * Feed lines one at a time; returns the first complete breakdown (its device
 * rows, then its Host row), or null until there is one.
 */
export function breakdownReader() {
  /** @type {DeviceRow[]} */
  let devices = []
  return (line) => {
    if (typeof line !== 'string' || !line.includes('memory_breakdown_print')) return null
    const host = HOST_ROW.exec(line)
    if (host) {
      const out = { devices, host: { modelMiB: +host[2], contextMiB: +host[3], computeMiB: +host[4] } }
      devices = []
      return out
    }
    const d = DEVICE_ROW.exec(line)
    if (d && d[1] !== 'Host') devices.push({ name: d[1], totalMiB: +d[2], freeMiB: +d[3], modelMiB: +d[5], contextMiB: +d[6], computeMiB: +d[7] })
    return null
  }
}

/** The first breakdown in a whole text, or null. */
export function parseBreakdown(text) {
  const read = breakdownReader()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const b = read(line)
    if (b) return b
  }
  return null
}

const sum = (rows, key) => rows.reduce((a, r) => a + r[key], 0)

/**
 * fit-calc.mjs's Measured, from the runs' breakdowns. Null when they do not
 * add up (a context that shrinks as it grows, a device count that changed).
 *
 * @param {{ low: Breakdown, high: Breakdown, cpuMoe?: Breakdown | null, ctxLow: number, ctxHigh: number }} p
 * @returns {import('./fit-calc.mjs').Measured | null}
 */
export function measuredFrom({ low, high, cpuMoe = null, ctxLow, ctxHigh }) {
  if (!low || !high || !(ctxHigh > ctxLow)) return null
  if (low.devices.length !== high.devices.length) return null
  const ctxOf = (b) => sum(b.devices, 'contextMiB') + b.host.contextMiB
  const lowCtx = ctxOf(low) * MiB
  const highCtx = ctxOf(high) * MiB
  if (highCtx < lowCtx) return null
  const perToken = (highCtx - lowCtx) / (ctxHigh - ctxLow)
  const gpuDevices = low.devices.length
  const moe = cpuMoe && gpuDevices > 0 && cpuMoe.devices.length === gpuDevices
  return {
    gpuDevices,
    weightsBytes: sum(low.devices, 'modelMiB') * MiB,
    coldBytes: low.host.modelMiB * MiB,
    denseBytes: moe ? sum(cpuMoe.devices, 'modelMiB') * MiB : null,
    contextBaseBytes: Math.max(0, Math.round(lowCtx - ctxLow * perToken)),
    contextPerTokenBytes: perToken,
    gpuComputeBytes: Math.max(sum(low.devices, 'computeMiB'), sum(high.devices, 'computeMiB')) * MiB,
    hostComputeBytes: Math.max(low.host.computeMiB, high.host.computeMiB) * MiB,
    denseComputeBytes: moe ? sum(cpuMoe.devices, 'computeMiB') * MiB : null,
  }
}

/**
 * The planner's arguments for one run. -lv 4: the breakdown is printed at
 * that verbosity only.
 */
export function plannerArgs({ modelPath, ctx, kv, cpuMoe = false }) {
  const args = ['-m', modelPath, '-c', String(ctx), '-np', String(SLOTS), '-lv', '4']
  if (kv) args.push('-ctk', kv.k, '-ctv', kv.v)
  if (cpuMoe) args.push('--cpu-moe')
  return args
}

/** The two context sizes, the higher one within what the model was trained for. Null: too short to measure a slope. */
export function contextSizes(trainedCtx) {
  const high = Number.isSafeInteger(trainedCtx) && trainedCtx > 0 ? Math.min(CTX_HIGH, trainedCtx) : CTX_HIGH
  if (high < CTX_HIGH_MIN) return null
  return { low: Math.min(CTX_LOW, high / 2), high }
}

// ---------------------------------------------------------------------------
// Running it
// ---------------------------------------------------------------------------

/** The planner beside a llama-server binary, or null when that build has none. */
export function plannerFor(serverBin, { statSync = fs.statSync } = {}) {
  if (typeof serverBin !== 'string' || !serverBin) return null
  const p = path.join(path.dirname(serverBin), PLANNER_NAME)
  try { return statSync(p).isFile() ? p : null } catch { return null }
}

/**
 * Run the planner once and resolve with its first breakdown; the process is
 * stopped as soon as it has printed one. Rejects when it exits or times out
 * first.
 *
 * @param {string} planner
 * @param {string[]} args
 * @param {{ spawn?: typeof nodeSpawn, timeoutMs?: number }} [o]
 * @returns {Promise<Breakdown>}
 */
export function runPlanner(planner, args, { spawn = nodeSpawn, timeoutMs = RUN_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(planner, args, { cwd: path.dirname(planner), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      reject(err)
      return
    }
    const read = breakdownReader()
    const tail = []
    let done = false
    const finish = (fn, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { child.kill() } catch {}
      fn(value)
    }
    const timer = setTimeout(() => finish(reject, new Error(`llama-fit-params gave no memory breakdown within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)
    let partial = ''
    const onData = (chunk) => {
      const lines = (partial + chunk.toString()).split(/\r?\n/)
      partial = lines.pop() ?? ''
      for (const line of lines) {
        if (line) { tail.push(line); if (tail.length > 8) tail.shift() }
        const b = read(line)
        if (b) { finish(resolve, b); return }
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('error', (err) => finish(reject, err))
    child.on('exit', (code) => finish(reject, new Error(`llama-fit-params exited (${code}) without a memory breakdown${tail.length ? `: ${tail[tail.length - 1].slice(0, 200)}` : ''}`)))
  })
}

// ---------------------------------------------------------------------------
// The cache
// ---------------------------------------------------------------------------

/**
 * @typedef {{ ok: true, measured: import('./fit-calc.mjs').Measured } | { ok: false, error: string }} Measurement
 */

/** key → Measurement */
const cache = new Map()
/** key → Promise<Measurement> */
const pending = new Map()

/** Tests only. */
export function _clearMeasurements() { cache.clear(); pending.clear() }

/**
 * The cache key, or null when a file cannot be read (then nothing is measured).
 *
 * @param {{ planner: string, modelPath: string, kv: { k: string, v: string } | null }} p
 */
export function measurementKey({ planner, modelPath, kv }, { statSync = fs.statSync } = {}) {
  try {
    const ps = statSync(planner)
    const ms = statSync(modelPath)
    return [planner, ps.size, ps.mtimeMs, modelPath, ms.size, ms.mtimeMs, kv ? `${kv.k}/${kv.v}` : 'f16'].join('|')
  } catch {
    return null
  }
}

/**
 * The -ctk/-ctv a launch of this preset would pass, for a binary that accepts
 * `cacheTypes` (server-help.mjs's probe; null when unknown).
 */
export function launchCacheTypes(preset, cacheTypes) {
  const t = kvCacheTypes(preset, cacheTypes)
  return t ? { k: t.k, v: t.v } : null
}

/**
 * What is cached for this model, or null when it has not been measured yet.
 * Sync: the approval card's summarizer reads it.
 */
export function cachedMeasurement(p, o = {}) {
  const key = measurementKey(p, o)
  return key ? cache.get(key) ?? null : null
}

/**
 * Measure a model (or return what is cached). Never throws: a failure is a
 * Measurement with ok: false, and is cached like a success.
 *
 * @param {{ planner: string, modelPath: string, kv: { k: string, v: string } | null,
 *   moe: boolean, trainedCtx?: number | null }} p
 * @param {{ spawn?: typeof nodeSpawn, statSync?: typeof fs.statSync, timeoutMs?: number }} [o]
 * @returns {Promise<Measurement>}
 */
export async function ensureMeasurement(p, o = {}) {
  const key = measurementKey(p, o)
  if (!key) return { ok: false, error: 'the model file or llama-fit-params could not be read' }
  const hit = cache.get(key)
  if (hit) return hit
  if (pending.has(key)) return pending.get(key)
  const job = (async () => {
    /** @type {Measurement} */
    let result
    const sizes = contextSizes(p.trainedCtx ?? null)
    if (!sizes) {
      result = { ok: false, error: `the model was trained for less than ${CTX_HIGH_MIN} tokens of context` }
    } else {
      try {
        // One at a time: each run briefly initializes the GPU backend.
        const low = await runPlanner(p.planner, plannerArgs({ modelPath: p.modelPath, ctx: sizes.low, kv: p.kv }), o)
        const high = await runPlanner(p.planner, plannerArgs({ modelPath: p.modelPath, ctx: sizes.high, kv: p.kv }), o)
        const cpuMoe = p.moe && low.devices.length > 0
          ? await runPlanner(p.planner, plannerArgs({ modelPath: p.modelPath, ctx: sizes.low, kv: p.kv, cpuMoe: true }), o)
          : null
        const measured = measuredFrom({ low, high, cpuMoe, ctxLow: sizes.low, ctxHigh: sizes.high })
        result = measured ? { ok: true, measured } : { ok: false, error: 'llama-fit-params gave memory figures that do not add up' }
      } catch (err) {
        result = { ok: false, error: String(err?.message ?? err).slice(0, 300) }
      }
    }
    cache.set(key, result)
    pending.delete(key)
    return result
  })()
  pending.set(key, job)
  return job
}

// ---------------------------------------------------------------------------
// The readers propose_launch_profile uses (daemon.mjs wires them)
// ---------------------------------------------------------------------------

/**
 * Two readers over the running server binary's planner:
 *   measure(filePath, preset, meta)   async: measure the model (cached), so
 *                                     measured() has it
 *   measured(filePath, preset, meta)  sync: llama.cpp's numbers, or null (no
 *                                     planner beside the binary, not measured
 *                                     yet, or the planner failed for it)
 * meta is gguf-meta.mjs's header read: its expert count says whether to run
 * the --cpu-moe pass, its trained context bounds the higher context size.
 *
 * @param {{ serverBin: () => string | null, probeHelp: (bin: string) => Promise<{ cacheTypes: Set<string> | null }>,
 *   spawn?: typeof nodeSpawn, statSync?: typeof fs.statSync }} d
 */
export function fitReaders({ serverBin, probeHelp, spawn, statSync }) {
  const o = { spawn, statSync }
  /** binary → the cache types its --help lists (null: unknown), once probed */
  const typesByBin = new Map()
  const spec = (bin, filePath, preset, meta) => {
    const planner = plannerFor(bin, { statSync })
    if (!planner || !typesByBin.has(bin)) return null
    const experts = meta?.geometry?.ints?.expert_count
    return {
      planner,
      modelPath: filePath,
      kv: launchCacheTypes(preset, typesByBin.get(bin)),
      moe: Number.isSafeInteger(experts) && experts > 1,
      trainedCtx: meta?.contextLength ?? null,
    }
  }
  return {
    async measure(filePath, preset, meta) {
      const bin = serverBin()
      if (!bin || !plannerFor(bin, { statSync })) return
      if (!typesByBin.has(bin)) {
        let types = null
        try { types = (await probeHelp(bin))?.cacheTypes ?? null } catch {}
        typesByBin.set(bin, types)
      }
      const p = spec(bin, filePath, preset, meta)
      if (p) await ensureMeasurement(p, o)
    },
    measured(filePath, preset, meta) {
      const bin = serverBin()
      const p = bin ? spec(bin, filePath, preset, meta) : null
      const r = p ? cachedMeasurement(p, o) : null
      return r?.ok ? r.measured : null
    },
  }
}
