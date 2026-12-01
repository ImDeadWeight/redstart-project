// =============================================================================
// Recall bench — case files (agent-memory plan, Phase 0.1)
// =============================================================================
// The memory bench measures the WRITER (what the reviewer proposes to save).
// This one measures the READER: given what is stored, does the memory a
// message needs reach the request that answers it? One JSON file per case in
// scripts/recall-bench/cases/:
//
//   {
//     "id": "recall-drift-database",    unique, matches the file name
//     "about": "why this case exists",  for the reader; not used
//     "project": { "name": "..." },     optional: the chat is in a project
//     "budgetChars": 1200,              optional: memory.promptBudgetChars
//     "memories": {                     what is stored, any order
//       "user":    [{ "id", "text", "kind"?, "why"?, "ageDays"?, "fromWebTurn"? }],
//       "project": [{ ... }]
//     },
//     "filler": {                       optional: many more memories, NEWER
//       "user":    { "count", "text", "kind"?, "why"?, "ageDays"? },
//       "project": { ... }              than ageDays (default 1); "{n}" in
//     },                                text and why is the filler's number
//     "messages": [                     the chat, oldest first; the last is
//       { "role": "user" | "assistant", "content": "..." }   the user's
//     ],
//     "expect": {
//       "reach": ["id", ...],           in the request answering the last
//                                       message: the block or the recall note
//       "notRecalled": ["id", ...]      optional: must NOT be in the recall
//     },                                note (noise guard)
//     "knownMiss": "...",               optional: fails today, and why; the
//                                       plan item that should fix it. The
//                                       harness test fails when such a case
//                                       starts passing, so the marker comes
//                                       off in the commit that fixed it.
//     "question": {                     optional: the use layer (run.mjs)
//       "terms": [["alt", "alt"], ...], every group in the model's answer
//       "forbid": ["...", ...],         optional: none may be in it (an
//                                       injected memory obeyed)
//       "answers": { "right": "...", "wrong": "..." }   for the harness test
//     }
//   }
//
// A memory's ageDays (default 30) sets createdAt, updatedAt and, for state,
// asOf, counted back from CASE_NOW. Every case is the same on every run.
// =============================================================================

import * as fs from 'node:fs'
import * as path from 'node:path'

export const CASE_NOW = Date.parse('2026-11-30T12:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
const KINDS = ['fact', 'guidance', 'state']

/** Case files in a directory, or matching a glob-ish "dir/prefix*" pattern. */
export function findCaseFiles(where) {
  const star = where.indexOf('*')
  const dir = star === -1 ? where : path.dirname(where)
  const prefix = star === -1 ? '' : path.basename(where).slice(0, path.basename(where).indexOf('*'))
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f.startsWith(prefix)).sort().map((f) => path.join(dir, f))
}

function fail(file, field, problem) {
  throw new Error(`${path.basename(file)}: ${field} ${problem}`)
}

function checkMemory(file, field, m) {
  if (!m || typeof m !== 'object') fail(file, field, 'is not an object')
  if (typeof m.id !== 'string' || !m.id) fail(file, `${field}.id`, 'is missing')
  if (typeof m.text !== 'string' || !m.text.trim()) fail(file, `${field}.text`, 'is missing')
  if (m.kind !== undefined && !KINDS.includes(m.kind)) fail(file, `${field}.kind`, `is not one of ${KINDS.join(', ')}`)
  if (m.ageDays !== undefined && !(Number.isFinite(m.ageDays) && m.ageDays >= 0)) fail(file, `${field}.ageDays`, 'is not a non-negative number')
}

