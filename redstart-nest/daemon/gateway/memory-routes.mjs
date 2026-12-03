'use strict'

// =============================================================================
// Redstart Nest — Gateway /memories routes (chat-tooling Phase 3)
// =============================================================================
// The user's own view of what the assistant remembers about them: list, edit,
// delete. Backs chat-ui's Settings → Memory tab and the Undo on a save chip.
// Plus create, for the composer's /remember command (projects-plan D5): a
// memory the USER typed, so fromWebTurn is always false.
//
// Scoped to the authenticated account (or the shared auth-off scope), never to
// an id the client names: the account comes from the gateway's authenticate()
// call, the same way /files/* and /conversations get theirs.
//
// Reading, editing and deleting are available whether or not the capability
// is on for the caller's profile. A user must always be able to see and delete
// what was saved about them, and that matters most exactly when an admin has
// just switched memory off. CREATING is not: a role that withholds memory
// withholds the prompt block, so a save would be invisible to the model and
// would read as a broken feature. It is refused, against the caller's
// NARROWED config, which the gateway passes in.
// =============================================================================

import { listMemories, saveMemory, updateMemory, deleteMemory, confirmMemory } from '../memory-storage.mjs'
import { getProject, canWrite as canWriteProject } from '../projects-storage.mjs'
import * as reviewStore from '../memory-review-store.mjs'
import { reviewConversation, applyOp } from '../memory-review.mjs'
import { tidyScope } from '../memory-consolidate.mjs'
import { sendJson, readJsonBody } from './http-json.mjs'
import { logEvent } from '../logger.mjs'

const SUGGESTION = /^\/memories\/suggestions\/([A-Za-z0-9-]{1,64})(\/accept)?$/

export function isMemoryRoute(urlPath) {
  return urlPath === '/memories' || /^\/memories\/[A-Za-z0-9-]{1,64}(\/keep)?$/.test(urlPath) || SUGGESTION.test(urlPath)
}

const NOT_FOUND = { error: { message: 'Not found', type: 'not_found' } }
const MEMORY_OFF = { error: { message: 'Memory is turned off for your account', type: 'permission_error' } }

/**
 * Automatic memory (projects-plan Phase 3). Matched before the item routes,
 * because "settings", "suggestions" and "review" also fit a memory id.
 *
 *   GET  /memories/settings                 { mode, available }
 *   PUT  /memories/settings                 { mode: off | suggest | auto }
 *   GET  /memories/suggestions[?conversationId=]
 *   POST /memories/suggestions/:id/accept   saves it (403 with memory off)
 *   DELETE /memories/suggestions/:id        dismisses it, for good
 *   POST /memories/review { conversationId } runs the review if the model is idle
 *   POST /memories/tidy [?projectId=]       the consolidation pass over one scope,
 *                                           now (Settings → Memory, Tidy up)
 *
 * Settings and the suggestion list stay readable with memory off, like the
 * memories themselves; anything that writes a memory does not.
 *
 * @returns {Promise<boolean>} whether the request was one of these
 */
async function handleAutomatic(req, res, urlPath, account, config) {
  const enabled = !!config?.memory?.enabled

  if (urlPath === '/memories/settings') {
    if (req.method === 'GET') {
      sendJson(res, 200, { ...reviewStore.getSettings(account), available: enabled, modes: reviewStore.MODES })
      return true
    }
    if (req.method === 'PUT') {
      const r = reviewStore.setSettings(account, await readJsonBody(req))
      if (!r.ok) { sendJson(res, 400, { error: { message: r.error, type: 'invalid_request_error' } }); return true }
      logEvent('memory', 'mode_changed', { mode: r.settings.mode })
      sendJson(res, 200, { ...r.settings, available: enabled, modes: reviewStore.MODES })
      return true
    }
    return false
  }

  if (urlPath === '/memories/suggestions' && req.method === 'GET') {
    let conversationId = null
    try { conversationId = new URL(req.url ?? '/', 'http://x').searchParams.get('conversationId') } catch { /* none */ }
    sendJson(res, 200, { suggestions: reviewStore.listSuggestions(account, { conversationId }) })
    return true
  }

  const s = SUGGESTION.exec(urlPath)
  if (s) {
    const [, id, accept] = s
    if (accept && req.method === 'POST') {
      if (!enabled) { sendJson(res, 403, MEMORY_OFF); return true }
      const suggestion = reviewStore.getSuggestion(account, id)
      if (!suggestion) { sendJson(res, 404, NOT_FOUND); return true }
      // The user pressed Save on text they read: an update is their edit.
      const saved = applyOp(account, suggestion, { conversationId: suggestion.conversationId, via: 'review', byUser: true })
      reviewStore.takeSuggestion(account, id)
      if (!saved) {
        // Its project or its target memory is gone, or it is now a duplicate.
        sendJson(res, 409, { error: { message: 'That suggestion no longer applies', type: 'conflict' } })
        return true
      }
      logEvent('memory', 'suggestion_accepted', { op: saved.op, project: !!saved.projectId })
      sendJson(res, 200, saved)
      return true
    }
    if (!accept && req.method === 'DELETE') {
      const removed = reviewStore.dismissSuggestion(account, id)
      if (removed) logEvent('memory', 'suggestion_dismissed', {})
      sendJson(res, removed ? 204 : 404, removed ? undefined : NOT_FOUND)
      return true
    }
    return false
  }

  if (urlPath === '/memories/tidy' && req.method === 'POST') {
    // Everything it proposes is a suggestion, but asking the model to read
    // the memories is still a use of memory: refused when it is off.
    if (!enabled) { sendJson(res, 403, MEMORY_OFF); return true }
    const scope = scopeOf(req, account)
    if (scope.missing) { sendJson(res, 404, NOT_FOUND); return true }
    if (!scope.writable) { sendJson(res, 403, READ_ONLY); return true }
    const project = scope.projectId ? getProject(account, scope.projectId) : null
    sendJson(res, 200, await tidyScope({ account, project, config }))
    return true
  }

  if (urlPath === '/memories/review' && req.method === 'POST') {
    const body = await readJsonBody(req)
    const result = await reviewConversation({ account, conversationId: body?.conversationId, config })
    sendJson(res, 200, result)
    return true
  }

  return false
}

