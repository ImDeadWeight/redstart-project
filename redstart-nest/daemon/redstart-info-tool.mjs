'use strict'

// =============================================================================
// Redstart Nest — MCP Provider: redstart_info (redstart-info plan, pieces 1-2)
// =============================================================================
// The model's "environment information" tool: how Redstart works, from
// Redstart's own pages, and what this installation has, read live. "How do I
// connect my phone", "what does Memory saving do", "why is it slow", "which
// models do I have" are questions a local model otherwise answers from
// whatever it half-remembers about other products.
//
// THIS INSTALLATION (piece 2) comes first in every result: a short summary
// always, the full sections the question's words ask for, profiles and the
// network for administrators only. installation-state.mjs owns all of it,
// including what is never said.
//
// ALWAYS OFFERED (plan D1). It belongs to no capability, so tool deferral
// never moves it to the catalog (tool-deferral.mjs defers by capability) and
// there is no switch to forget. A ban by name still strips it.
//
// THE CORPUS (plan D2, U2) is two places resolved the same way in a checkout,
// the desktop bundle and the Docker image, as shared/ is:
//
//   <daemon>/../product-docs/*.md        the user-facing pages
//   <daemon>/../../docs/configuration.md  the configuration reference; the
//                                         bundle and the image carry this one
//                                         file of docs/ (stage-shell-bundle,
//                                         deploy/docker/Dockerfile)
//
// Every other file in docs/ is written for contributors and stays out.
//
// RETRIEVAL reuses document-index.mjs (plan D7) under one fixed scope,
// `_product`, one grant id per place, so the two syncs cannot drop each
// other's rows. BM25 always, vectors when the embedding sidecar runs. It
// syncs on every call: about ten files, mtime-checked.
//
// NEVER PADS. A passage far below the best match is left out, and nothing
// matching says so in words, so a model is never handed a weak hit it would
// dress up as an answer.
// =============================================================================

import * as fs from 'fs'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { syncScope, searchSources } from './document-index.mjs'
import { embedTexts, embedServerStatus } from './embed-server.mjs'
import { configDir } from './platform-paths.mjs'
import { appVersion } from './build-info.mjs'
import { logEvent } from './logger.mjs'
import { hasAssistantAdminAccess } from './auth.mjs'
import { gatherState, formatInstallation, sectionsFor } from './installation-state.mjs'

export const TOOL_NAME = 'redstart_info'
export const PRODUCT_SCOPE = '_product'
export const DEFAULT_LIMIT = 4
const MAX_LIMIT = 6
const SYNC_BUDGET_MS = 10000
/** A passage scoring under this share of the best one is a weak hit, and dropped. */
export const RELATIVE_FLOOR = 0.35
/**
 * The configuration reference's passages count for this share of their score.
 * It is the detail behind the pages, written for contributors as much as for
 * people: its TLS table says "duckdns" and "https" more often than the page
 * on setting HTTPS up, and outranked it on "how do I set up HTTPS with
 * DuckDNS" (found by the suite). The pages answer first; the reference still
 * answers what only it covers (which file holds what).
 */
export const SOURCE_WEIGHTS = Object.freeze({ pages: 1, configuration: 0.75 })

const here = path.dirname(fileURLToPath(import.meta.url))
export const PAGES_DIR = path.join(here, '..', 'product-docs')
export const REPO_DOCS_DIR = path.join(here, '..', '..', 'docs')
export const CONFIGURATION_FILE = 'configuration.md'

/** The two places, each a grant id under PRODUCT_SCOPE. */
function defaultSources() {
  return [
    { grantId: 'pages', root: PAGES_DIR, include: (rel) => rel.endsWith('.md') && !rel.includes('/') },
    { grantId: 'configuration', root: REPO_DOCS_DIR, include: (rel) => rel === CONFIGURATION_FILE },
  ]
}

