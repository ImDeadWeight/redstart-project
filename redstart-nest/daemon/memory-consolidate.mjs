'use strict'

// =============================================================================
// Redstart Nest — automatic memory: the consolidation pass ("Tidy up")
// =============================================================================
// agent-memory plan D18, implementation doc 3.6 and R5-R7. The review
// (memory-review.mjs) sees one chat at a time, so a scope collects memories
// that say one thing twice in other words (the 3.4 near-duplicate check
// misses some rewordings and never runs on the user's own saves, R1) and
// state memories the work has moved past. This pass shows the model one
// scope's memories in clusters and asks it to tidy them.
//
// WHAT IT MAY PROPOSE. Only "merge" (several memories of one kind become one,
// an update of the newest with the others in `replaces`) and "retire" (a
// forget). Never an add: it can only rearrange what the user already has, so
// it needs no quote. A merge's text (and why) may use only the merged
// memories' own words (R6, the review's context rule with the sources as the
// only user text), so it cannot bring anything in. Everything it proposes is
// a suggestion, `via: 'tidy'`, in Automatic mode too; the user's Save vouches
// for the merged text, as for any accepted suggestion.
//
// WHAT IT SEES (clustersFor):
//   - similar: same-kind groups at a looser threshold than the save-time
//     check (words or cached vectors), so the rewordings 3.4 lets through
//     are put side by side and the model or the user decides;
//   - state: the scope's state memories, oldest first, with their age;
//   - unused: memories no recall note or memory_search has brought up in 60
//     days, counted from 2026-12-01 when recording began (R5), and only in
//     a scope of TIDY_UNUSED_MIN_SCOPE or more: the pinned block never counts
//     as a recall, and a small scope sits in the block whole, so there every
//     memory would read as unused.
// A memory the assistant saved unconfirmed, or one saved while reading the
// web (memory-storage isMarked), is never merged: the user's Save of the
// merged text would clear the mark and keep its words as the user's. It may
// still be retired. A memory a pending suggestion already targets is left
// out, so two suggestions never pull one memory two ways.
//
// WHEN (R7): after a review finishes with the model idle, for a scope that
// is due (isDue), the review's own scope and its project's; and on the
// "Tidy up" button (POST /memories/tidy). It takes the review's per-account
// lock and yields to a reply the same way (memory-review runYielding).
// =============================================================================

import { getConversation, getConversationAnyAccount } from './conversations-storage.mjs'
import { getProject, canWrite as canWriteProject } from './projects-storage.mjs'
import * as memory from './memory-storage.mjs'
import * as store from './memory-review-store.mjs'
import { cachedVectors } from './memory-vectors.mjs'
import { cleanId, looksSecret, runYielding, FUNCTION_WORDS, REVIEW_MAX_TOKENS, REVIEW_THINK_MAX_TOKENS } from './memory-review.mjs'
import { logEvent } from './logger.mjs'

const DAY_MS = 24 * 60 * 60 * 1000

/** Looser than the save-time check (NEAR_DUP_*): put side by side, not decided. */
export const TIDY_JACCARD = 0.4
/** Catches 10 of the 11 rewordings in test-memory's pairs table; close-but-different pairs come along too, for the model to leave. */
export const TIDY_COSINE = 0.85
export const MAX_GROUP = 6
export const MAX_STATE_SHOWN = 20
export const MAX_UNUSED_SHOWN = 20
export const MAX_TIDY_SHOWN = 60
export const MAX_TIDY_OPS = 5
export const UNUSED_DAYS = 60
/** A state memory this old is flagged in the block and in Settings ("may be out of date"). */
export const STATE_STALE_DAYS = 60
export const TIDY_UNUSED_MIN_SCOPE = 50
/** R5: lastRecalledAt was first written on this day (Phase 2, D14). */
export const RECALL_TRACKED_SINCE = Date.UTC(2026, 11, 1)
/** R7 / U4. */
export const DUE_MIN_MEMORIES = 20
export const DUE_EVERY_DAYS = 7
export const DUE_LARGE_SCOPE = 100

// ---------------------------------------------------------------------------
// When a scope is due (pure)
// ---------------------------------------------------------------------------

/**
 * U4: a scope of DUE_LARGE_SCOPE or more is due daily; one of
 * DUE_MIN_MEMORIES or more once a week; never tidied counts as due. The
 * daily floor on a large scope is ours: "past 100" alone would re-run the
 * pass after every review.
 */
