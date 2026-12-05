'use strict'

// =============================================================================
// Redstart Nest — composing a completion's system prompt
// =============================================================================
// The gateway's half of prompt assembly: resolve the live facts the composer
// needs (the caller's project, their memories, the admin's blocks, which tools
// the request really carries) and put the composed prompt ahead of the
// messages. Assembly itself is system-prompt.mjs — pure, synchronous, and
// testable without a server (spec §11). Split out of tools-gateway.mjs's
// prepareCompletion in master plan Phase 4; it re-exports what it exported.
//
// `hasTools` = the request actually carries tool definitions, and gates every
// capability claim; see the substantiation rule in system-prompt.mjs.
// =============================================================================

import { getExternalServers } from './tools-storage.mjs'
import { CLIENT_APP_TOOL_NAMES } from './tools-definitions.mjs'
import { memoriesFor, recordRecall } from './memory-storage.mjs'
import { cachedVectors } from './memory-vectors.mjs'
import { composePrompt, buildRecallNote } from './system-prompt.mjs'
import { isLoopNote } from '../../shared/agent-core/loop-note.mjs'
import { getPromptBlocks } from './prompt-storage.mjs'
import { getProject } from './projects-storage.mjs'
import { projectPathFor } from './project-paths.mjs'
import { skillsForPrompt } from './skills-tool.mjs'
import { notebookForPrompt } from './notebook-storage.mjs'
import { getArtifact, isArtifactId } from './artifacts-storage.mjs'

// The request's `redstart_project`, as a project this caller may read, or
// null. Only name, id and instructions travel on: the composer has no use
// for the owner or members, and a smaller object is a smaller surface.
export function resolveProject(account, claimed) {
  if (typeof claimed !== 'string' || !claimed) return null
  let project = null
  try { project = getProject(account, claimed) } catch { return null }
  if (!project) return null
  // Where list_files and read_file reach its shared files (project-paths.mjs).
  let filesPath = null
  try { filesPath = projectPathFor(account, project.id, { projectId: project.id }) } catch { filesPath = null }
  return { id: project.id, name: project.name, instructions: project.instructions, filesPath }
}

// The request's `redstart_artifact` (artifacts plan §10: the artifact open
// beside the chat), as one this caller may read, or null. An id, never text:
// the title comes from the store, and the composer quotes it as data.
export function resolveArtifact(account, claimed) {
  if (!isArtifactId(claimed)) return null
  let art = null
  try { art = getArtifact(account, claimed) } catch { return null }
  return art ? { id: art.id, title: art.title, kind: art.kind, head: art.head } : null
}

// The FIRST user message's text, which picks the most relevant memories for
// the chat (memory-storage selectForPrompt). Content may be a string or an
// OpenAI parts array; only text parts count, and only the first 2000 chars.
//
// The first, not the latest (agent-runtime D40): the memory block sits in the
// system prompt, ahead of the whole chat, and picking by the latest message
// changed it on most turns. measure-memory-cache.mjs on Ornith 9B, an 8k-token
// chat: 0 tokens reused from the cache on every turn and 5.5 s of prefill each
// (a hybrid model reuses no partial prefix at all), against ~7700 reused and
// 0.2 s with the selection pinned. The request carries the whole chat, so its
// first user message is the same on every turn: the block now changes only
// when a memory does, with no state kept here. What a later question needs
// and the first did not pull in is one memory_search away (the block says so
// when memories are left out).
export function firstUserText(messages) {
  const first = (messages || []).find((m) => m?.role === 'user')
  return first ? messageText(first) : ''
}

function messageText(m) {
  const c = m.content
  const text = typeof c === 'string'
    ? c
    : Array.isArray(c) ? c.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join(' ') : ''
  return text.slice(0, 2000)
}

// The index of the latest message the PERSON wrote: the last user-role
// message that is not the agent loop's own tail (agent-core loop-note.mjs:
// the plan note, a stagnation note, working state), or -1.
function latestUserIndex(messages) {
  const list = messages || []
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === 'user' && !isLoopNote(list[i].content)) return i
  }
  return -1
}

// The latest user message's text, which picks the recall note (agent-memory
// plan D11), or '' when that message is the chat's first: the pinned block
// was picked by it already, so a note would only repeat it.
export function latestUserText(messages) {
  const i = latestUserIndex(messages)
  if (i < 0) return ''
  const first = (messages || []).findIndex((m) => m?.role === 'user')
  return i === first ? '' : messageText(messages[i])
}