let sources = defaultSources
let indexDir = () => configDir()
let embedder = () => (embedServerStatus().state === 'running' ? embedTexts : null)
export function _setTestSeams({ dir, embed, roots } = {}) {
  if (dir !== undefined) indexDir = () => dir
  if (embed !== undefined) embedder = () => embed
  if (roots !== undefined) {
    sources = roots === null ? defaultSources : () => defaultSources().map((s) => ({ ...s, root: roots[s.grantId] ?? s.root }))
  }
}

// ---------------------------------------------------------------------------
// Pages (pure)
// ---------------------------------------------------------------------------

/**
 * A page's frontmatter and body. Frontmatter is the `---` block at the top,
 * one `key: value` per line; anything else is body. Pure; exported for the suite.
 *
 * @param {string} text
 * @returns {{ meta: Record<string, string>, body: string }}
 */
export function parsePage(text) {
  const src = String(text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(src)
  if (!m) return { meta: {}, body: src }
  /** @type {Record<string, string>} */
  const meta = {}
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (kv) meta[kv[1]] = kv[2].trim()
  }
  return { meta, body: src.slice(m[0].length) }
}

/** A page's title: its frontmatter title, else its first heading, else its file name. */
export function pageTitle(text, file) {
  const { meta, body } = parsePage(text)
  if (meta.title) return meta.title
  const h = /^#\s+(.+)$/m.exec(body)
  return h ? h[1].trim() : path.basename(file, path.extname(file))
}

const TITLE_OVERRIDES = { [CONFIGURATION_FILE]: 'Configuration reference' }

/** What the index stores for a page: the body, without the frontmatter. */
async function extractPage(fullPath) {
  return parsePage(fs.readFileSync(fullPath, 'utf8')).body
}

/** File name → title, read fresh: ten small files, and a title is what a passage is cited by. */
function titlesFor(srcs) {
  /** @type {Map<string, string>} */
  const out = new Map()
  for (const s of srcs) {
    let names = []
    try { names = fs.readdirSync(s.root) } catch { continue }
    for (const name of names) {
      if (!s.include(name)) continue
      try {
        out.set(`${s.grantId}:${name}`, TITLE_OVERRIDES[name] ?? pageTitle(fs.readFileSync(path.join(s.root, name), 'utf8'), name))
      } catch { /* unreadable: cited by file name */ }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// The result (pure)
// ---------------------------------------------------------------------------

const PLATFORM_NAMES = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }

/** The header line: which build, on what. */
export function headerLine({ version = appVersion(), platform = process.platform } = {}) {
  return `Redstart Nest ${version}, running on ${PLATFORM_NAMES[platform] ?? platform}.`
}

/** Drop the weak hits: anything under RELATIVE_FLOOR of the best score. Pure. */
export function strongHits(hits, floor = RELATIVE_FLOOR) {
  if (!hits.length) return []
  const top = hits[0].score
  return top > 0 ? hits.filter((h) => h.score >= top * floor) : []
}

/**
 * The passages to return, from the index's ranking: each source weighted
 * (SOURCE_WEIGHTS), re-sorted, weak hits dropped, cut to `limit`. Pure;
 * the suite ranks through it too.
 *
 * @template {{ score: number, chunk: { grantId: string | null } }} H
 * @param {H[]} ranked
 * @param {number} limit
 * @returns {H[]}
 */
export function selectPassages(ranked, limit) {
  const weighted = ranked
    .map((h) => ({ ...h, score: h.score * (SOURCE_WEIGHTS[h.chunk.grantId ?? ''] ?? 1) }))
    .sort((a, b) => b.score - a.score)
  return strongHits(weighted).slice(0, limit)
}

/**
 * Word the passages for the model. Pure; exported for the suite.
 *
 * @param {{ chunk: { path: string, text: string, grantId: string | null } }[]} hits
 * @param {{ query: string, header: string, titles: Map<string, string>, installation?: string }} opts
 *   installation: the "This installation" block; '' or absent when there is no live state
 */
export function formatResult(hits, { query, header, titles, installation = '' }) {
  const lines = [header]
  if (installation) lines.push(installation)
  if (!hits.length) {
    lines.push(`Redstart's documentation has nothing that matches "${query}". ` +
      (installation ? 'If "This installation" above answers the question, answer from it. Otherwise say' : 'Say') +
      ' that you could not find it in Redstart\'s documentation; do not describe a feature or a setting it does not mention. Searching again with other words may help.')
    return lines.join('\n\n')
  }
  hits.forEach((h, i) => {
    const title = titles.get(`${h.chunk.grantId}:${h.chunk.path}`) ?? h.chunk.path
    lines.push(`[${i + 1}] ${title}\n${h.chunk.text}`)
  })
  lines.push((installation ? '"This installation" was read from this server just now; the numbered passages are from Redstart\'s own documentation. ' : 'These passages are from Redstart\'s own documentation. ') +
    'Answer from them, and name the page you used. Where they say "an administrator does this", say so: the person asking may not be one.')
  return lines.join('\n\n')
}

// ---------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------

export function toolDefs(_cfg) {
  return [{
    name: TOOL_NAME,
    description:
      'Look up how Redstart itself works and what this server has: Nest, Twig, connecting devices, HTTPS, models and hardware, launch profiles, tools and MCP servers, where data is kept, troubleshooting. ' +
      'Returns this server\'s live state (hardware, models, what is running) and numbered passages from Redstart\'s documentation. Use it for any question about Redstart or this server instead of answering from memory. ' +
      'Example: {"query": "connect my phone"}',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look up, in plain words.' },
        limit: { type: 'number', description: `How many passages (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).` },
      },
      required: ['query'],
    },
  }]
}