export function isDue(count, lastAt, now = Date.now()) {
  if (count < DUE_MIN_MEMORIES) return false
  if (lastAt === null || lastAt === undefined) return true
  const since = now - lastAt
  return count >= DUE_LARGE_SCOPE ? since >= DAY_MS : since >= DUE_EVERY_DAYS * DAY_MS
}

// ---------------------------------------------------------------------------
// What the model is shown (pure)
// ---------------------------------------------------------------------------

const kindOf = (m) => m.kind ?? 'fact'
const at = (m) => m.updatedAt ?? m.createdAt ?? 0

/** A state memory's date: asOf, else when it was last written. */
function stateTime(m) {
  const t = m.asOf ? Date.parse(`${m.asOf}T00:00:00Z`) : NaN
  return Number.isFinite(t) ? t : at(m)
}

/**
 * @param {object[]} memories one scope, as listMemories returns it
 * @param {{ vectors?: Map<string, Float32Array> | null, pending?: object[], now?: number }} [opts]
 *   `pending`: the scope's suggestions still waiting; what they target is left out
 * @returns {{ similar: object[][], state: object[], unused: object[] }}
 */
export function clustersFor(memories, { vectors = null, pending = [], now = Date.now() } = {}) {
  const taken = new Set(pending.flatMap((p) => [p.targetId, ...(p.replaces ?? [])]).filter(Boolean))
  const pool = memories.filter((m) => !taken.has(m.id))

  // Similar: union-find over same-kind pairs, unmarked memories only.
  const mergeable = pool.filter((m) => !memory.isMarked(m))
  const parent = mergeable.map((_, i) => i)
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])))
  for (let i = 0; i < mergeable.length; i++) {
    for (let j = i + 1; j < mergeable.length; j++) {
      const a = mergeable[i], b = mergeable[j]
      if (kindOf(a) !== kindOf(b)) continue
      const va = vectors?.get(a.id), vb = vectors?.get(b.id)
      const close = memory.wordOverlap(a.text, b.text) >= TIDY_JACCARD || (va && vb && memory.cosineSimilarity(va, vb) >= TIDY_COSINE)
      if (close) parent[find(i)] = find(j)
    }
  }
  const groups = new Map()
  mergeable.forEach((m, i) => {
    const r = find(i)
    if (!groups.has(r)) groups.set(r, [])
    groups.get(r).push(m)
  })
  const similar = [...groups.values()]
    .filter((g) => g.length >= 2)
    .map((g) => [...g].sort((a, b) => at(b) - at(a)).slice(0, MAX_GROUP))
    .sort((a, b) => at(b[0]) - at(a[0]))
  const inSimilar = new Set(similar.flat().map((m) => m.id))

  // State: shown when there is more than one, or one gone stale.
  const states = pool.filter((m) => kindOf(m) === 'state' && !inSimilar.has(m.id)).sort((a, b) => stateTime(a) - stateTime(b))
  const staleBefore = now - STATE_STALE_DAYS * DAY_MS
  const state = states.length >= 2 || states.some((m) => stateTime(m) < staleBefore) ? states.slice(0, MAX_STATE_SHOWN) : []
  const inState = new Set(state.map((m) => m.id))

  // Unused (R5), in a scope large enough that the block cannot hold it all.
  const unusedBefore = now - UNUSED_DAYS * DAY_MS
  const unused = pool.length < TIDY_UNUSED_MIN_SCOPE ? [] : pool
    .filter((m) => !inSimilar.has(m.id) && !inState.has(m.id))
    .filter((m) => Math.max(m.createdAt ?? 0, RECALL_TRACKED_SINCE) < unusedBefore && (m.lastRecalledAt ?? 0) < unusedBefore)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    .slice(0, MAX_UNUSED_SHOWN)

  return trimToCap({ similar, state, unused })
}

/** At most MAX_TIDY_SHOWN memories: unused go first, then state, then the last groups. */
function trimToCap(c) {
  const count = () => c.similar.flat().length + c.state.length + c.unused.length
  while (count() > MAX_TIDY_SHOWN && c.unused.length) c.unused = c.unused.slice(0, -1)
  while (count() > MAX_TIDY_SHOWN && c.state.length) c.state = c.state.slice(0, -1)
  while (count() > MAX_TIDY_SHOWN && c.similar.length) c.similar = c.similar.slice(0, -1)
  return c
}

