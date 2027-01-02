'use strict'

// =============================================================================
// Redstart Nest — a GGUF file's tensor list, and where each tensor will live
// =============================================================================
// gguf-meta.mjs reads the header's settings and stops before the tokenizer.
// This module walks the WHOLE header (settings, tokenizer arrays, then the
// tensor list) so the fit calculator can tell apart, before anything is
// downloaded (hub-fit.mjs reads the header with HTTP range requests):
//
//   gpu      tensors llama-server offloads: attention, dense FFN, norms, output
//   experts  mixture-of-experts tensors (`*_exps.*`): first to move to RAM
//   cold     tables llama.cpp keeps on the CPU even with every layer on the
//            GPU, read a few rows a token: the input embedding (token_embd)
//            and per-layer token tables (Qwen4's n-gram table,
//            per_layer_token_embd, 10.7 GiB of its Q4 download). With mmap on
//            they are paged from the file and need not fit in RAM.
//   unloaded the multi-token-prediction head (the last nextn_predict_layers
//            blocks): llama-server does not load it unless drafting with it.
//
// This mirrors what llama.cpp's planner reported on b13002 (fit-probe.mjs):
// Qwen4-35B-A3B's CPU-kept "Host" model buffer was token_embd plus the n-gram
// table, and Ornith 9B's was token_embd alone. When a file has no output.weight
// the output reuses token_embd, which llama.cpp then also places on the GPU,
// so it is counted in both places (erring high).
//
// Tensor sizes come from the data OFFSETS, not from a table of quant block
// sizes: tensor i ends where tensor i+1 begins, and the last one at the end of
// the file. A quant type added upstream next month needs no change here.
//
// GGUF layout (v2/v3): magic, u32 version, u64 tensor count, u64 kv count, kv
// pairs, then per tensor: name string, u32 n_dims, n_dims x u64, u32 type,
// u64 offset (relative to the data section). The data section starts at the
// end of the tensor list, rounded up to general.alignment (default 32).
//
// Pure: buffers in, numbers out. Never throws on a bad header. The one
// exception is readLocalSplit() at the end, which reads files already in the
// models folder for launch-profile-tool.mjs's fallback (when llama.cpp's
// planner cannot run), so a profile and Check fit agree on the same file.
// =============================================================================

import * as nodeFs from 'fs'

const FIXED = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }
const T_STRING = 8
const T_ARRAY = 9
const DEFAULT_ALIGNMENT = 32
/** Far beyond any real model (Qwen4-35B-A3B: about 1,500); a guard on a hostile count. */
const MAX_TENSORS = 200_000
const MAX_DIMS = 8

/**
 * @typedef {{ name: string, offset: number }} TensorInfo
 * @typedef {{
 *   complete: true,
 *   version: number,
 *   alignment: number,
 *   dataStart: number,
 *   tensors: TensorInfo[],
 * } | { complete: false, bad: boolean }} GgufLayout
 *   complete false: `bad` when the bytes are not a GGUF header at all,
 *   otherwise the buffer ended before the tensor list did (read more)
 */

/**
 * Walk a GGUF header to the end of its tensor list.
 *
 * @param {Buffer} buf the start of the file
 * @returns {GgufLayout}
 */
