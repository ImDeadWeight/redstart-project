'use strict'

// =============================================================================
// Redstart Nest — GGUF header metadata (general.* keys, trained context, geometry)
// =============================================================================
// Reads the `general.*` string keys of a GGUF file's header: architecture,
// name, basename, size label. Used to check a chat-template override against
// the model it is about to be applied to (chat-template-choice.mjs), because a
// file name or display name is not a reliable identity.
//
// Also the one architecture key a person asks about: `<arch>.context_length`,
// the context the model was trained for (redstart_info's models on disk).
//
// And the model's GEOMETRY (redstart-info piece 3, the fit calculator): every
// integer `<arch>.*` key (block_count, attention.head_count_kv, key_length,
// full_attention_interval, ssm.*, ...) and the vocabulary size, the count in
// the header of the `tokenizer.ggml.tokens` array. fit-calc.mjs sizes the KV
// cache and the compute buffer from these; it is the "exact" tier of the fit
// calculator plan (Tier 2), read off the file the profile will load.
//
// GGUF layout (v2/v3): magic "GGUF", u32 version, u64 tensor count, u64 kv
// count, then kv pairs: string key, u32 value type, value. Strings are a u64
// length plus bytes. Writers (gguf-py, llama.cpp) put general.architecture
// first and the general.* block before the tokenizer arrays.
//
// BOUNDED: only the first READ_LIMIT bytes are read, and parsing stops at the
// first key outside general.* and <arch>.* once the architecture is known,
// except that the short tokenizer.ggml.* keys are walked up to the tokens
// array, whose element count is read and the parse stops there. Once a
// tokenizer key is seen no <arch>.* key is read any more (writers put them
// all before the tokenizer). The tokenizer arrays are tens of MB; nothing
// here walks them. A header that
// does not fit, is not GGUF, or is truncated yields what was read so far (or
// null), never a throw: the caller treats "unknown" as "cannot check".
// =============================================================================

import * as fs from 'fs'

const READ_LIMIT = 1024 * 1024

// Byte sizes of the fixed-width GGUF value types (spec: gguf.md).
const FIXED = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }
const T_STRING = 8
const T_ARRAY = 9
// The integer types a count can be stored as: u8, i8, u16, i16, u32, i32, u64, i64.
const INTEGER = new Set([0, 1, 2, 3, 4, 5, 10, 11])
/** An integer array longer than this (per-layer values run to a few hundred) is skipped. */
const MAX_INT_ARRAY = 4096
const TOKENIZER = 'tokenizer.ggml.'
const TOKENS_KEY = 'tokenizer.ggml.tokens'

/**
 * @typedef {{
 *   ints: Record<string, number>,
 *   arrays: Record<string, number[]>,
 *   vocabSize: number | null,
 * }} GgufGeometry
 *   ints: every integer <arch>.* key, without the "<arch>." prefix
 *   ("block_count", "attention.head_count_kv"); arrays: the integer arrays
 *   among them (a per-layer head_count_kv); vocabSize: the tokens array's count
 */

/**
 * Parse general.* string keys, the trained context and the geometry out of a
 * GGUF header buffer.
 *
 * @param {Buffer} buf the start of the file
 * @returns {{ version: number, architecture: string | null, name: string | null,
 *   basename: string | null, sizeLabel: string | null, type: string | null, contextLength: number | null,
 *   geometry: GgufGeometry } | null}
 *   null when not GGUF
 */
export function parseGgufGeneral(buf) {
  if (buf.length < 24 || buf.toString('ascii', 0, 4) !== 'GGUF') return null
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
  const skip = (type) => {
    if (type === T_STRING) { str(); return }
    if (type === T_ARRAY) {
      const elem = u32()
      const count = u64()
      if (elem === T_STRING) { for (let i = 0n; i < count; i++) str(); return }
      const size = FIXED[elem]
      if (!size) throw new RangeError('bad array type')
      const bytes = Number(count) * size
      need(bytes)
      o += bytes
      return
    }
    const size = FIXED[type]
    if (!size) throw new RangeError('bad type')
    need(size)
    o += size
  }

  const integer = (type) => {
    const size = FIXED[type]
    need(size)
    const v = size === 8
      ? Number(type === 11 ? buf.readBigInt64LE(o) : buf.readBigUInt64LE(o))
      : (type === 1 || type === 3 || type === 5) ? buf.readIntLE(o, size) : buf.readUIntLE(o, size)
    o += size
    return v
  }

  /** @type {Record<string, string>} */
  const general = {}
  /** @type {GgufGeometry} */
  const geometry = { ints: {}, arrays: {}, vocabSize: null }
  let version = 0
  let contextLength = null
  let inTokenizer = false
  try {
    version = u32()
    u64() // tensor count
    const kvCount = u64()
    for (let i = 0n; i < kvCount; i++) {
      const key = str()
      const type = u32()
      const arch = general['general.architecture']
      if (key.startsWith(TOKENIZER)) {
        if (!arch) break
        inTokenizer = true
        if (key === TOKENS_KEY && type === T_ARRAY) {
          u32() // element type
          const n = Number(u64())
          geometry.vocabSize = Number.isSafeInteger(n) && n > 0 ? n : null
          break
        }
        skip(type)
        continue
      }
      if (inTokenizer) break
      if (arch && !key.startsWith('general.') && !key.startsWith(`${arch}.`)) break
      if (key.startsWith('general.') && type === T_STRING) general[key] = str()
      else if (arch && key.startsWith(`${arch}.`) && INTEGER.has(type)) {
        const n = integer(type)
        const name = key.slice(arch.length + 1)
        if (Number.isSafeInteger(n) && n >= 0) geometry.ints[name] = n
        if (name === 'context_length') contextLength = Number.isSafeInteger(n) && n > 0 ? n : null
      } else if (arch && key.startsWith(`${arch}.`) && type === T_ARRAY) {
        const elem = u32()
        const count = u64()
        const size = FIXED[elem]
        if (INTEGER.has(elem) && count <= BigInt(MAX_INT_ARRAY)) {
          const values = []
          for (let j = 0n; j < count; j++) values.push(integer(elem))
          geometry.arrays[key.slice(arch.length + 1)] = values
        } else if (elem === T_STRING) {
          for (let j = 0n; j < count; j++) str()
        } else {
          if (!size) throw new RangeError('bad array type')
          need(Number(count) * size)
          o += Number(count) * size
        }
      } else skip(type)
    }
  } catch {
    // Truncated or unusual header: keep what was read.
  }
  return {
    version,
    architecture: general['general.architecture'] ?? null,
    name: general['general.name'] ?? null,
    basename: general['general.basename'] ?? null,
    sizeLabel: general['general.size_label'] ?? null,
    type: general['general.type'] ?? null,
    contextLength,
    geometry,
  }
}

/**
 * Read a model file's general.* metadata. Null when the file cannot be read
 * or is not GGUF.
 *
 * @param {string} filePath
 */
export function readGgufGeneral(filePath) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(READ_LIMIT)
    const n = fs.readSync(fd, buf, 0, READ_LIMIT, 0)
    return parseGgufGeneral(buf.subarray(0, n))
  } catch {
    return null
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch {}
  }
}