/** Every memory the clusters show, by id. */
export function shownMemories(clusters) {
  return new Map([...clusters.similar.flat(), ...clusters.state, ...clusters.unused].map((m) => [m.id, m]))
}

export function nothingToTidy(clusters) {
  return clusters.similar.length === 0 && clusters.state.length === 0 && clusters.unused.length === 0
}

export const TIDY_SCHEMA = {
  type: 'object',
  properties: {
    ops: {
      type: 'array',
      maxItems: MAX_TIDY_OPS,
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['merge', 'retire'] },
          ids: { type: 'array', items: { type: 'string' }, maxItems: MAX_GROUP },
          text: { type: 'string', maxLength: memory.MAX_MEMORY_CHARS },
          why: { type: 'string', maxLength: memory.MAX_WHY_CHARS },
        },
        // All required, as in the review's schema: llama-server's grammar
        // lets a small model skip anything optional.
        required: ['op', 'ids', 'text', 'why'],
      },
    },
  },
  required: ['ops'],
}

const TIDY_INSTRUCTIONS = [
  'You keep a short list of memories about one user. Over time the list collects memories that say the same thing twice, and notes on work that has since moved on. Below are parts of the list, in groups. Tidy them. You can only merge memories or retire one: never add anything new.',
  '- "merge": two or more memories that are really one: the same thing in other words, or an older one a newer one has replaced (the newer wins). "ids" lists all of them; "text" is the one short sentence that replaces them, using only the words and details in those memories, nothing new and nothing guessed, and without their "(why: ...)": their reasons are kept for you; "why" tells the user, in one short sentence, why they are one.',
  '- "retire": one memory that is no longer true or no longer useful, such as a state the work has moved past. "ids" is that one id; "text" is ""; "why" is the reason, one short sentence the user will read.',
  'Close is not the same: "Has a dog named Biscuit" and "Has a cat named Biscuit" are two memories, and so are "Works as a data engineer" and "Works as a data analyst". When unsure, leave them as they are. Never merge memories of different kinds.',
  'Use the ids exactly as shown, without the brackets. At most five ops. An empty list is right when nothing needs tidying.',
].join('\n\n')

function tidyLine(m, now) {
  const kind = kindOf(m)
  let label = kind
  if (kind === 'state') label = `state, ${Math.max(0, Math.round((now - stateTime(m)) / DAY_MS))} days old`
  return `- [${m.id}] (${label}) ${m.text}${m.why ? ` (why: ${m.why})` : ''}`
}

/**
 * The chat-completions body for one pass over one scope. `project` is the
 * scope's project, or null for the user's own memories.
 */
export function buildTidyRequest({ clusters, project = null, now = Date.now(), think = false }) {
  const parts = [project ? `These are the memories kept for the user's project "${project.name}".` : 'These are the memories kept about the user.']
  clusters.similar.forEach((g, i) => {
    parts.push(`Memories that may say the same thing (group ${i + 1}):\n${g.map((m) => tidyLine(m, now)).join('\n')}`)
  })
  if (clusters.state.length) parts.push(`Notes on where work stands, oldest first:\n${clusters.state.map((m) => tidyLine(m, now)).join('\n')}`)
  if (clusters.unused.length) parts.push(`Not brought up in any chat for ${UNUSED_DAYS} days or more:\n${clusters.unused.map((m) => tidyLine(m, now)).join('\n')}`)
  parts.push('Answer with JSON only: {"ops": [...]}.')
  return {
    messages: [
      { role: 'system', content: TIDY_INSTRUCTIONS },
      { role: 'user', content: parts.join('\n\n') },
    ],
    stream: false,
    temperature: 0.2,
    max_tokens: think ? REVIEW_THINK_MAX_TOKENS : REVIEW_MAX_TOKENS,
    response_format: { type: 'json_schema', json_schema: { name: 'memory_tidy', schema: TIDY_SCHEMA, strict: true } },
    enable_thinking: think,
    chat_template_kwargs: { enable_thinking: think },
  }
}

// ---------------------------------------------------------------------------
// What survives (pure)
// ---------------------------------------------------------------------------