function buildSystemContext(config, facts, mem) {
  const { prompt } = composePrompt({
    config,
    externalServers: getExternalServers(),
    admin: getPromptBlocks(),
    ...mem,
    // Names and descriptions only (master plan Phase 5); the composer shows
    // them only when the request carries use_skill.
    ...skillsForPrompt(facts.account ?? null),
    // The project's notebook index (agent-memory N4). facts.project is
    // already resolved against the caller; the composer shows it only when
    // the request carries notebook_read.
    ...(config?.notebook?.enabled && facts.project ? notebookForPrompt(config.notebook.documentsRoot, facts.project) : {}),
    ...facts,
  })
  return prompt
}

// Tool names in this request that execute on the CLIENT'S machine — Redstart
// Twig's fs_* file tools, which act on a folder the user granted on their own
// PC. Read from the payload rather than inferred from the surface: a Twig user
// who has granted no folder sends none of them, and for that session there is
// only one machine to talk about.
//
// This is the same rule the rest of the prompt follows: a claim is made only
// when the request substantiates it.
export function clientToolNamesIn(parsed) {
  const present = new Set(toolNamesIn(parsed))
  const local = []
  for (const names of Object.values(CLIENT_APP_TOOL_NAMES)) {
    for (const name of names) if (present.has(name)) local.push(name)
  }
  return local
}

// Every tool name in the payload, in both shapes the gateway sees: OpenAI's
// { function: { name } } on the wire and MCP's flat { name }.
//
// This is what the capability claims are substantiated against. It must be read
// AFTER bans and the catalog have both run — config says what an admin enabled,
// and since the catalog can narrow a payload without changing any config,
// config is no longer evidence that the model received anything in particular.
export function toolNamesIn(parsed) {
  if (!Array.isArray(parsed?.tools)) return []
  const names = []
  for (const tool of parsed.tools) {
    const name = typeof tool === 'object' && tool !== null ? tool.function?.name : tool?.name
    if (typeof name === 'string' && name) names.push(name)
  }
  return names
}

// The composed prompt is PREPENDED to any client-supplied system message, so
// client text lands after the precedence clause and is thereby subordinated to
// admin policy (spec §4). Phase 7 stops accepting client system prose
// altogether; until then this ordering is what makes the floor hold.
//
// The recall note (agent-memory plan D11) goes at the end of the latest user
// message's own content, as its own paragraph: within one flow that message
// does not change, so neither does the note, and the cache holds through
// every tool turn after it. Inside the message rather than a message of its
// own, because two user messages in a row break chat templates that insist
// on alternating roles. Nothing is stored: the client's copy is untouched.
export function injectSystemContext(messages, config, facts) {
  const latest = latestUserText(messages)
  const mem = memoriesFor(config, facts.account, {
    // facts.project is already resolved against the caller (resolveProject).
    projectId: facts.project?.id ?? null,
    query: firstUserText(messages),
    latest,
    // Decided once per latest message by the caller (memory-vectors
    // recallQueryVector), so the note stays the same through a flow.
    queryVector: facts.recallQueryVector ?? null,
    vectorsFor: cachedVectors,
    // The chat keeps the blocks its first request got (memory-storage
    // PINNED BLOCKS): a memory the review saves between turns must not
    // change the prompt prefix.
    pin: true,
    now: facts.now instanceof Date ? facts.now.getTime() : (Number.isFinite(facts.now) ? facts.now : Date.now()),
  })
  // Usage (plan D14): once per memory and latest message, flushed later.
  recordRecall(facts.account ?? null, mem.recall, { projectId: facts.project?.id ?? null, occasion: latest })
  placeRecallNote(messages, buildRecallNote(mem.recall, { project: facts.project ?? null, now: facts.now }))
  const { recall: _recall, ...blocks } = mem
  const context = buildSystemContext(config, facts, blocks)
  const sysIdx = messages.findIndex(m => m.role === 'system')
  if (sysIdx >= 0) {
    messages[sysIdx] = { ...messages[sysIdx], content: `${context}\n\n${messages[sysIdx].content}` }
  } else {
    messages.unshift({ role: 'system', content: context })
  }
  return messages
}

/**
 * Append the recall note to the latest user message (a copy of it), in
 * place in `messages`. No note, or no user message: unchanged. The recall
 * bench sends its requests through this too.
 */
export function placeRecallNote(messages, note) {
  if (!note) return messages
  const i = latestUserIndex(messages)
  if (i < 0) return messages
  const content = messages[i].content
  messages[i] = {
    ...messages[i],
    content: Array.isArray(content)
      ? [...content, { type: 'text', text: `\n\n${note}` }]
      : `${typeof content === 'string' ? content : ''}\n\n${note}`,
  }
  return messages
}
