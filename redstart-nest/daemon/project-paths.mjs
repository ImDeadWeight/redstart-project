'use strict'

// =============================================================================
// Redstart Nest — project/<name>/ paths in the model's file tools
// =============================================================================
// A project's files live in <documents root>/project_files/<id>/, shared by
// its members (projects-storage.mjs). The model reaches them through the same
// file tools as its own files, as "project/<name>/…" (unified-files plan D3,
// Phase 3): read_file, list_files, view_image and search_files for every
// member, write_file, edit_file, create_directory and delete_file for editors.
//
// This module is the one place that maps such a path to a folder on disk.
// Every tool and route that accepts one calls resolveProjectPath, so the
// access rule cannot drift between them:
//
//   - The projects reachable are the caller's own and those shared with them
//     (listProjects), plus the project this call's chat is in (projectForCall,
//     which covers an admin working in a project they manage but are not a
//     member of). A project outside that set is "not found", never "forbidden".
//   - A viewer's project is read-only: a write is refused here, before any
//     tool touches the disk.
//   - The rest of the path is contained in the project's folder by
//     resolveWithinRoot, as an account's own paths are in theirs.
//
// <name> is the folder slug projects-storage fixed at creation, so renaming a
// project does not move its path. Two reachable projects can share a slug
// (slugs are unique per owner, not per server); the older keeps the plain
// slug and the newer get "-" plus the start of their id.
// =============================================================================

import * as fs from 'node:fs'
import { resolveWithinRoot } from './path-scope.mjs'
import { listProjects, projectForCall, canWrite, ensureProjectFiles, slugify } from './projects-storage.mjs'

export const PROJECT_PATH_PREFIX = 'project'

/** The error for a path that leaves the project's folder; routes map it to 403. */
export const OUTSIDE_PROJECT = 'Path is outside the project\'s files'

const ID_SUFFIX_CHARS = 8

/**
 * "project/<name>/<rest>" split into its parts, or null when the path is not
 * under project/. "project" and "project/" give name ''. Separators may be
 * either kind; a leading "./" is ignored.
 *
 * @param {unknown} p
 * @returns {{ name: string, rest: string } | null}
 */
export function splitProjectPath(p) {
  if (typeof p !== 'string') return null
  const parts = p.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').split('/')
  if (parts[0] !== PROJECT_PATH_PREFIX) return null
  return { name: parts[1] ?? '', rest: parts.slice(2).filter((s) => s !== '' && s !== '.').join('/') }
}

/**
 * The projects this caller reaches through project/, each with the folder
 * name it goes by and whether the caller may change its files. The chat's
 * own project first, then by name.
 *
 * @param {object | null} account
 * @param {object} [ctx] the tool call's context (conversationId, projectId)
 * @returns {{ name: string, project: object, writable: boolean, current: boolean }[]}
 */
export function projectFolders(account, ctx = null) {
  const list = listProjects(account)
  let current = null
  try { current = projectForCall(account, ctx) } catch { current = null }
  if (current && !list.some((p) => p.id === current.id)) list.push(current)

  // Oldest first, so the plain slug stays with the project that had it first.
  const bySlug = new Map()
  for (const p of [...list].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id)))) {
    const slug = typeof p.slug === 'string' && p.slug ? p.slug : slugify(p.name)
    const name = bySlug.has(slug) ? `${slug}-${String(p.id).slice(0, ID_SUFFIX_CHARS)}` : slug
    if (!bySlug.has(slug)) bySlug.set(slug, p.id)
    p._folderName = name
  }
  return list
    .map((p) => ({ name: p._folderName, project: stripName(p), writable: canWrite(p, account), current: !!current && p.id === current.id }))
    .sort((a, b) => (+b.current - +a.current) || a.name.localeCompare(b.name))
}

function stripName(p) {
  const { _folderName, ...rest } = p
  return rest
}

/** "project/<name>" for one project as this caller sees it, or null. */
export function projectPathFor(account, projectId, ctx = null) {
  const hit = projectFolders(account, ctx).find((f) => f.project.id === projectId)
  return hit ? `${PROJECT_PATH_PREFIX}/${hit.name}` : null
}

/**
 * Where a project/ path points, for this caller.
 *
 * Returns null when the path is not under project/ (the caller's own files
 * then apply). Otherwise one of:
 *   { ok: true, root, abs, rest, prefix, folder }  root = the project's folder,
 *     abs = the path inside it (contained), rest = the part after the project
 *     name ('' for the folder itself), prefix = "project/<name>"
 *   { ok: true, listing: true }  the path is "project" itself
 *   { ok: false, error }  unknown project, read-only, or outside the folder
 *
 * @param {string} documentsRoot  the configured Documents folder (not an account's)
 * @param {object | null} account
 * @param {string} p
 * @param {{ write?: boolean, ctx?: object | null }} [opts]
 */
export function resolveProjectPath(documentsRoot, account, p, { write = false, ctx = null } = {}) {
  const split = splitProjectPath(p)
  if (!split) return null
  if (!split.name) {
    if (write) return { ok: false, error: `"${PROJECT_PATH_PREFIX}/" only holds the projects' folders. Write inside one: ${PROJECT_PATH_PREFIX}/<name>/<file>.` }
    return { ok: true, listing: true }
  }
  const folder = projectFolders(account, ctx).find((f) => f.name === split.name)
  if (!folder) {
    return { ok: false, error: `There is no project folder "${PROJECT_PATH_PREFIX}/${split.name}" among this user's projects. list_files {"path": "${PROJECT_PATH_PREFIX}"} shows them.` }
  }
  if (write && !folder.writable) {
    return { ok: false, error: `The user can view the files of the project "${folder.project.name}" but not change them, so nothing can be written there.` }
  }
  if (!documentsRoot) return { ok: false, error: 'Documents is not configured, so project files cannot be reached.' }
  let root
  let abs
  try {
    const dir = ensureProjectFiles(documentsRoot, folder.project)
    if (!dir) return { ok: false, error: 'The project\'s files cannot be opened.' }
    // The real path, so results can strip it from text the way an account's
    // own (also real) root is stripped.
    root = fs.realpathSync.native(dir)
  } catch {
    // No err.message: an fs error names the absolute folder.
    return { ok: false, error: 'The project\'s files cannot be opened.' }
  }
  try {
    abs = resolveWithinRoot(root, split.rest || '.')
  } catch {
    return { ok: false, error: OUTSIDE_PROJECT }
  }
  return { ok: true, root, abs, rest: split.rest, prefix: `${PROJECT_PATH_PREFIX}/${folder.name}`, folder }
}