export function parseGgufLayout(buf) {
  if (buf.length < 4) return { complete: false, bad: false }
  if (buf.toString('ascii', 0, 4) !== 'GGUF') return { complete: false, bad: true }
  let o = 4
  const need = (n) => { if (o + n > buf.length) throw new RangeError('truncated') }
  const u32 = () => { need(4); const v = buf.readUInt32LE(o); o += 4; return v }
  const u64 = () => { need(8); const v = buf.readBigUInt64LE(o); o += 8; return v }
  const str = () => {
    const n = u64()
    if (n > BigInt(buf.length)) throw new RangeError('truncated')
    need(Number(n))
    const s = buf.toString('utf8', o, o + Number(n))
    o += Number(n)
    return s
  }
  const skipStr = () => {
    const n = u64()
    if (n > BigInt(buf.length)) throw new RangeError('truncated')
    need(Number(n))
    o += Number(n)
  }
  const bad = () => { throw new TypeError('bad') }
  const skip = (type) => {
    if (type === T_STRING) { skipStr(); return }
    if (type === T_ARRAY) {
      const elem = u32()
      const count = u64()
      if (elem === T_STRING) { for (let i = 0n; i < count; i++) skipStr(); return }
      const size = FIXED[elem]
      if (!size) bad()
      if (count > BigInt(buf.length)) throw new RangeError('truncated')
      const bytes = Number(count) * size
      need(bytes)
      o += bytes
      return
    }
    const size = FIXED[type]
    if (!size) bad()
    need(size)
    o += size
  }

  try {
    const version = u32()
    if (version < 2 || version > 3) bad()
    const tensorCount = u64()
    const kvCount = u64()
    if (tensorCount > BigInt(MAX_TENSORS) || kvCount > 1_000_000n) bad()
    let alignment = DEFAULT_ALIGNMENT
    for (let i = 0n; i < kvCount; i++) {
      const key = str()
      const type = u32()
      if (key === 'general.alignment' && type === 4) {
        const a = u32()
        if (a > 0 && (a & (a - 1)) === 0) alignment = a
        continue
      }
      skip(type)
    }
    /** @type {TensorInfo[]} */
    const tensors = []
    for (let i = 0; i < Number(tensorCount); i++) {
      const name = str()
      const dims = u32()
      if (dims > MAX_DIMS) bad()
      need(dims * 8)
      o += dims * 8
      u32() // ggml type: the size comes from the offsets, see the header
      const offset = Number(u64())
      if (!Number.isSafeInteger(offset)) bad()
      tensors.push({ name, offset })
    }
    const dataStart = Math.ceil(o / alignment) * alignment
    return { complete: true, version, alignment, dataStart, tensors }
  } catch (err) {
    return { complete: false, bad: !(err instanceof RangeError) }
  }
}

/**
 * Each tensor's size in bytes, from the offsets and the file's size. Null when
 * the offsets do not fit inside the file (a header that lies, or the wrong size).
 *
 * @param {Extract<GgufLayout, { complete: true }>} layout
 * @param {number} fileSize
 * @returns {{ name: string, bytes: number }[] | null}
 */
export function tensorSizes(layout, fileSize) {
  if (!Number.isSafeInteger(fileSize) || fileSize < layout.dataStart) return null
  const dataBytes = fileSize - layout.dataStart
  const sorted = [...layout.tensors].sort((a, b) => a.offset - b.offset)
  const out = []
  for (let i = 0; i < sorted.length; i++) {
    const end = i + 1 < sorted.length ? sorted[i + 1].offset : dataBytes
    const bytes = end - sorted[i].offset
    if (sorted[i].offset < 0 || bytes < 0 || end > dataBytes) return null
    out.push({ name: sorted[i].name, bytes })
  }
  return out
}

// Tables llama.cpp keeps on the CPU with every layer offloaded (see header).
const COLD_TENSORS = new Set(['token_embd.weight', 'per_layer_token_embd.weight'])
const EXPERT_TENSOR = /_exps\.(weight|bias|scale)$/
const BLOCK = /^blk\.(\d+)\./

/**
 * @typedef {{ gpuBytes: number, expertBytes: number, coldBytes: number, unloadedBytes: number, tensorCount: number }} TensorSplit
 *   gpuBytes: the dense part on the GPU (experts not included)
 */

/**
 * Where a model's tensors will live, summed over every shard's tensors.
 *
 * @param {{ name: string, bytes: number }[]} tensors every shard's, together
 * @param {{ blockCount?: number | null, nextn?: number | null }} [geo]
 *   the header's block_count and nextn_predict_layers (shard 1's)
 * @returns {TensorSplit}
 */
export function splitTensors(tensors, { blockCount = null, nextn = null } = {}) {
  const firstUnloaded = Number.isSafeInteger(blockCount) && Number.isSafeInteger(nextn) && nextn > 0 && nextn < blockCount
    ? blockCount - nextn
    : Infinity
  const split = { gpuBytes: 0, expertBytes: 0, coldBytes: 0, unloadedBytes: 0, tensorCount: tensors.length }
  let hasOutput = false
  let embedBytes = 0
  for (const t of tensors) {
    if (t.name === 'output.weight') hasOutput = true
    if (t.name === 'token_embd.weight') embedBytes = t.bytes
    const block = BLOCK.exec(t.name)
    if (block && Number(block[1]) >= firstUnloaded) split.unloadedBytes += t.bytes
    else if (COLD_TENSORS.has(t.name)) split.coldBytes += t.bytes
    else if (EXPERT_TENSOR.test(t.name)) split.expertBytes += t.bytes
    else split.gpuBytes += t.bytes
  }
  // Tied output: the output layer reuses token_embd, on the GPU.
  if (!hasOutput) split.gpuBytes += embedBytes
  return split
}

