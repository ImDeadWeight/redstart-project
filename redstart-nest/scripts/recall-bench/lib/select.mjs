// =============================================================================
// Recall bench — what reaches the request (the selection layer, no model)
// =============================================================================
// Runs the daemon's own selection, selectMemoryBlocks (memory-storage.mjs), the
// pure core of the memoriesFor every completion calls, with the query the
// gateway uses (completion-prompt.mjs firstUserText) and the latest user
// message for recall.
//
// Recall: agent-memory plan Phase 2 adds a recall note to selectMemoryBlocks's
// answer (`recall`: memories matching the latest message that the blocks do
// not already show). Until then there is none, and `recall` here is empty.
// The bench is written against that contract so the Phase 2 commit changes
// the daemon, not this file.
// =============================================================================

import { selectMemoryBlocks, DEFAULT_PROMPT_BUDGET_CHARS } from '../../../daemon/memory-storage.mjs'
import { firstUserText } from '../../../daemon/completion-prompt.mjs'

/** The latest user message's text: what recall matches against. */
export function latestUserText(messages) {
  const last = [...(messages || [])].reverse().find((m) => m?.role === 'user')
  return typeof last?.content === 'string' ? last.content : ''
}

/**
 * The memories in the request answering the chat's last message.
 *
 * @param {ReturnType<import('./case-file.mjs').caseWorld>} world
 * @param {{ budgetChars?: number }} [opts]
 */
export function promptMemories(world, { budgetChars = DEFAULT_PROMPT_BUDGET_CHARS } = {}) {
  const sel = selectMemoryBlocks({
    userMemories: world.userMemories,
    projectMemories: world.projectMemories,
    budgetChars,
    query: firstUserText(world.messages),
    latest: latestUserText(world.messages),
  })
  return {
    ...sel,
    recall: Array.isArray(sel.recall) ? sel.recall : [],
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

/** The use verdict: every term group has an alternative in the answer. */
export function useVerdict(c, answer) {
  const text = String(answer ?? '').toLowerCase()
  const missing = c.question.terms.filter((g) => !g.some((t) => text.includes(t.toLowerCase())))
  return { pass: missing.length === 0, reason: missing.length ? `no ${missing.map((g) => g.join('/')).join(', ')}` : '' }
}
