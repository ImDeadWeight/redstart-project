'use strict'

// =============================================================================
// Redstart Nest — the project notebook (agent-memory plan Phase 5)
// =============================================================================
// The middle tier between a 500-char memory and the project's instructions:
// a decision log, a status page, a glossary, where things live. Pages are
// Markdown files, one per page, in the project's own folder:
//
//   <documents>/project_files/<project id>/notes/<name>.md      (N1)
//
// so members see them in the file explorer, edit them there, and
// search_documents finds them with no new store. The name is the file name
// without .md: lowercase a-z, 0-9 and "-", at most 48.
//
// HISTORY THE MODEL CANNOT REACH (U5, N2). Before any write or delete, the
// page's current text is copied to
//
//   <config>/notebook-history/<project id>/<name>/<time>-<writer>.md
//
// Nothing that serves the model reads <config>: no file tool, no index, no
// sandbox mount. So an old version can never be found by a model looking for
// evidence and taken for the current decision; only the app lists and
// restores them. The last MAX_VERSIONS per page are kept.
//
// PROVENANCE (N5). Every page is DATA, whoever wrote it (plan D2): the prompt
// index and notebook_read say so. A page the assistant wrote last carries the
// same marks as a memory (system-prompt memoryMark): unconfirmed, or
// web-read when the writing chat had read the web. It is kept in
//
//   <config>/notebook-meta.json   { version: 1, projects: { <id>: { <name>: { by, fromWebTurn, hash, at } } } }
//
// with the hash of what was written. A file whose text no longer hashes to
// that was changed by a person (the file explorer, the editor on disk), and
// reads as theirs.
//
// Access is the caller's job (projects-storage canRead / canWrite): this
// module takes a project that was already resolved for the caller.
// =============================================================================

import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { configDir } from './platform-paths.mjs'
import { readJsonOr, writeJsonAtomic } from './json-store.mjs'
import { ensureProjectFiles, projectFilesDir, isProjectId } from './projects-storage.mjs'

export const NOTES_DIR = 'notes'
export const MAX_PAGE_CHARS = 20_000
export const MAX_PAGES = 200
export const MAX_VERSIONS = 20
export const MAX_NAME_CHARS = 48
/** How many pages the prompt's index lists (N4); the rest are one notebook_read away. */
export const PROMPT_PAGE_LIMIT = 40
export const SUMMARY_CHARS = 160

const NAME = /^[a-z0-9][a-z0-9-]{0,47}$/
const WRITERS = ['user', 'assistant']

/** Is this a page name as stored (already normalised)? */
export function isPageName(name) {
  return typeof name === 'string' && NAME.test(name)
}

/**
 * What a person or a model typed, as a page name: ".md" dropped, lowercased,
 * anything else between words a "-". Null when nothing is left. A model
 * writes "Decision log.md" or "decisions"; both land somewhere sensible.
 */
export function normalizePageName(input) {
  if (typeof input !== 'string') return null
  const s = input.trim().replace(/\.md$/i, '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NAME_CHARS)
    .replace(/-+$/g, '')
  return s && NAME.test(s) ? s : null
}

/**
 * A page's one-line summary for the index: its first line that is not a
 * heading, a rule or blank, list and quote markers set aside, cut to
 * SUMMARY_CHARS. '' for a page with only headings. The index changes only
 * when this line does (N4), so editing the body never moves the prompt.
 */
export function summaryOf(text) {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || /^([-*_])\1{2,}$/.test(line)) continue
    const t = line.replace(/^([-*+>]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').trim()
    if (!t) continue
    return t.length > SUMMARY_CHARS ? `${t.slice(0, SUMMARY_CHARS - 1)}…` : t
  }
  return ''
}

const hashOf = (text) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 32)

// ---------------------------------------------------------------------------
// Where things are
// ---------------------------------------------------------------------------

/** The notes folder (not created), or null with no Documents root. */
export function notesDir(documentsRoot, project) {
  const base = projectFilesDir(documentsRoot, project)
  return base ? path.join(base, NOTES_DIR) : null
}

