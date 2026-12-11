'use strict'

// =============================================================================
// Redstart Nest — which tools the model sees when an app brings its own
// (client-tool placement plan §3, §4, Phase 2)
// =============================================================================
// A Redstart app can bring tools for a job Nest also does: Twig reads files in
// a folder on the user's PC, Yellowscript in the VS Code workspace. Each app
// declares where its tools act and how they relate to Nest's (CLIENT_APPS),
// and Nest's tools declare their job (TOOL_JOBS). This module is the one rule
// that turns those declarations into what the model sees. Every place that
// shows a tool follows the same result: the completion's tool list, the
// catalog line, search_tools, call_tool and the prompt.
//
//   mode 'replace' (Yellowscript): a Nest tool whose job one of the app's
//       present tools does is HIDDEN. The model sees one tool per job.
//   mode 'add' (Twig): nothing is hidden; the app's place is described next
//       to the server's, so the model can tell the two apart.
//   a non-Redstart client, or an app with no file tools present: nothing.
//
// IDENTITY ONLY NARROWS (D5). Which app is calling may hide tools from its own
// request and pick the words that explain them. It never grants a tool, a path
// or a permission, which is why an unauthenticated `redstart_client` id is
// safe to take. Hiding is not a ban either: the CLIENT may still call a hidden
// tool directly over MCP (D4's routing needs that). Only the model's view
// changes.
//
// PRESENT, NOT DECLARED (D6). An app's place exists only when its tools are in
// this request: Twig with no folder granted sends no fs_* tools, so there is
// one machine and nothing changes. The declaration says what could be there;
// the payload says what is.
//
// Pure: no I/O, no config. The gateway and the MCP server call it.
// =============================================================================

import { CLIENT_APPS, TOOL_JOBS, clientAppById, clientToolJobs, toolJob } from './tools-definitions.mjs'

const EMPTY = Object.freeze({
  app: null,
  hidden: Object.freeze(new Set()),
  insteadOf: Object.freeze({}),
  places: Object.freeze([]),
  nestPathPrefix: null,
})

/** The registered app whose tools appear in `toolNames`, first in registry order, or null. */
export function appForTools(toolNames) {
  const present = new Set(toolNames ?? [])
  return CLIENT_APPS.find((app) => app.toolNames.some((n) => present.has(n)))?.id ?? null
}

/**
 * Which Redstart app this request comes from, or null (§3). First match wins:
 *   1. the credential's surface, when it names a registered app (a client key
 *      bound to Yellowscript);
 *   2. `redstart_client`, an id checked against the registry; anything else is
 *      ignored;
 *   3. the app's registered tool names in the payload, today's detection,
 *      kept so older builds that send no id still work.
 *
 * @param {{ surface?: unknown, declared?: unknown, toolNames?: string[] }} facts
 * @returns {string | null}
 */
export function detectClientApp({ surface, declared, toolNames } = {}) {
  if (typeof surface === 'string' && clientAppById(surface)) return surface
  if (typeof declared === 'string' && clientAppById(declared)) return declared
  return appForTools(toolNames)
}

/**
 * What the model sees for this app and this request's tools.
 *
 * @param {{ clientApp?: string | null, toolNames?: string[] }} facts
 *   clientApp: detectClientApp's answer. toolNames: every tool name the request
 *   carries after bans (the app's present tools are read from it).
 * @returns {{
 *   app: string | null,
 *   hidden: Set<string>,                 Nest tools the model must not see
 *   insteadOf: Record<string, string[]>, a hidden tool -> the app's tools for its job
 *   places: Array<{ app: string, kind: string, label: string, mode: 'add' | 'replace', tools: string[] }>,
 *   nestPathPrefix: string | null,       how this request's tools spell a Nest path
 * }}
 */
export function placementFor({ clientApp, toolNames } = {}) {
  const app = clientAppById(clientApp)
  if (!app || !app.filesystem || !app.tools) return EMPTY
  const present = new Set(toolNames ?? [])
  const appTools = app.toolNames.filter((n) => present.has(n))
  // The app's FILE tools present: its place exists only with them (D6).
  const jobTools = appTools.filter((n) => clientToolJobs(app, n).length > 0)
  if (jobTools.length === 0) return EMPTY

  const hidden = new Set()
  /** @type {Record<string, string[]>} */
  const insteadOf = {}
  if (app.mode === 'replace') {
    for (const [nestTool, { job }] of Object.entries(TOOL_JOBS)) {
      const doers = jobTools.filter((n) => clientToolJobs(app, n).includes(job))
      if (doers.length === 0) continue
      hidden.add(nestTool)
      insteadOf[nestTool] = doers
    }
  }
  return {
    app: app.id,
    hidden,
    insteadOf,
    // Every app tool present is named, not only the file ones: the paragraph
    // says which tools act in that place, and a Twig folder's fs_get_file_info
    // acts there as much as its reads do.
    places: [{ app: app.id, kind: app.filesystem.kind, label: app.filesystem.label, mode: app.mode, tools: appTools }],
    nestPathPrefix: app.mode === 'replace' && typeof app.nestPaths?.prefix === 'string' ? app.nestPaths.prefix : null,
  }
}

/** The MCP experimental capability a client declares itself with at initialize. */
export const CLIENT_CAPABILITY = 'redstart/client'

/**
 * The placement for an MCP session (search_tools and call_tool run there,
 * with no completion payload to read). The app is the credential's surface,
 * or `capabilities.experimental['redstart/client'].id` at initialize, checked
 * against the registry. Its present tools are the `tools` it declares there;
 * an app that declares none is taken to have all of its registered tools,
 * since an MCP session has no request to show which are there (D6 holds per
 * completion; a session can only say what it has).
 *
 * @param {any} initializeParams the `params` of the MCP initialize request
 * @param {unknown} surface the credential's surface
 */
export function sessionPlacement(initializeParams, surface) {
  const declared = initializeParams?.capabilities?.experimental?.[CLIENT_CAPABILITY]
  const clientApp = detectClientApp({ surface, declared: declared?.id })
  const app = clientAppById(clientApp)
  if (!app) return EMPTY
  const tools = Array.isArray(declared?.tools) && (declared.id === app.id || surface === app.id)
    ? declared.tools.filter((n) => typeof n === 'string')
    : app.toolNames
  return placementFor({ clientApp, toolNames: tools })
}

/**
 * What the model reads when it reaches a hidden tool by name, through
 * call_tool or an exact search_tools query: the app's tool for that job,
 * from the registry.
 *
 * @param {string} name a hidden Nest tool
 * @param {ReturnType<typeof placementFor>} placement
 */
export function hiddenToolText(name, placement) {
  const doers = placement?.insteadOf?.[name] ?? []
  const place = placement?.places?.[0]?.label ?? 'this app'
  const use = doers.length ? doers.join(' or ') : 'this app\'s own tools'
  // The nest: path is how a file on the server is still reached; it says
  // nothing about running code (code.run).
  const nest = placement?.nestPathPrefix && toolJob(name) !== 'code.run'
    ? ` To reach a file on the Redstart server, give it a path that starts with "${placement.nestPathPrefix}".`
    : ''
  return `Not run: ${name} is not available in this app. ${use} does that job, in ${place}.${nest}`
}
