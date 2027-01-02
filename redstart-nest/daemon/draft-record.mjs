'use strict'

// =============================================================================
// Redstart Nest — whether a model's own draft head earns its place here
// =============================================================================
// launch-tuning.mjs adds the draft head (MTP) to a model that has one. Whether
// that pays cannot be read from the file: it depends on how many of its guesses
// the model keeps, and on what its memory pushes off the GPU. So Nest keeps
// count of both from llama-server's own log (server-diagnostics.mjs) and
// corrects itself at the next launch.
//
// THE SHARE KEPT ONLY RAISES THE QUESTION. The same share wins on one fit and
// loses on another (Ornith 9B, docs/model-testing.md): at 128k, where the head
// costs 5 layers, prose kept 44% and wrote 42 t/s against 46 without it; at
// 256k 41% kept still wrote 21 against 14. So a low share makes one launch go
// without the head, and the two measured speeds decide from then on.
//
// NOT FOR GOOD. The share follows the work: stories keep 25% of Ornith's guesses,
// a puzzle's thinking 70%. So after RETRY_WRITTEN tokens without the head, the
// record starts over and the head gets another go.
//
// Kept per model file, llama-server binary and the settings that move memory,
// in draft-record.json in the config folder. A change to any of them starts
// over. Numbers and the model's path only, nothing from a chat.
// =============================================================================

import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { configDir } from './platform-paths.mjs'
import { readJsonOr, writeJsonAtomic } from './json-store.mjs'

/** Ornith 9B's replies with more kept than this were all faster than without the head (128k and 256k); below it, it is worth checking. */
export const DOUBT_SHARE = 0.5
/** Guesses to see before judging the share: about ten replies of a page. */
export const MIN_DRAFTED = 4000
/** Written tokens each way before the speeds are compared. */
export const MIN_WRITTEN = 2000
/** Written without the head before it is tried again: about a hundred pages. */
export const RETRY_WRITTEN = 40_000
const MAX_RECORDS = 50
const SAVE_DELAY_MS = 5000

const file = () => path.join(configDir(), 'draft-record.json')
const count = (x) => (Number.isFinite(x) && x > 0 ? x : 0)
const speed = (side) => (count(side?.ms) ? (count(side.tokens) / side.ms) * 1000 : 0)

function readAll() {
  const data = readJsonOr(file(), {})
  return data && typeof data.records === 'object' && data.records && !Array.isArray(data.records) ? data.records : {}
}

/** What the record is kept under, or null when the files cannot be read. */
export function draftKey(config, binaryPath) {
  try {
    const stamp = (f) => { const s = fs.statSync(f); return [f, s.size, Math.round(s.mtimeMs)] }
    return crypto.createHash('sha256').update(JSON.stringify([
      stamp(config.modelPath), stamp(binaryPath),
      config.ctxSize, config.batchSize, config.kvCache, config.mmprojPath, config.additionalArgs,
    ])).digest('hex').slice(0, 32)
  } catch { return null }
}

/**
 * Whether to use the head at the next launch. Pure.
 *
 * @param {{ head?: { tokens: number, ms: number, drafted: number, kept: number }, plain?: { tokens: number, ms: number } } | undefined} record
 * @returns {{ use: boolean, why: string | null }} why: for the run log, when there is something to say
 */
export function decideDraftHead(record) {
  const head = record?.head
  const drafted = count(head?.drafted)
  if (drafted < MIN_DRAFTED || count(head.tokens) < MIN_WRITTEN) return { use: true, why: null }
  const share = count(head.kept) / drafted
  const pct = `${Math.round(share * 100)}% of its draft head's guesses were kept`
  if (share >= DOUBT_SHARE) return { use: true, why: pct }
  if (count(record.plain?.tokens) < MIN_WRITTEN) return { use: false, why: `only ${pct}, so this launch measures it without the head` }
  const [withHead, without] = [speed(head), speed(record.plain)]
  const speeds = `${withHead.toFixed(1)} tokens/s with the draft head, ${without.toFixed(1)} without`
  if (withHead <= without && count(record.plain.tokens) >= RETRY_WRITTEN) return { use: true, why: `its draft head is tried again after a while without it; last time, ${speeds}` }
  // A tie goes to no head: it also slows reading.
  return { use: withHead > without, why: speeds }
}

/** decideDraftHead for this launch. Never throws: unreadable means nothing is known yet. */
export function draftHeadChoice(key) {
  try { return decideDraftHead(key ? readAll()[key] : undefined) } catch { return { use: true, why: null } }
}

/**
 * Adds one launch's totals to the record as it goes. `update` after a reply
 * (written a few seconds later, so a hard kill loses little), `close` at exit.
 *
 * @param {{ key: string, head: boolean, model: string, totals: () => { written: { tokens: number, ms: number }, draftHead: { drafted: number, kept: number } | null } }} run
 */
export function createDraftRecorder({ key, head, model, totals }) {
  const side = head ? 'head' : 'plain'
  let saved = { tokens: 0, ms: 0, drafted: 0, kept: 0 }
  let timer = null
  const save = () => {
    clearTimeout(timer)
    timer = null
    try {
      const t = totals()
      const now = { tokens: t.written.tokens, ms: Math.round(t.written.ms), drafted: t.draftHead?.drafted ?? 0, kept: t.draftHead?.kept ?? 0 }
      if (Object.keys(now).every((k) => now[k] === saved[k])) return
      const records = readAll()
      // The head back after a long spell without it: what was measured then is out of date.
      if (head && count(records[key]?.plain?.tokens) >= RETRY_WRITTEN) delete records[key]
      const old = records[key]?.[side] ?? {}
      const sum = Object.fromEntries(Object.keys(now).map((k) => [k, count(old[k]) + now[k] - saved[k]]))
      // Last, so the oldest used are the first to go.
      const record = { ...records[key], model, [side]: sum }
      delete records[key]
      records[key] = record
      writeJsonAtomic(file(), { version: 1, records: Object.fromEntries(Object.entries(records).slice(-MAX_RECORDS)) })
      saved = now
    } catch { /* a count not kept is a later decision, never a failed reply */ }
  }
  return {
    update() { if (!timer) { timer = setTimeout(save, SAVE_DELAY_MS); timer.unref?.() } },
    close: save,
  }
}
