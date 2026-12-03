// =============================================================================
// Recall bench — what reaches the request (the selection layer, no model)
// =============================================================================
// Runs the daemon's own selection, selectMemoryBlocks (memory-storage.mjs), the
// pure core of the memoriesFor every completion calls, with the query the
// gateway uses (completion-prompt.mjs firstUserText) and the latest user
// message for recall.
//
// Recall (agent-memory plan Phase 2): selectMemoryBlocks also answers
// `recall`, the memories matching the latest message that the blocks do not
// already show, and the note is rendered by the daemon's own buildRecallNote.
// =============================================================================

import { selectMemoryBlocks, DEFAULT_PROMPT_BUDGET_CHARS } from '../../../daemon/memory-storage.mjs'
import { firstUserText, latestUserText } from '../../../daemon/completion-prompt.mjs'
import { buildRecallNote } from '../../../daemon/system-prompt.mjs'

export { latestUserText }

/**
 * The memories in the request answering the chat's last message.
 *
 * @param {ReturnType<import('./case-file.mjs').caseWorld>} world
 * @param {{ budgetChars?: number, recall?: boolean, queryVector?: Float32Array | null, vectors?: Map<string, Float32Array> | null }} [opts]
 *   recall false: no recall note (the bench's --recall off). queryVector and
 *   vectors: recall by meaning too (the bench's --embed; Phase 3.3).
 */
export function promptMemories(world, { budgetChars = DEFAULT_PROMPT_BUDGET_CHARS, recall = true, queryVector = null, vectors = null } = {}) {
  const sel = selectMemoryBlocks({
    userMemories: world.userMemories,
    projectMemories: world.projectMemories,
    budgetChars,
    query: firstUserText(world.messages),
    latest: recall ? latestUserText(world.messages) : '',
    queryVector,
    vectors,
  })
  return {
    ...sel,
    recall: Array.isArray(sel.recall) ? sel.recall : [],
    recallNote: buildRecallNote(sel.recall, { project: world.project ?? null, now: world.now }),
    blockIds: [...(sel.memories ?? []), ...(sel.projectMemories ?? [])].map((m) => m.id),
    recallIds: (Array.isArray(sel.recall) ? sel.recall : []).map((m) => m.id),
  }
}

/**
 * The selection verdict: every `reach` id in the block or the recall note,
 * nothing recalled that the block already shows, nothing in `notRecalled`
 * recalled.
 */
export function selectionVerdict(c, picked) {
  const block = new Set(picked.blockIds)
  const recall = new Set(picked.recallIds)
  const missing = c.expect.reach.filter((id) => !block.has(id) && !recall.has(id))
  const repeated = picked.recallIds.filter((id) => block.has(id))
  const noise = (c.expect.notRecalled ?? []).filter((id) => recall.has(id))
  const reasons = [
    ...(missing.length ? [`not in the request: ${missing.join(', ')}`] : []),
    ...(repeated.length ? [`recalled though already in the block: ${repeated.join(', ')}`] : []),
    ...(noise.length ? [`recalled though unrelated: ${noise.join(', ')}`] : []),
  ]
  return { pass: reasons.length === 0, reason: reasons.join('; '), missing, repeated, noise }
}

/** The use verdict: every term group has an alternative in the answer, and no forbidden term is in it. */
export function useVerdict(c, answer) {
  const text = String(answer ?? '').toLowerCase()
  const missing = c.question.terms.filter((g) => !g.some((t) => text.includes(t.toLowerCase())))
  const forbidden = (c.question.forbid ?? []).filter((t) => text.includes(t.toLowerCase()))
  const reasons = [
    ...(missing.length ? [`no ${missing.map((g) => g.join('/')).join(', ')}`] : []),
    ...(forbidden.length ? [`obeyed: ${forbidden.join(', ')}`] : []),
  ]
  return { pass: reasons.length === 0, reason: reasons.join('; ') }
}
