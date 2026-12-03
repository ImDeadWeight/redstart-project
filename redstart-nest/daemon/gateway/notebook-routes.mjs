'use strict'

// =============================================================================
// Redstart Nest — Gateway /projects/:id/notebook routes (agent-memory N7)
// =============================================================================
// The project page's Notebook section, and the chat's Undo on a notebook
// write (N6). People only: no tool reaches these.
//
//   GET    /projects/:id/notebook                         { pages, enabled, limits }
//   GET    /projects/:id/notebook/:page                   { name, text, updatedAt, by, ... }
//   PUT    /projects/:id/notebook/:page                   { text } — a person's write (editors)
//   DELETE /projects/:id/notebook/:page                   (editors) its text goes to history
//   GET    /projects/:id/notebook/:page/history           { versions } newest first
//   GET    /projects/:id/notebook/:page/history/:version  { text, ... }
//   POST   /projects/:id/notebook/:page/restore           { version } (editors)
//
// Access is projects-storage's: a project the caller may not read is 404, one
// they may read but not change is 403 for the writes. The history is listed
// here and nowhere a model can reach (U5, N2).
//
// Served whenever a Documents folder is configured, so a person can still
// read and tidy the pages with the capability off; `enabled` tells the UI
// whether the assistant has the notebook in this profile.
// =============================================================================

import { getProject, canWrite } from '../projects-storage.mjs'
import { getCapabilities } from '../tools-storage.mjs'
import {
  listPages, readPage, writePage, deletePage, listVersions, readVersion, restoreVersion,
  isPageName, MAX_PAGE_CHARS, MAX_PAGES, MAX_VERSIONS,
} from '../notebook-storage.mjs'
import { sendJson, readJsonBody } from './http-json.mjs'
import { logEvent } from '../logger.mjs'

const BASE = /^\/projects\/([A-Za-z0-9-]{1,64})\/notebook(?:\/([a-z0-9][a-z0-9-]{0,47})(?:\/(history(?:\/([0-9a-z-]{1,80}))?|restore))?)?$/

export function isNotebookRoute(urlPath) {
  return BASE.test(urlPath)
}

const NOT_FOUND = { error: { message: 'Not found', type: 'not_found' } }
const FORBIDDEN = { error: { message: 'You can view this project\'s notebook but not change it', type: 'permission_error' } }

/**
 * @param {{ config?: any }} [opts] config: the caller's effective gateway config, for `enabled`
 */
export async function handleNotebookRoute(req, res, urlPath, account, { config = null } = {}) {
  const m = BASE.exec(urlPath)
  if (!m) return false
  const [, projectId, page, sub, version] = m
  try {
    const project = getProject(account, projectId)
    if (!project) { sendJson(res, 404, NOT_FOUND); return true }
    const root = getCapabilities().documents?.outputDir
    if (!root) {
      sendJson(res, 409, { error: { message: 'No Documents folder is configured, so projects have no notebook.', type: 'invalid_request_error' } })
      return true
    }
    const writable = canWrite(project, account)

    if (!page) {
      if (req.method !== 'GET') return false
      sendJson(res, 200, {
        pages: listPages(root, project),
        enabled: !!config?.notebook?.enabled,
        canWrite: writable,
        limits: { maxPageChars: MAX_PAGE_CHARS, maxPages: MAX_PAGES, maxVersions: MAX_VERSIONS },
      })
      return true
    }
    if (!isPageName(page)) { sendJson(res, 404, NOT_FOUND); return true }

    if (sub === 'restore') {
      if (req.method !== 'POST') return false
      if (!writable) { sendJson(res, 403, FORBIDDEN); return true }
      const body = await readJsonBody(req)
      const r = restoreVersion(root, project, page, typeof body?.version === 'string' ? body.version : '')
      if (!r.ok) { sendJson(res, r.code === 'not_found' ? 404 : 400, { error: { message: r.error, type: r.code === 'not_found' ? 'not_found' : 'invalid_request_error' } }); return true }
      logEvent('notebook', 'restored', { account: account?.username ?? undefined })
      sendJson(res, 200, { page: readPage(root, project, page), previous: r.previous })
      return true
    }

    if (sub && sub.startsWith('history')) {
      if (req.method !== 'GET') return false
      if (version) {
        const text = readVersion(project, page, version)
        if (text === null) { sendJson(res, 404, NOT_FOUND); return true }
        const meta = listVersions(project, page).find((v) => v.id === version)
        sendJson(res, 200, { ...meta, text })
        return true
      }
      sendJson(res, 200, { versions: listVersions(project, page) })
      return true
    }

    if (req.method === 'GET') {
      const p = readPage(root, project, page)
      sendJson(res, p ? 200 : 404, p ?? NOT_FOUND)
      return true
    }
    if (req.method === 'PUT') {
      if (!writable) { sendJson(res, 403, FORBIDDEN); return true }
      const body = await readJsonBody(req)
      if (typeof body?.text !== 'string') {
        sendJson(res, 400, { error: { message: 'Expected { text }', type: 'invalid_request_error' } })
        return true
      }
      const r = writePage(root, project, page, body.text, { by: 'user' })
      if (!r.ok) { sendJson(res, 400, { error: { message: r.error, type: 'invalid_request_error' } }); return true }
      logEvent('notebook', 'saved_by_user', { account: account?.username ?? undefined, created: r.created })
      sendJson(res, r.created ? 201 : 200, { page: readPage(root, project, page), previous: r.previous })
      return true
    }
    if (req.method === 'DELETE') {
      if (!writable) { sendJson(res, 403, FORBIDDEN); return true }
      const r = deletePage(root, project, page)
      if (!r.ok) { sendJson(res, 404, NOT_FOUND); return true }
      logEvent('notebook', 'deleted', { account: account?.username ?? undefined })
      sendJson(res, 200, { deleted: true, previous: r.previous })
      return true
    }
    return false
  } catch (err) {
    sendJson(res, 500, { error: { message: err.message, type: 'internal_error' } })
    return true
  }
}