export async function callTool(name, args, _cfg, ctx) {
  if (name !== TOOL_NAME) return null
  const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] })
  const query = typeof args?.query === 'string' ? args.query.trim() : ''
  if (!query) return fail('Missing required argument: query (what to look up).')
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number.isFinite(+args?.limit) ? Math.trunc(+args.limit) : DEFAULT_LIMIT))

  const srcs = sources()
  const present = srcs.filter((s) => fs.existsSync(s.root))
  if (!present.some((s) => s.grantId === 'pages')) {
    logEvent('redstart_info', 'docs_missing', { dir: PAGES_DIR })
    return fail('Redstart\'s documentation is missing from this installation, so nothing can be looked up. Say so rather than answering from memory.')
  }

  const started = Date.now()
  // Live state, read beside the search rather than after it: the hardware
  // wait and the server's health probe overlap the index sync.
  const sections = sectionsFor(query)
  // An administrator, or sign-in off: profiles and the network are shown to
  // whoever may propose a profile (launch-profile-tool.mjs).
  const admin = hasAssistantAdminAccess(ctx?.account ?? null)
  const live = gatherState({ sections, admin }).catch(() => null)
  const embed = embedder()
  let pending = 0
  for (const s of present) {
    const left = Math.max(1000, SYNC_BUDGET_MS - (Date.now() - started))
    const r = await syncScope({ dir: indexDir(), scope: PRODUCT_SCOPE, grantId: s.grantId, root: s.root, include: s.include, extract: extractPage, embed: embed ?? undefined, budgetMs: left })
    pending += r.pending
  }
  let queryVector = null
  if (embed) {
    const v = await embed([query])
    if (Array.isArray(v) && v[0]) queryVector = v[0]
  }
  const ranked = await searchSources({
    dir: indexDir(),
    sources: present.map((s) => ({ scope: PRODUCT_SCOPE, grantId: s.grantId })),
    // More than asked for: the weighting below can reorder past the cut.
    query, queryVector, limit: limit * 3,
  })
  const hits = selectPassages(ranked, limit)
  const installation = formatInstallation(await live, { sections, admin })
  logEvent('redstart_info', 'searched', { durationMs: Date.now() - started, hits: hits.length, dropped: ranked.length - hits.length, pending, semantic: !!queryVector, sections: [...sections].join(',') || undefined, admin })
  return { content: [{ type: 'text', text: formatResult(hits, { query, header: headerLine(), titles: titlesFor(present), installation }) }] }
}