/** A word's stem for R6: its first five letters, as the review's context rule. */
const stem = (w) => w.slice(0, 5)
// Words that carry no claim, which a merged sentence may need to join its
// sources: the review's function words and a few short ones memory-storage
// tokens() keeps. Listed, not "any short word": "cat" and "not" are claims.
const JOINING = new Set(['as', 'at', 'by', 'be', 'it', 'its', 'so', 'but', 'has', 'had', 'was', 'now', 'yet', 'via', 'who', 'he', 'she', 'his', 'her', 'both', 'all'])
const freeWord = (w) => FUNCTION_WORDS.has(w) || JOINING.has(w)

/**
 * A merge where the newest source and another differ by one word each (dog /
 * cat, 16 / 17) must keep the newest's word: the instructions say the newer
 * wins, and the bench's 4B (2026-12-03) merged "Has a dog named Biscuit"
 * with the newer "Has a cat named Biscuit" into the dog. A rewording
 * ("Owns a dog called Biscuit") differs by more than one word and is not
 * held to this.
 *
 * @returns {string | null} the newest source's word the text dropped, or null
 */
export function droppedNewerWord(text, newest, others) {
  const words = (t) => new Set(memory.tokens(t).filter((w) => !freeWord(w)).map(stem))
  const kept = words(text)
  const n = words(newest.text)
  for (const o of others) {
    const w = words(o.text)
    const onlyNewest = [...n].filter((x) => !w.has(x))
    const onlyOther = [...w].filter((x) => !n.has(x))
    if (onlyNewest.length === 1 && onlyOther.length === 1 && !kept.has(onlyNewest[0])) return onlyNewest[0]
  }
  return null
}

/**
 * A merged text as the model wrote it, less a trailing "(why: ...)": the
 * request lists each memory with its reason that way, and all three bench
 * models (2026-12-03) copied it into the merged text, where R6 then refused
 * the word "why". The reasons are kept from the sources anyway.
 */
export function mergedText(text) {
  return typeof text === 'string' ? text.replace(/\s*\(\s*why:[^)]*\)\s*$/i, '') : text
}

/** R6: the words of `text` none of the sources has (numbers included). */
export function wordsNotInSources(text, sources) {
  const own = new Set(sources.flatMap((s) => memory.tokens(s)).map(stem))
  return [...new Set(memory.tokens(text).filter((w) => !freeWord(w) && !own.has(stem(w))))]
}

/**
 * The model's answer, filtered to suggestions one scope may hold. Never
 * throws; a malformed answer yields [].
 *
 *   - every id was shown, at most once across the ops
 *   - merge: two or more ids, none marked, all of one kind; the text within
 *     bounds (a copied "(why: ...)" taken off), not secret-looking, in the
 *     sources' words only (R6), and keeping the newest source's word where
 *     two differ by one (droppedNewerWord). It
 *     becomes an update of the newest, the rest in replaces. The memory's
 *     why is its sources' own whys, never the model's: a suggestion's why is
 *     stored when it is accepted.
 *   - retire: exactly one id, with a reason
 *
 * The model's "why" becomes the suggestion's `reason`: shown on the chip in
 * the quote's place, never stored on a memory.
 *
 * @returns {object[]} suggestion-shaped ops (memory-review-store addSuggestions)
 */