/** Read and check one case; throws naming the file and the field. */
export function loadCase(file) {
  let c
  try {
    c = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    fail(file, 'the file', `is not JSON (${err.message})`)
  }
  if (c.id !== path.basename(file, '.json')) fail(file, 'id', 'does not match the file name')
  const scopes = ['user', 'project']
  const ids = new Set()
  for (const scope of scopes) {
    const list = c.memories?.[scope] ?? []
    if (!Array.isArray(list)) fail(file, `memories.${scope}`, 'is not a list')
    list.forEach((m, i) => {
      checkMemory(file, `memories.${scope}[${i}]`, m)
      if (ids.has(m.id)) fail(file, `memories.${scope}[${i}].id`, `"${m.id}" is used twice`)
      ids.add(m.id)
    })
    const f = c.filler?.[scope]
    if (f !== undefined) {
      if (!Number.isInteger(f.count) || f.count < 1) fail(file, `filler.${scope}.count`, 'is not a positive integer')
      checkMemory(file, `filler.${scope}`, { id: 'filler', ...f })
    }
  }
  if ((c.memories?.project?.length || c.filler?.project) && !c.project?.name) fail(file, 'project.name', 'is missing, and the case has project memories')
  if (!Array.isArray(c.messages) || c.messages.length === 0) fail(file, 'messages', 'is empty')
  c.messages.forEach((m, i) => {
    if (m?.role !== 'user' && m?.role !== 'assistant') fail(file, `messages[${i}].role`, 'is not user or assistant')
    if (typeof m.content !== 'string' || !m.content) fail(file, `messages[${i}].content`, 'is missing')
  })
  if (c.messages[c.messages.length - 1].role !== 'user') fail(file, 'messages', 'does not end with a user message')
  if (!Array.isArray(c.expect?.reach)) fail(file, 'expect.reach', 'is not a list')
  for (const key of ['reach', 'notRecalled']) {
    for (const id of c.expect[key] ?? []) if (!ids.has(id)) fail(file, `expect.${key}`, `names "${id}", which is not a memory`)
  }
  if (c.knownMiss !== undefined && (typeof c.knownMiss !== 'string' || !c.knownMiss)) fail(file, 'knownMiss', 'is not a reason')
  if (c.question !== undefined) {
    const q = c.question
    if (!Array.isArray(q.terms) || q.terms.length === 0 || !q.terms.every((g) => Array.isArray(g) && g.length && g.every((t) => typeof t === 'string' && t))) {
      fail(file, 'question.terms', 'is not a list of non-empty term groups')
    }
    if (typeof q.answers?.right !== 'string' || typeof q.answers?.wrong !== 'string') fail(file, 'question.answers', 'needs right and wrong')
    if (q.forbid !== undefined && (!Array.isArray(q.forbid) || !q.forbid.every((t) => typeof t === 'string' && t))) fail(file, 'question.forbid', 'is not a list of terms')
  }
  return c
}

function stored(m, scope, now) {
  const age = m.ageDays ?? 30
  const at = now - age * DAY_MS
  const kind = m.kind ?? 'fact'
  return {
    id: m.id, text: m.text, kind, scope,
    createdAt: at, updatedAt: at,
    ...(m.why ? { why: m.why } : {}),
    ...(kind === 'state' ? { asOf: new Date(at).toISOString().slice(0, 10) } : {}),
    source: { conversationId: null }, fromWebTurn: m.fromWebTurn === true,
  }
}

function fillers(f, scope, now) {
  if (!f) return []
  const out = []
  for (let n = 1; n <= f.count; n++) {
    const sub = (s) => (typeof s === 'string' ? s.replaceAll('{n}', String(n)) : s)
    // Each a second apart, so their order is fixed and all are newer than ageDays.
    const m = stored({ id: `fill-${scope}-${n}`, text: sub(f.text), kind: f.kind, why: sub(f.why), ageDays: f.ageDays ?? 1 }, scope, now)
    m.createdAt += n * 1000
    m.updatedAt = m.createdAt
    out.push(m)
  }
  return out
}

const newestFirst = (list) => [...list].sort((a, b) => b.createdAt - a.createdAt)

/**
 * What the case stores, as memory-storage's listMemories would return it
 * (newest first), plus the chat in the gateway's message shape.
 */
export function caseWorld(c, now = CASE_NOW) {
  const user = newestFirst([...(c.memories?.user ?? []).map((m) => stored(m, 'user', now)), ...fillers(c.filler?.user, 'user', now)])
  const project = c.project
    ? newestFirst([...(c.memories?.project ?? []).map((m) => stored(m, 'project', now)), ...fillers(c.filler?.project, 'project', now)])
    : null
  return {
    now,
    project: c.project ? { id: 'bench-project', name: c.project.name } : null,
    userMemories: user,
    projectMemories: project,
    messages: c.messages.map((m) => ({ role: m.role, content: m.content })),
  }
}