/**
 * `?projectId=` selects a project's memories instead of the user's own
 * (projects-plan D13). Resolved through getProject, so only a project the
 * caller may read is reachable; anything else is 404, the same answer as an
 * unknown memory, so project ids cannot be probed.
 *
 * A shared project's memory is changed only by those who may change the
 * project (projects-storage canWrite); a viewer reads it.
 *
 * @returns {{ projectId: string | null, writable: boolean } | { missing: true }}
 */
function scopeOf(req, account) {
  let claimed = null
  try { claimed = new URL(req.url ?? '/', 'http://x').searchParams.get('projectId') } catch { /* no query */ }
  if (!claimed) return { projectId: null, writable: true }
  const project = getProject(account, claimed)
  return project ? { projectId: claimed, writable: canWriteProject(project, account) } : { missing: true }
}

const READ_ONLY = { error: { message: 'You can view this project but not change its memory', type: 'permission_error' } }

export async function handleMemoryRoute(req, res, urlPath, account, { config } = {}) {
  try {
    if (await handleAutomatic(req, res, urlPath, account, config)) return true
    if (/^\/memories\/(settings|suggestions|review|tidy)$/.test(urlPath) || SUGGESTION.test(urlPath)) return false

    const isCollection = urlPath === '/memories'
    const m = isCollection ? null : /^\/memories\/([A-Za-z0-9-]{1,64})(\/keep)?$/.exec(urlPath)
    if (!isCollection && !m) return false

    const scope = scopeOf(req, account)
    if (scope.missing) { sendJson(res, 404, NOT_FOUND); return true }
    const { projectId, writable } = scope
    if (req.method !== 'GET' && !writable) { sendJson(res, 403, READ_ONLY); return true }

    if (isCollection && req.method === 'GET') {
      sendJson(res, 200, { memories: listMemories(account, { projectId }) })
      return true
    }
    if (isCollection && req.method === 'POST') {
      if (!config?.memory?.enabled) {
        sendJson(res, 403, { error: { message: 'Memory is turned off for your account', type: 'permission_error' } })
        return true
      }
      const body = await readJsonBody(req)
      const conversationId = typeof body?.conversationId === 'string' && body.conversationId.length <= 128
        ? body.conversationId : null
      // kind and why (Phase 8, D35): the user may save any kind, guidance
      // included (D37: only the assistant is barred from guidance). asOf is
      // never read from the body; the server dates a state memory.
      // Undo puts a memory back with the marks it had (chat-ui undoReviewed):
      // a body may ADD the web mark or the unconfirmed mark, never remove
      // one, so this cannot raise trust in anything.
      const r = saveMemory(account, body?.text, {
        conversationId, projectId, kind: body?.kind, why: body?.why,
        fromWebTurn: body?.fromWebTurn === true,
        by: body?.unconfirmed === true ? 'assistant' : 'user',
      })
      if (!r.ok) {
        sendJson(res, 400, { error: { message: r.error, type: 'invalid_request_error' } })
        return true
      }
      if (!r.duplicate) logEvent('memory', 'saved_by_user', { project: !!projectId })
      // 200 for a duplicate: nothing was created, and the client shows the
      // same "remembered" toast either way.
      sendJson(res, r.duplicate ? 200 : 201, { ...r.memory, duplicate: r.duplicate === true })
      return true
    }
    if (m && m[2]) {
      // POST /memories/:id/keep — the user vouches for a memory the assistant
      // saved, or one saved while reading the web (memory-storage
      // "Provenance"). Allowed with memory off, like edit and delete: it only
      // ever makes the store say less about the model's own writing.
      if (req.method !== 'POST') return false
      const r = confirmMemory(account, m[1], { projectId })
      if (!r.ok) { sendJson(res, 404, NOT_FOUND); return true }
      logEvent('memory', 'kept_by_user', { project: !!projectId })
      sendJson(res, 200, r.memory)
      return true
    }
    if (m) {
      const id = m[1]
      if (req.method === 'DELETE') {
        const removed = deleteMemory(account, id, { projectId })
        if (removed) logEvent('memory', 'deleted_by_user', { project: !!projectId })
        sendJson(res, removed ? 204 : 404, removed ? undefined : NOT_FOUND)
        return true
      }
      if (req.method === 'PUT') {
        const body = await readJsonBody(req)
        // `restore: true` is Undo putting back the text a review replaced: not
        // the user vouching for it, so the marks stay (only ever keeps them).
        const r = updateMemory(account, id, body?.text, { projectId, kind: body?.kind, why: body?.why, byUser: body?.restore !== true })
        if (!r.ok) {
          sendJson(res, r.error === 'not found' ? 404 : 400, { error: { message: r.error, type: r.error === 'not found' ? 'not_found' : 'invalid_request_error' } })
          return true
        }
        sendJson(res, 200, r.memory)
        return true
      }
    }
    return false
  } catch (err) {
    sendJson(res, 500, { error: { message: err.message, type: 'internal_error' } })
    return true
  }
}