export function filterTidyOps(answer, { clusters, project = null } = {}) {
  const ops = Array.isArray(answer?.ops) ? answer.ops : []
  const shown = shownMemories(clusters)
  const scope = project ? { scope: 'project', projectId: project.id } : { scope: 'user' }
  const used = new Set()
  const out = []
  for (const raw of ops) {
    if (out.length >= MAX_TIDY_OPS) break
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.ids)) continue
    const ids = [...new Set(raw.ids.map(cleanId).filter(Boolean))]
    if (ids.some((id) => !shown.has(id) || used.has(id))) continue
    const reason = typeof raw.why === 'string' ? raw.why.replace(/\s+/g, ' ').trim().slice(0, memory.MAX_WHY_CHARS) : ''
    if (looksSecret(reason)) continue

    if (raw.op === 'retire') {
      if (ids.length !== 1 || !reason) continue
      const m = shown.get(ids[0])
      used.add(m.id)
      out.push({ op: 'forget', text: m.text, kind: kindOf(m), reason, ...scope, targetId: m.id, via: 'tidy' })
      continue
    }

    if (raw.op !== 'merge' || ids.length < 2) continue
    const sources = ids.map((id) => shown.get(id))
    if (sources.some((m) => memory.isMarked(m))) continue
    const kind = kindOf(sources[0])
    if (sources.some((m) => kindOf(m) !== kind)) continue
    const norm = memory.normalizeText(mergedText(raw.text))
    if (norm.error || looksSecret(norm.text)) continue
    if (wordsNotInSources(norm.text, sources.flatMap((m) => [m.text, m.why ?? ''])).length) continue
    const newest = [...sources].sort((a, b) => at(b) - at(a))
    const target = newest[0]
    if (droppedNewerWord(norm.text, target, newest.slice(1))) continue
    // Every source's reason, newest first, as far as one why holds.
    let why = ''
    for (const w of new Set(newest.map((m) => m.why).filter(Boolean))) {
      const next = why ? `${why}; ${w}` : w
      if (next.length > memory.MAX_WHY_CHARS) break
      why = next
    }
    if (kind === 'guidance' && !why) continue
    const rest = newest.slice(1)
    for (const id of ids) used.add(id)
    out.push({
      op: 'update', text: norm.text, kind, ...(why ? { why } : {}), ...(reason ? { reason } : {}), ...scope,
      targetId: target.id, previousText: target.text,
      replaces: rest.map((m) => m.id), replacedTexts: rest.map((m) => m.text),
      via: 'tidy',
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

/**
 * One pass over one scope: the user's own memories, or `project`'s (already
 * resolved and writable for the caller). `config` is the caller's NARROWED
 * config. Records the pass (lastTidyAt) when it ran or found nothing to show;
 * not when the model was busy or failed, so the next trigger tries again.
 *
 * @returns {Promise<{ status: 'off'|'busy'|'nothing'|'done'|'failed', suggestions?: object[], error?: string }>}
 */
export async function tidyScope({ account, project = null, config, conversationId = null, now = Date.now() }) {
  if (!config?.memory?.enabled) return { status: 'off' }
  const projectId = project?.id ?? null
  const key = memory.scopeKey(account, projectId)
  const list = memory.listMemories(account, { projectId })
  const pending = store.listSuggestions(account).filter((p) => (projectId ? p.scope === 'project' && p.projectId === projectId : p.scope !== 'project'))
  const clusters = clustersFor(list, { vectors: cachedVectors(key, list), pending, now })
  if (nothingToTidy(clusters)) {
    store.markTidied(account, key, now)
    return { status: 'nothing' }
  }
  const body = buildTidyRequest({ clusters, project, now, think: config.memory.reviewThink === true })
  const started = Date.now()
  let r
  try {
    r = await runYielding(account, (call) => call(body))
  } catch (err) {
    logEvent('memory', 'tidy_failed', { reason: err.message })
    return { status: 'failed', error: err.message }
  }
  if (r.busy || r.yielded) {
    if (r.yielded) logEvent('memory', 'tidy_yielded', { durationMs: Date.now() - started })
    return { status: 'busy' }
  }
  const ops = filterTidyOps(r.value, { clusters, project })
  const suggestions = ops.length ? store.addSuggestions(account, ops, { conversationId, now }) : []
  store.markTidied(account, key, now)
  logEvent('memory', 'tidied', { project: !!projectId, shown: shownMemories(clusters).size, proposed: Array.isArray(r.value?.ops) ? r.value.ops.length : 0, suggested: suggestions.length, durationMs: Date.now() - started })
  return { status: 'done', suggestions }
}

/**
 * R7: after a review of `conversationId` finished, a pass over each of its
 * scopes that is due: the user's own, then its project's if the caller may
 * change that project's memory. Stops at the first busy answer.
 */
export async function tidyIfDue({ account, conversationId, config, now = Date.now() }) {
  if (!config?.memory?.enabled) return []
  const conversation = account ? getConversation(account.id, conversationId) : getConversationAnyAccount(conversationId)
  const project = conversation?.projectId ? getProject(account, conversation.projectId) : null
  const scopes = [null, ...(project && canWriteProject(project, account) ? [project] : [])]
  const results = []
  for (const p of scopes) {
    const count = memory.listMemories(account, { projectId: p?.id ?? null }).length
    if (!isDue(count, store.lastTidyAt(account, memory.scopeKey(account, p?.id ?? null)), now)) continue
    const r = await tidyScope({ account, project: p, config, conversationId, now })
    results.push(r)
    if (r.status === 'busy') break
  }
  return results
}