// ---------------------------------------------------------------------------
// Files on disk (launch-profile-tool.mjs's fallback)
// ---------------------------------------------------------------------------

const MiB = 1024 ** 2
/** The same bounds as hub-fit.mjs: 4 MB first, doubling, at most 64 MB a file. */
export const LOCAL_FIRST_READ = 4 * MiB
export const LOCAL_MAX_HEADER = 64 * MiB

/**
 * A local GGUF file's layout and the header bytes it was read from. Null when
 * the file cannot be read, is not GGUF, or has a header past the cap.
 *
 * @param {string} filePath
 * @param {{ openSync: typeof nodeFs.openSync, readSync: typeof nodeFs.readSync, closeSync: typeof nodeFs.closeSync }} [fsImpl]
 */
export function readFileLayout(filePath, fsImpl = nodeFs) {
  let fd
  try {
    fd = fsImpl.openSync(filePath, 'r')
    for (let want = LOCAL_FIRST_READ; ; want = Math.min(want * 2, LOCAL_MAX_HEADER)) {
      const buf = Buffer.alloc(want)
      const n = fsImpl.readSync(fd, buf, 0, want, 0)
      const layout = parseGgufLayout(buf.subarray(0, n))
      if (layout.complete) return { layout, buf: buf.subarray(0, n) }
      if (layout.bad || n < want || want >= LOCAL_MAX_HEADER) return null
    }
  } catch {
    return null
  } finally {
    if (fd !== undefined) try { fsImpl.closeSync(fd) } catch {}
  }
}

const localSplits = new Map()
/** Tests only. */
export function _clearLocalSplits() { localSplits.clear() }

/**
 * Where a model's tensors go, from the files on disk: every part of a split
 * model, in order. Cached by each part's size and modified time, so a card and
 * the save after it read the headers once. Null when any part cannot be read.
 *
 * @param {string[]} paths the model's files, part 1 first
 * @param {{ blockCount?: number | null, nextn?: number | null }} geo shard 1's header
 * @param {{ statSync?: typeof nodeFs.statSync, fsImpl?: Parameters<typeof readFileLayout>[1] }} [o]
 * @returns {TensorSplit | null}
 */
export function readLocalSplit(paths, geo, { statSync = nodeFs.statSync, fsImpl = nodeFs } = {}) {
  let stats
  try {
    stats = paths.map((p) => statSync(p))
  } catch {
    return null
  }
  const key = paths.map((p, i) => `${p}|${stats[i].size}|${stats[i].mtimeMs}`).join('\n') + `|${geo.blockCount}|${geo.nextn}`
  if (localSplits.has(key)) return localSplits.get(key)
  /** @type {{ name: string, bytes: number }[]} */
  const tensors = []
  let split = null
  for (let i = 0; i < paths.length; i++) {
    const read = readFileLayout(paths[i], fsImpl)
    const sizes = read ? tensorSizes(read.layout, stats[i].size) : null
    if (!sizes) break
    tensors.push(...sizes)
    if (i === paths.length - 1) split = splitTensors(tensors, geo)
  }
  localSplits.set(key, split)
  return split
}

/** Every file of a model on disk, part 1 first: one path, or a split model's parts. */
export function modelParts(file) {
  const m = /^(.*-)\d{5}(-of-(\d{5})\.gguf)$/i.exec(file)
  if (!m) return [file]
  return Array.from({ length: Number(m[3]) }, (_, i) => `${m[1]}${String(i + 1).padStart(5, '0')}${m[2]}`)
}

/** llama.cpp's own limit (--lazy-mode auto): a smaller table is loaded whole. */
export const ON_DEMAND_MIN_BYTES = 4 * 1024 * MiB

/**
 * Bytes of a model's engram (n-gram) table that llama.cpp reads from the file a
 * few rows at a time, so they need no RAM. It does so whatever the load mode:
 * --load-mode none leaves this one tensor mapped. 0 when there is none, or the
 * files cannot be read.
 */
export function onDemandTableBytes(file) {
  let total = 0
  for (const p of modelParts(file)) {
    const read = readFileLayout(p)
    let sizes = null
    try { sizes = read && tensorSizes(read.layout, nodeFs.statSync(p).size) } catch { /* gone */ }
    for (const t of sizes ?? []) if (t.name === 'per_layer_token_embd.weight' && t.bytes > ON_DEMAND_MIN_BYTES) total += t.bytes
  }
  return total
}