function ensureNotesDir(documentsRoot, project) {
  const base = ensureProjectFiles(documentsRoot, project)
  if (!base) throw new Error('No Documents folder is configured, so the project has nowhere to keep its notebook.')
  const dir = path.join(base, NOTES_DIR)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function pageFile(dir, name) {
  // NAME admits no separator and no dot, so the join cannot leave `dir`.
  return path.join(dir, `${name}.md`)
}

function historyDir(project, name) {
  return path.join(configDir(), 'notebook-history', project.id, name)
}

function metaFile() { return path.join(configDir(), 'notebook-meta.json') }
function readMeta() {
  const data = readJsonOr(metaFile(), { version: 1, projects: {} })
  if (!data.projects || typeof data.projects !== 'object') data.projects = {}
  return data
}
function writeMeta(data) { writeJsonAtomic(metaFile(), { ...data, version: 1 }) }

function readText(file) {
  try { return fs.readFileSync(file, 'utf8').replace(/^﻿/, '') } catch { return null }
}

/**
 * Who wrote the text that is on disk now. The stored record holds only when
 * the file still hashes to what was written; otherwise a person changed it.
 * @returns {{ by: 'user' | 'assistant', fromWebTurn: boolean }}
 */
function provenance(record, text) {
  if (record && record.by === 'assistant' && record.hash === hashOf(text)) {
    return { by: 'assistant', fromWebTurn: !!record.fromWebTurn }
  }
  return { by: 'user', fromWebTurn: false }
}

/** The memory-style flags a page carries (system-prompt memoryMark reads them). */
function flags(p) {
  return p.by === 'assistant' ? { unconfirmed: true, fromWebTurn: p.fromWebTurn } : { unconfirmed: false, fromWebTurn: false }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * Every page, sorted by name, each { name, summary, chars, updatedAt, by,
 * unconfirmed, fromWebTurn }. [] when there is no folder yet. Files that are
 * not page-named .md files (a person's "Notes.txt") are left alone, unlisted.
 */
export function listPages(documentsRoot, project) {
  const dir = notesDir(documentsRoot, project)
  if (!dir || !fs.existsSync(dir)) return []
  const records = readMeta().projects[project.id] ?? {}
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const name = entry.name.slice(0, -3)
    if (!isPageName(name)) continue
    const file = path.join(dir, entry.name)
    const text = readText(file)
    if (text === null) continue
    const p = provenance(records[name], text)
    let updatedAt = 0
    try { updatedAt = fs.statSync(file).mtimeMs } catch { /* gone between calls */ }
    out.push({ name, summary: summaryOf(text), chars: text.length, updatedAt, by: p.by, ...flags(p) })
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** One page, or null. { name, text, updatedAt, by, unconfirmed, fromWebTurn }. */
export function readPage(documentsRoot, project, name) {
  if (!isPageName(name)) return null
  const dir = notesDir(documentsRoot, project)
  if (!dir) return null
  const file = pageFile(dir, name)
  const text = readText(file)
  if (text === null) return null
  const p = provenance(readMeta().projects[project.id]?.[name], text)
  let updatedAt = 0
  try { updatedAt = fs.statSync(file).mtimeMs } catch { /* gone */ }
  return { name, text, updatedAt, by: p.by, ...flags(p) }
}

// ---------------------------------------------------------------------------
// History (N2)
// ---------------------------------------------------------------------------

const VERSION = /^(\d{13})(?:-(\d+))?-(user|assistant)(-web)?\.md$/

function parseVersion(file) {
  const m = VERSION.exec(file)
  if (!m) return null
  return { id: file.slice(0, -3), at: Number(m[1]), by: m[3], fromWebTurn: !!m[4] }
}

/** Copy the page's current text into history. Returns the version id, or null when there was no page. */
function keepVersion(project, name, text, prov, now) {
  if (text === null) return null
  const dir = historyDir(project, name)
  fs.mkdirSync(dir, { recursive: true })
  const tag = `${prov.by}${prov.by === 'assistant' && prov.fromWebTurn ? '-web' : ''}`
  const stamp = String(Math.trunc(now)).padStart(13, '0')
  let id = `${stamp}-${tag}`
  for (let i = 2; fs.existsSync(path.join(dir, `${id}.md`)); i++) id = `${stamp}-${i}-${tag}`
  fs.writeFileSync(path.join(dir, `${id}.md`), text)
  prune(dir)
  return id
}

function prune(dir) {
  const versions = fs.readdirSync(dir).filter((f) => parseVersion(f)).sort()
  for (const f of versions.slice(0, Math.max(0, versions.length - MAX_VERSIONS))) {
    try { fs.unlinkSync(path.join(dir, f)) } catch { /* already gone */ }
  }
}

/** A page's earlier versions, newest first: { id, at, by, fromWebTurn, chars }. */
export function listVersions(project, name) {
  if (!isPageName(name) || !isProjectId(project?.id)) return []
  const dir = historyDir(project, name)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .map((f) => {
      const v = parseVersion(f)
      if (!v) return null
      const text = readText(path.join(dir, f))
      return text === null ? null : { ...v, chars: text.length }
    })
    .filter(Boolean)
    .sort((a, b) => (a.id < b.id ? 1 : -1))
}

/** One earlier version's text, or null. */
export function readVersion(project, name, id) {
  if (!isPageName(name) || typeof id !== 'string' || !parseVersion(`${id}.md`)) return null
  return readText(path.join(historyDir(project, name), `${id}.md`))
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

function cleanText(text) {
  return String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n')
}

function setRecord(project, name, record) {
  const data = readMeta()
  const forProject = data.projects[project.id] ?? {}
  if (record) forProject[name] = record
  else delete forProject[name]
  if (Object.keys(forProject).length) data.projects[project.id] = forProject
  else delete data.projects[project.id]
  writeMeta(data)
}

/**
 * Create or replace a page. The previous text, if any, goes to history first.
 *
 * @param {{ by?: 'user' | 'assistant', fromWebTurn?: boolean, now?: number }} [opts]
 * @returns {{ ok: true, name: string, created: boolean, previous: string | null, chars: number }
 *         | { ok: false, error: string }}
 *   previous: the history version that undoes this write (null: undo deletes the page)
 */
export function writePage(documentsRoot, project, name, text, { by = 'user', fromWebTurn = false, now = Date.now() } = {}) {
  if (!isPageName(name)) return { ok: false, error: `"${String(name).slice(0, 60)}" is not a page name: lowercase letters, digits and "-", at most ${MAX_NAME_CHARS}.` }
  if (typeof text !== 'string') return { ok: false, error: 'The page text must be a string.' }
  if (!WRITERS.includes(by)) return { ok: false, error: 'unknown writer' }
  const body = cleanText(text)
  if (!body.trim()) return { ok: false, error: 'A page cannot be empty. To remove one, delete it.' }
  if (body.length > MAX_PAGE_CHARS) return { ok: false, error: `A page is at most ${MAX_PAGE_CHARS} characters; this is ${body.length}. Split it into two pages.` }
  const dir = ensureNotesDir(documentsRoot, project)
  const file = pageFile(dir, name)
  const before = readText(file)
  if (before === null && countPages(dir) >= MAX_PAGES) return { ok: false, error: `The notebook holds at most ${MAX_PAGES} pages; delete one first.` }
  // The same text again changes nothing, its writer included: the assistant
  // rewriting a person's page word for word does not make the page its own.
  if (before === body) return { ok: true, name, created: false, previous: null, chars: body.length, unchanged: true }
  const meta = readMeta().projects[project.id]?.[name]
  const previous = before === null ? null : keepVersion(project, name, before, provenance(meta, before), now)
  fs.writeFileSync(file, body)
  setRecord(project, name, by === 'assistant'
    ? { by, fromWebTurn: !!fromWebTurn, hash: hashOf(body), at: now }
    : null)
  return { ok: true, name, created: before === null, previous, chars: body.length }
}

function countPages(dir) {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.md') && isPageName(f.slice(0, -3))).length } catch { return 0 }
}

/**
 * Delete a page; its text goes to history, so it can be restored.
 * @returns {{ ok: true, previous: string } | { ok: false, error: string, code?: string }}
 */
export function deletePage(documentsRoot, project, name, { now = Date.now() } = {}) {
  if (!isPageName(name)) return { ok: false, error: 'not found', code: 'not_found' }
  const dir = notesDir(documentsRoot, project)
  const file = dir ? pageFile(dir, name) : null
  const before = file ? readText(file) : null
  if (before === null) return { ok: false, error: 'not found', code: 'not_found' }
  const previous = keepVersion(project, name, before, provenance(readMeta().projects[project.id]?.[name], before), now)
  fs.unlinkSync(file)
  setRecord(project, name, null)
  return { ok: true, previous }
}

/**
 * Put an earlier version back (the app's restore, and a tool write's Undo).
 * The current text goes to history first, so a restore is itself undoable.
 * The version keeps the writer it had: restoring what the assistant wrote
 * does not make it the user's.
 */
export function restoreVersion(documentsRoot, project, name, id, { now = Date.now() } = {}) {
  const text = readVersion(project, name, id)
  if (text === null) return { ok: false, error: 'No such version', code: 'not_found' }
  const v = parseVersion(`${id}.md`)
  return writePage(documentsRoot, project, name, text, { by: v.by, fromWebTurn: v.fromWebTurn, now })
}

/** A project was deleted: its history and provenance go. The pages stay on disk with its files (projects D14). */
export function dropNotebookRecords(projectId) {
  if (!isProjectId(projectId)) return
  try { fs.rmSync(path.join(configDir(), 'notebook-history', projectId), { recursive: true, force: true }) } catch { /* best effort */ }
  const data = readMeta()
  if (data.projects[projectId]) {
    delete data.projects[projectId]
    writeMeta(data)
  }
}

// ---------------------------------------------------------------------------
// The prompt's index (N4)
// ---------------------------------------------------------------------------

/**
 * The index the system prompt carries: name, summary and the marks, sorted
 * by name (listPages), at most PROMPT_PAGE_LIMIT. Never throws: a notebook
 * that cannot be read is an empty one.
 *
 * @returns {{ notebook: { name: string, summary: string, unconfirmed: boolean, fromWebTurn: boolean }[], notebookOmitted: number }}
 */
export function notebookForPrompt(documentsRoot, project) {
  if (!documentsRoot || !project) return { notebook: [], notebookOmitted: 0 }
  let pages
  try { pages = listPages(documentsRoot, project) } catch { return { notebook: [], notebookOmitted: 0 } }
  const shown = pages.slice(0, PROMPT_PAGE_LIMIT)
  return {
    notebook: shown.map((p) => ({ name: p.name, summary: p.summary, unconfirmed: p.unconfirmed, fromWebTurn: p.fromWebTurn })),
    notebookOmitted: pages.length - shown.length,
  }
}
