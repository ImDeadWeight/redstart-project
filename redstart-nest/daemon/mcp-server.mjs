'use strict'

// =============================================================================
// Redstart Nest — Built-in MCP Server
// =============================================================================
// Implements the Model Context Protocol Streamable HTTP transport
// on port config.port + 2 (default 19082). Tools are contributed by provider
// modules (web-fetch-tool.mjs, postgres-tool.mjs, documents-tool.mjs) — each
// exports toolDefs(cfg) and callTool(name, args, cfg, ctx); this file just merges
// tools/list across providers and routes tools/call to whichever provider
// claims the tool name. Enforcement (URL whitelist, read-only SQL, output-dir
// containment) lives in each provider, not here — a request that violates a
// provider's rules never leaves the machine.
//
// Transport: HTTP Streamable HTTP (single-endpoint pattern)
//   POST /mcp  — JSON-RPC 2.0 request/response
//   GET  /mcp  — SSE stream for server-initiated notifications
//   DELETE /mcp — session termination
// =============================================================================

import * as http from 'http'
import * as crypto from 'crypto'
import { authenticate, getAuthRequired, surfacePermitted, roleFor, hasAssistantAdminAccess } from './auth.mjs'
import { resolveEffectiveConfig, narrowConfig, DENY_ALL } from './permissions.mjs'
import * as webFetchTool from './web-fetch-tool.mjs'
import * as postgresTool from './postgres-tool.mjs'
import * as documentsTool from './documents-tool.mjs'
import * as sqliteTool from './sqlite-tool.mjs'
import * as gitTool from './git-tool.mjs'
import * as filesystemProvider from './filesystem-mcp-provider.mjs'
import * as fsDeleteTool from './fs-delete-tool.mjs'
import * as scholarTool from './scholar-tool.mjs'
import * as pythonTool from './python-tool.mjs'
import * as imageGenTool from './image-gen-tool.mjs'
import * as memoryTool from './memory-tool.mjs'
import * as documentSearchTool from './document-search-tool.mjs'
import * as skillsTool from './skills-tool.mjs'
import * as artifactsTool from './artifacts-tool.mjs'
import * as assignmentsTool from './assignments-tool.mjs'
import * as notebookTool from './notebook-tool.mjs'
import * as redstartInfoTool from './redstart-info-tool.mjs'
import * as launchProfileTool from './launch-profile-tool.mjs'
import { mcpAppOrigin } from './artifact-session-origin.mjs'
import { getConversation } from './conversations-storage.mjs'
import { getProject, isProjectId } from './projects-storage.mjs'
import { isWellFormedConversationId } from './conversation-workspace.mjs'
import * as searchToolsProvider from './search-tools-provider.mjs'
import * as interactionTools from './interaction-tools.mjs'
import { promptsFor, getPromptFor } from './workflows-storage.mjs'
import { pluginProviders, stopAllPlugins } from './plugin-provider.mjs'
import {
  classifyTool,
  capabilityForTool,
  CAPABILITY_TOOL_NAMES,
  META_CAPABILITY_KEY,
  META_CLASS_KEY,
  META_DEFERRED_KEY,
  META_JOB_KEY,
  toolJob,
  approvalRule,
  isApprovalEnforced,
} from './tools-definitions.mjs'
import { retrievalEnabled } from './tool-filter.mjs'
import { sessionPlacement } from './tool-placement.mjs'
import { isDeferredTool } from './tool-deferral.mjs'
import { toolTextArm, toolTextArmDeclared, withArmText } from './tool-text-arms.mjs'
import { logEvent, logPolicy } from './logger.mjs'
import { memoryKey } from './memory-storage.mjs'
import { requestApproval, consume as consumeApproval, getApprovalSummarizer, prepareApproval } from './approval-ledger.mjs'
import { covers as grantCovers } from './approval-grants.mjs'
import {
  APPROVAL_RULE_META_KEY, APPROVAL_ENFORCED_META_KEY, APPROVAL_PREVIEW_META_KEY, APPROVAL_META_KEY, APPROVAL_ID_META_KEY, APPROVAL_NEEDED_TEXT,
} from '../../shared/agent-core/approval.mjs'
import {
  StreamableHTTPServerTransport
} from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { rebindHttpServer } from './listener-rebind.mjs'
import { unknownToolText } from '../../shared/agent-core/teaching.mjs'

// searchToolsProvider is LAST, and deliberately: it is the only provider whose
// job is to describe the others, so it must never shadow one of them on a name
// collision, and its own tool must never appear in the catalog it searches.
const BUILTIN_PROVIDERS = [webFetchTool, postgresTool, documentsTool, sqliteTool, gitTool, filesystemProvider, fsDeleteTool, scholarTool, pythonTool, imageGenTool, memoryTool, documentSearchTool, skillsTool, artifactsTool, assignmentsTool, notebookTool, redstartInfoTool, launchProfileTool, interactionTools, searchToolsProvider]

// Resolved per call, never captured in a const: a plugin installed or removed
// while Nest is running must take effect without a restart. Built-ins come
// first so a plugin can never be dispatched ahead of one — though namespacing
// already makes a collision impossible.
function resolveProviders() {
  return [...BUILTIN_PROVIDERS, ...pluginProviders()]
}

/**
 * Every tool this config would actually serve: the registry, deduplicated by
 * name, with the policy gate applied.
 *
 * ONE walk, three consumers — tools/list, the Tools tab's estimate, and
 * search_tools' catalog. They were two separate copies of the same loop before
 * search_tools needed a third, and a search that walked its own copy could have
 * offered a tool tools/list withholds, which is precisely the ban-as-speed-bump
 * failure D5 exists to prevent.
 *
 * `ctx` is the MCP session's state, and only tools/list passes it: the
 * host-resolved tools (interaction-tools.mjs) are served per client, so the
 * other two consumers, which have no client, never see them.
 *
 * @param {any} cfg
 * @param {{ session?: { hostTools?: string[], toolTextArm?: string | null } }} [ctx]
 * @returns {any[]}
 */
export function activeToolCatalog(cfg, ctx) {
  const tools = []
  const seen = new Set()
  // The profile's tool-text arm (tool-text-arms.mjs, an experiment): every
  // tool list passes here, so one swap covers chat, tasks, the bench and
  // search_tools' catalog.
  // A session that declared an arm at initialize (the bench) wins.
  const arm = ctx?.session?.toolTextArm ?? toolTextArm(cfg)
  for (const provider of resolveProviders()) {
    for (const tool of provider.toolDefs(cfg, ctx)) {
      if (seen.has(tool.name)) {
        console.warn(`MCP: duplicate tool name "${tool.name}" — keeping the first provider's definition. Namespace your tool names.`)
        continue
      }
      seen.add(tool.name)
      if (!evaluateToolPolicy(tool.name, cfg).allowed) continue
      tools.push(withArmText(tool, arm))
    }
  }
  return tools
}

// The provider that describes the others cannot import the registry it needs —
// it IS one of the entries in it. Handed in here instead, the same way
// tools-definitions.mjs receives its plugin capability provider.
searchToolsProvider.setToolCatalogProvider(activeToolCatalog)
// call_tool (tool retrieval second pass, 5.5) dispatches through callToolAs,
// below, so a call by name passes every check a direct call does.
searchToolsProvider.setToolCaller((...args) => callToolAs(...args))

export const ALLOWED_CORS_HEADERS =
  'Content-Type, Authorization, mcp-protocol-version, mcp-session-id, last-event-id'

// Response headers a browser MCP client must be able to READ. This is the
// whole session mechanism under Streamable HTTP: the server assigns the id on
// the initialize RESPONSE, and the client echoes it back on every subsequent
// request. `mcp-session-id` is not a CORS-safelisted response header, so
// without this the browser hides it from JS — the client's _sessionId stays
// undefined, the next POST carries no session, and the server rejects it.
//
// This MUST be sent on the actual responses, not only on the OPTIONS
// preflight. Preflight negotiates which headers a request may SEND
// (Access-Control-Allow-Headers); Access-Control-Expose-Headers governs what
// a response permits the caller to read and is meaningless on the preflight
// itself. Setting it only there is exactly the bug this constant now prevents:
// every Node client worked (no CORS at all) while every browser failed on the
// request immediately after initialize.
//
// The legacy SSE transport had no equivalent exposure requirement — it carried
// the session in the URL (/message?sessionId=...) — so this became load-bearing
// only with the Streamable HTTP migration.
export const EXPOSED_CORS_HEADERS = 'mcp-session-id'

// ---------------------------------------------------------------------------
// Permission gate — server-side, non-bypassable enforcement of the per-class
// tool policy. Currently governs the File System capability (the one read/write
// capability): writes obey fileSystem.allowWrite, deletes obey
// fileSystem.allowDestructive (see gateway-config.mjs / DEFAULT_CAPABILITIES).
// Returns { allowed, cls, reason? }. Applied at tools/call (enforcement) and
// tools/list (so a blocked tool isn't even advertised to the model).
// ---------------------------------------------------------------------------
const FS_TOOL_NAMES = new Set(CAPABILITY_TOOL_NAMES.file_system)

function evaluateToolPolicy(toolName, config) {
  const cls = classifyTool(toolName)

  if (Array.isArray(config?.disabledTools) && config.disabledTools.includes(toolName)) {
    return { allowed: false, cls, reason: `The "${toolName}" tool has been disabled by an administrator.` }
  }

  if (FS_TOOL_NAMES.has(toolName)) {
    const fsPolicy = config?.fileSystem || {}
    if (cls === 'destructive' && fsPolicy.allowDestructive !== true) {
      return { allowed: false, cls, reason: 'Destructive file-system operations (delete) are disabled by policy. An administrator must enable them for the File System capability.' }
    }
    if (cls === 'write' && fsPolicy.allowWrite === false) {
      return { allowed: false, cls, reason: 'File-system writes are disabled by policy. An administrator must enable them for the File System capability.' }
    }
  }

  // Plugin tools carry the same class-based policy, keyed on the plugin's own
  // capability config. Polarity deliberately differs from File System's:
  // a plugin's allowWrite defaults to OFF (`!== true`), because File System is a
  // capability an admin configured deliberately and a plugin is third-party code.
  const capability = capabilityForTool(toolName)
  if (capability && !FS_TOOL_NAMES.has(toolName)) {
    const pluginPolicy = config?.[capability]
    if (pluginPolicy && pluginPolicy.isPlugin) {
      if (cls === 'destructive' && pluginPolicy.allowDestructive !== true) {
        return { allowed: false, cls, reason: `Destructive operations are disabled for the "${capability}" plugin. An administrator must enable them.` }
      }
      if (cls === 'write' && pluginPolicy.allowWrite !== true) {
        return { allowed: false, cls, reason: `Write operations are disabled for the "${capability}" plugin. An administrator must enable them.` }
      }
    }
  }
  return { allowed: true, cls }
}

// ---------------------------------------------------------------------------
// The approval gate for one enforced call (agent-runtime Phase 2). Pure apart
// from the ledger and the grants file; exported for scripts/test-approvals.mjs.
//
// Passes when a standing grant covers a 'prompt' tool, or when the call
// carries an approval id the ledger accepts for this account, tool and
// arguments. Otherwise opens a pending approval for the client to decide.
// An id that was presented and did NOT match (other arguments, expired,
// another account's, already spent) is the one refusal worth an owner's
// attention, and goes to the decision log; the plain first call of the
// handshake does not, or every delete would log a refusal.
// ---------------------------------------------------------------------------
export function approvalGate(toolName, args, approvalId, ctx) {
  const accountKey = memoryKey(ctx?.account ?? null)
  if (approvalRule(toolName) === 'prompt' && grantCovers(accountKey, toolName)) return { ok: true }
  if (typeof approvalId === 'string' && approvalId) {
    if (consumeApproval(approvalId, { accountKey, tool: toolName, args })) return { ok: true }
    logPolicy('approval.refused', { account: ctx?.account?.username ?? '(auth off)', tool: toolName })
  }
  return { ok: false, pending: requestApproval({ accountKey, tool: toolName, args }) }
}

// ---------------------------------------------------------------------------
// Tool provenance annotation.
//
// Stamped centrally on every advertised tool rather than asked of each
// provider, so no provider can forget and a new provider gets it for free.
// Two channels, deliberately:
//
//   _meta['redstart/*'] — the authoritative one. MCP treats _meta as an
//       implementation-defined passthrough, so this is where a Redstart client
//       reads a tool's capability and class from. Consumed by the chat-ui to
//       key filesystem precedence on capability IDENTITY rather than on tool
//       names (which is what broke when the FS MCP migration renamed them), and
//       later to keep destructive-class tools out of "Always allow".
//
//   annotations — the standard MCP hints, for any third-party MCP client that
//       connects to us. Purely informational: the spec is explicit that clients
//       must not make trust decisions from annotations, because on a normal
//       connection they are attacker-controlled. Our own enforcement never
//       reads them — evaluateToolPolicy classifies from the static TOOL_CLASSES
//       map, server-side, and that remains the only thing standing between a
//       call and the disk.
// ---------------------------------------------------------------------------
function annotateTool(tool, cfg) {
  const cls = classifyTool(tool.name)
  const readOnly = cls === 'read' || cls === 'network'
  // A command may delete, publish or fetch: the hints say the worst of it,
  // which is the honest reading for a client that only has hints.
  const executes = cls === 'execute'
  return {
    ...tool,
    annotations: {
      ...(tool.annotations || {}),
      readOnlyHint: readOnly,
      destructiveHint: cls === 'destructive' || executes,
      openWorldHint: cls === 'network' || executes,
    },
    _meta: {
      ...(tool._meta || {}),
      [META_CAPABILITY_KEY]: capabilityForTool(tool.name),
      [META_CLASS_KEY]: cls,
      // The job, for a tool that has one (TOOL_JOBS), so a Redstart app
      // matches its own tools to Nest's without a table of its own.
      ...(toolJob(tool.name) ? { [META_JOB_KEY]: toolJob(tool.name) } : {}),
      // Approvals (agent-runtime Phase 2): the rule, and whether this server
      // refuses an unapproved call, so a client can show its card first.
      [APPROVAL_RULE_META_KEY]: approvalRule(tool.name),
      [APPROVAL_ENFORCED_META_KEY]: isApprovalEnforced(tool.name),
      // The card asks POST /approvals/preview for what the call will do.
      ...(getApprovalSummarizer(tool.name) ? { [APPROVAL_PREVIEW_META_KEY]: true } : {}),
      // So a Redstart client knows the model will not see it in its list
      // (chat-ui's attachment note names only what the model can see).
      ...(retrievalEnabled(cfg?.toolRetrieval) && isDeferredTool(tool.name, cfg, capabilityForTool) ? { [META_DEFERRED_KEY]: true } : {}),
    },
  }
}

// ---------------------------------------------------------------------------
// The conversation a tool call belongs to (chat-tooling plan §2).
//
// chat-ui sends it as params._meta['redstart/conversationId'] on tools/call.
// It is a CLAIM until checked: with an account, the conversation must be one
// of that account's (conversations-storage keys every record by accountId).
// With auth off, conversations are keyed by an unauthenticated device id this
// connection does not carry, and every caller shares the anonymous scope
// anyway, so a well-formed id is taken as-is. Anything else resolves to no
// conversation, which tools treat as the account's scratch workspace.
//
// A forged id could not escape anyway (it resolves inside the caller's own
// scope); the check keeps workspace folder names meaningful.
// ---------------------------------------------------------------------------
export const META_CONVERSATION_KEY = 'redstart/conversationId'

export function verifiedConversationId(account, claimed) {
  if (!isWellFormedConversationId(claimed)) return null
  if (!account) return getAuthRequired() ? null : claimed
  return getConversation(account.id, claimed) ? claimed : null
}

// ---------------------------------------------------------------------------
// The project a tool call belongs to, for a client with no Nest conversation.
//
// Yellowscript keeps its chats in the editor, so it cannot name a stored
// conversation; it sends the workspace's linked project as
// params._meta['redstart/projectId'] instead. Like the conversation id it is
// a CLAIM: it must be a project this account may read, or it resolves to
// none. A forged id resolves inside the caller's own scope (getProject never
// returns a project the caller cannot read). Tools take the conversation's
// project first (projects-storage projectForCall).
//
// READ, NOT WRITE (client-tool placement plan, Phase 0, 2026-12-07). This
// used to require write, so a project's viewer in Yellowscript saw the
// notebook index and project memories in the prompt (completion-prompt
// resolveProject takes any member) while every notebook and memory call
// failed as "outside a project". A stored chat's project has always reached
// its viewers, so every tool that writes to a project already checks write
// itself: notebook-tool, memory-tool, project-paths (project/ writes),
// artifacts-storage createArtifact and the assignments store. A
// client-named project now goes through those same checks.
// ---------------------------------------------------------------------------
export const META_PROJECT_KEY = 'redstart/projectId'

export function verifiedProjectId(account, claimed) {
  if (!isProjectId(claimed)) return null
  if (!account && getAuthRequired()) return null
  return getProject(account, claimed)?.id ?? null
}

let mcpServer = null
/** The port this server listens on, for the app origin a session records. */
let listeningPort = null
let activeToolsConfig = null   // { webFetch: {...}, postgres: {...}, documents: {...} }

// ---------------------------------------------------------------------------
// MCP dispatch — JSON-RPC 2.0 handler
// ---------------------------------------------------------------------------

// Session store: one SDK transport per session, keyed by the session ID the
// transport generates during initialize.
const transports = new Map()

// The tool config one account sees: the server's, narrowed by its role.
//
// The null-account branch is split deliberately. A null account means "auth is
// off" — the documented, unnarrowed posture — but ONLY when auth is actually
// off. With auth on, a null account here means identity failed to reach this
// function, and treating that as the auth-off posture would hand a broken
// plumbing path the full tool set. That is not hypothetical: it is exactly
// what the missing `req.auth` assignment in the transport below produced.
function configFor(account) {
  const cfg = account
    ? resolveEffectiveConfig(account, activeToolsConfig, roleFor(account))
    : getAuthRequired()
      ? narrowConfig(activeToolsConfig, DENY_ALL)
      : activeToolsConfig
  // Launch profiles are an administrator's (redstart-info plan piece 4): no
  // role grants them, so they are switched off here for everyone else. With
  // sign-in off they are on: there is nobody else. The tool checks again.
  if (cfg?.launchProfiles?.enabled && !hasAssistantAdminAccess(account)) {
    return { ...cfg, launchProfiles: { ...cfg.launchProfiles, enabled: false } }
  }
  return cfg
}

/**
 * The tools one account is served, annotated, as tools/list returns them
 * (agent-runtime D27). Exported for the daemon's task loop, which is a
 * client with no MCP session: it says which host-resolved tools it answers
 * itself (ask_user, update_plan) instead of declaring them at initialize.
 *
 * Twig's tools, the browser's in-page sandbox and any MCP server the browser
 * holds never appear here: they are never on this server (D28).
 *
 * @param {any} account
 * @param {{ hostTools?: string[], toolTextArm?: string | null }} [opts]
 */
export function toolCatalogFor(account, { hostTools = [], toolTextArm = null } = {}) {
  const cfg = configFor(account)
  return activeToolCatalog(cfg, { session: { hostTools, toolTextArm } }).map((t) => annotateTool(t, cfg))
}

/**
 * One tool call as an account, with every check tools/call makes (agent-runtime
 * D27): policy (bans, capability switches, role narrowing), the approval gate,
 * the verified conversation, provider dispatch and logging. tools/call is this
 * plus the JSON-RPC wrapping; the daemon's task loop calls it directly, so a
 * task can do nothing a chat could not.
 *
 * Returns the MCP result (refusals included, as isError results), or null when
 * no provider knows the tool.
 *
 * @param {any} account null only with auth off
 * @param {string} toolName
 * @param {any} args
 * @param {{ conversationId?: string, projectId?: string, approvalId?: string, session?: object, enforceApproval?: boolean }} [opts]
 *   conversationId and projectId are claims, verified against the account here.
 *   enforceApproval is set by call_tool's dispatcher only (U-S6), never from
 *   anything a client sends.
 */
export async function callToolAs(account, toolName, args, { conversationId, projectId, approvalId, session, enforceApproval = false } = {}) {
  const cfg = configFor(account)
  const ctx = { account, session }

  const policy = evaluateToolPolicy(toolName, cfg)
  if (!policy.allowed) {
    logEvent('tool', 'denied', { tool: toolName, class: policy.cls })
    return { isError: true, content: [{ type: 'text', text: policy.reason }] }
  }

  // The approval (agent-runtime Phase 2, D11/D12). After the policy above,
  // so an approval never beats a ban, a disabled capability or role
  // narrowing: those refuse first, approved or not. Only tools that opt in
  // are enforced (every destructive tool in Phase 2), and for every client,
  // an API key included (decided 2026-11-12). A standing grant covers a
  // 'prompt' tool; an 'always' tool needs a consumed approval each call.
  // enforceApproval: call_tool's inner call (U-S6), enforced for every rule
  // but 'none', since the client's card saw only "call_tool".
  if (isApprovalEnforced(toolName) || (enforceApproval && approvalRule(toolName) !== 'none')) {
    // A tool whose card is computed (propose_launch_profile) readies its
    // inputs first, so the pending approval's summary and the call that
    // follows it read the same ones. A no-op for every other tool.
    await prepareApproval(toolName, args, ctx?.account ?? null)
    const gate = approvalGate(toolName, args, approvalId, ctx)
    if (!gate.ok) {
      logEvent('tool', 'approval_needed', { tool: toolName, class: policy.cls })
      return {
        isError: true,
        content: [{ type: 'text', text: APPROVAL_NEEDED_TEXT }],
        _meta: { [APPROVAL_META_KEY]: gate.pending },
      }
    }
  }

  // approvalId rides along for call_tool alone (search-tools-provider
  // proxyCall), which hands it to the inner call's gate. A provider that is
  // not a dispatcher never reads it.
  const callCtx = { ...ctx, conversationId: verifiedConversationId(account, conversationId), projectId: verifiedProjectId(account, projectId), approvalId }

  const startedAt = Date.now()
  for (const provider of resolveProviders()) {
    const result = await provider.callTool(toolName, args, cfg, callCtx)
    if (result !== null && result !== undefined) {
      // `plugin` and `account` are recorded now so the deferred per-account
      // permission work reads an existing field instead of re-plumbing this
      // call path. Pass the USERNAME, not the account — logger.mjs redact()
      // drops objects entirely and the field would vanish silently.
      logEvent('tool', 'called', {
        tool: toolName,
        class: policy.cls,
        plugin: capabilityForTool(toolName) ?? undefined,
        account: account?.username ?? undefined,
        isError: !!result.isError,
        durationMs: Date.now() - startedAt,
      })
      // Memory marks a save made soon after the web was read in the same
      // conversation (memory-tool.mjs). Recorded for every network-class
      // call, successful or not: an error page is web content too.
      // A command's output can carry anything from the network too (git
      // clone, npm install), so it marks a following save the same way.
      if (policy.cls === 'network' || policy.cls === 'execute') memoryTool.noteNetworkCall(callCtx)
      return result
    }
  }

  logEvent('tool', 'unknown', { tool: toolName })
  return null
}

async function handleRpc(msg, send, ctx = { account: null }) {
  const { id, method, params } = msg

  if (method === 'initialize') {
    // What this client's own loop can answer (interaction-tools.mjs). Kept on
    // the session, which outlives this request; a client that declares nothing
    // is never offered a host-resolved tool.
    if (ctx.session) ctx.session.hostTools = interactionTools.hostToolsDeclared(params)
    if (ctx.session) ctx.session.toolTextArm = toolTextArmDeclared(params)
    // Which Redstart app this session is, and so which of Nest's tools
    // search_tools and call_tool keep from the model (tool-placement.mjs).
    // tools/list is unchanged: hiding is the model's view, not a ban, and
    // the app may call a hidden tool directly (plan D4).
    if (ctx.session) ctx.session.placement = sessionPlacement(params, ctx.surface)
    send({ jsonrpc: '2.0', id, result: {
      protocolVersion: '2024-11-05',
      // prompts = the account's workflows (workflows-storage.mjs). chat-ui's
      // `/` picker appears only for a server that advertises this.
      capabilities: { tools: {}, prompts: {} },
      serverInfo: { name: 'redstart-fetch', version: '1.0.0' },
    }})
    return
  }

  // Notifications have no response
  if (id === undefined && method?.startsWith('notifications/')) return

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: toolCatalogFor(ctx.account, { hostTools: ctx.session?.hostTools, toolTextArm: ctx.session?.toolTextArm }) } })
    return
  }

  // Workflows as MCP prompts (workflows plan D1). The account resolves the
  // scope; a name never reaches another account's personal workflows. An
  // auth-on null account is a broken identity path, not the auth-off posture,
  // and gets nothing — the same split as configFor, for the same reason.
  if (method === 'prompts/list') {
    const identityLost = !ctx.account && getAuthRequired()
    send({ jsonrpc: '2.0', id, result: { prompts: identityLost ? [] : promptsFor(ctx.account ?? null) } })
    return
  }

  if (method === 'prompts/get') {
    if (!ctx.account && getAuthRequired()) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'No workflow is available to this connection' } })
      return
    }
    const r = getPromptFor(ctx.account ?? null, params?.name, params?.arguments ?? {})
    if (!r.ok) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: r.error } })
      return
    }
    logEvent('workflow', 'run', { name: params.name, account: ctx?.account?.username ?? undefined })
    send({ jsonrpc: '2.0', id, result: r.result })
    return
  }

  if (method === 'tools/call') {
    const toolName = params?.name
    const result = await callToolAs(ctx.account, toolName, params?.arguments ?? {}, {
      conversationId: params?._meta?.[META_CONVERSATION_KEY],
      projectId: params?._meta?.[META_PROJECT_KEY],
      approvalId: params?._meta?.[APPROVAL_ID_META_KEY],
      session: ctx.session,
    })
    // Still a JSON-RPC error, as the protocol has it, but one that names the
    // caller's real tool for the job (shared/agent-core/teaching.mjs).
    const unknown = () => unknownToolText(toolName, toolCatalogFor(ctx.account, { hostTools: ctx.session?.hostTools, toolTextArm: ctx.session?.toolTextArm }).map((t) => t.name))
    send(result === null
      ? { jsonrpc: '2.0', id, error: { code: -32601, message: unknown() } }
      : { jsonrpc: '2.0', id, result })
    return
  }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` }})
  }
}

// ---------------------------------------------------------------------------
// CORS helper — applied to every response the SDK transport writes.
//
// Both headers matter. Allow-Origin decides whether the browser hands the
// response to JS at all; Expose-Headers decides whether JS may read the
// session id out of it (see EXPOSED_CORS_HEADERS). Set via setHeader before
// the transport writes, so they survive the SDK's own writeHead() — Node
// merges previously-set headers rather than discarding them.
// ---------------------------------------------------------------------------
function addCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Expose-Headers', EXPOSED_CORS_HEADERS)
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
export function startMcpServer(port, config, { bindHost = '127.0.0.1' } = {}) {
  stopMcpServer()
  activeToolsConfig = config
  listeningPort = port

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': ALLOWED_CORS_HEADERS,
        'Access-Control-Expose-Headers': EXPOSED_CORS_HEADERS,
        'Access-Control-Max-Age': '86400',
      })
      res.end()
      return
    }

    const urlPath = req.url.split('?')[0]

    if (urlPath !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' })
      res.end('Not found')
      return
    }

    const authResult = authenticate(req)
    if (!authResult.ok) {
      res.writeHead(401, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' })
      res.end('Unauthorized')
      return
    }

    // The second chokepoint. tools-gateway.mjs refuses a credential whose app is
    // outside the account's role, and this server has to agree — otherwise a
    // surface-restricted account reaches every tool it is otherwise allowed by
    // pointing a client straight at port+2 instead of at the proxy. Surface comes
    // from the credential (authResult), never from a header.
    if (!surfacePermitted(authResult.account, authResult.surface)) {
      res.writeHead(403, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'This account is not permitted to connect from this application' } }))
      return
    }

    addCorsHeaders(res)

    let body = ''
    for await (const chunk of req) body += chunk

    let parsed
    try {
      parsed = body ? JSON.parse(body) : {}
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
      return
    }

    const sessionId = req.headers['mcp-session-id']
    let transport

    if (sessionId && transports.has(sessionId)) {
      transport = transports.get(sessionId)
    } else if (sessionId) {
      // A session this server does not know: it ended, or Nest restarted
      // (sessions live in memory). The MCP spec says 404, which is the
      // client's cue to start a new session; chat-ui reconnects and retries
      // on exactly that (MCPService.isSessionExpiredError). Until 2026-11-12
      // this fell through to the 400 below, so after every Nest restart an
      // open chat page failed every tool call with "No valid session ID
      // provided" until it was reloaded.
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }))
      return
    } else if (!sessionId && isInitializeRequest(parsed)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (sid) => {
          transports.set(sid, transport)
        },
      })

      transport.onclose = () => {
        const sid = transport.sessionId
        if (sid) transports.delete(sid)
      }

      transport.onerror = (err) => {
        console.error('MCP transport error:', err)
      }

      // Per-session state, set at initialize (see handleRpc). One object per
      // transport, so it lives exactly as long as the session does.
      // appOrigin: the chat app's origin as this client reached Nest, for the
      // links artifacts tools put in their results (artifact-session-origin.mjs).
      const session = { hostTools: [], toolTextArm: null, appOrigin: mcpAppOrigin(req.headers, listeningPort) }

      transport.onmessage = async (message, extra) => {
        const ctx = { account: extra.authInfo?.account ?? null, surface: extra.authInfo?.surface ?? null, session }
        await handleRpc(message, (response) => {
          transport.send(response).catch((err) => {
            console.error('MCP response send error:', err)
          })
        }, ctx)
      }
    } else if (req.method === 'GET' || req.method === 'DELETE') {
      // A session-less GET is the SDK client's OPTIONAL opening probe — it
      // always issues one before the POST /initialize, to see if this server
      // offers a standalone SSE stream for server-initiated messages (we
      // don't). The client's own contract for that probe (streamableHttp.js
      // _startOrAuthSse) is explicit: 405 means "not supported, expected,
      // keep going silently"; anything else — including 400 — is thrown as a
      // fatal StreamableHTTPError and aborts connect() before it ever sends
      // the initialize POST. A session-less DELETE gets the same answer for
      // the same reason (nothing to tear down that this server offers over
      // GET/DELETE outside a session). Only a POST that is neither a known
      // session nor a valid initialize request is an actual bad request.
      res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method Not Allowed: no active session' } }))
      return
    } else {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Bad Request: No valid session ID provided' } }))
      return
    }

    // The SDK sources per-request identity from `req.auth` and hands it to
    // onmessage as `extra.authInfo` (see streamableHttp.js: `const authInfo =
    // req.auth`). Without this assignment that read yields undefined, so every
    // tool call runs with ctx.account === null: per-account storage collapses to
    // the anonymous scope, and role narrowing takes the auth-off path and
    // applies nothing. Both fail silently and look completely normal.
    req.auth = { account: authResult.account ?? null, surface: authResult.surface ?? null }

    try {
      await transport.handleRequest(req, res, parsed)
    } catch (err) {
      console.error('MCP request error:', err)
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal server error' } }))
      }
    }
  })

  return new Promise((resolve, reject) => {
    server.listen(port, bindHost, () => {
      mcpServer = server
      logEvent('mcp', 'started', { port, bindHost })
      resolve(port)
    })
    server.on('error', (err) => {
      console.warn(`MCP server could not start on port ${port}: ${err.message}`)
      mcpServer = null
      reject(err)
    })
  })
}

export function stopMcpServer() {
  const allTransports = [...transports.values()]
  for (const transport of allTransports) {
    transport.close().catch(() => {})
  }
  transports.clear()
  if (mcpServer) {
    mcpServer.closeAllConnections()
    mcpServer.close()
    mcpServer = null
  }
  activeToolsConfig = null
  postgresTool.closePool()
  pythonTool.stopAllKernels()
  // Plugin children are separate OS processes; without this they outlive the
  // server that spawned them.
  stopAllPlugins()
}

/**
 * Move the running MCP server to another bind host WITHOUT stopping it: the
 * plugin children, Python kernels and tool config stay up (stopMcpServer()
 * would kill them). Open sessions are dropped with the old listener and
 * clients re-initialise. A no-op when not running.
 */
export async function rebindMcpServer(bindHost) {
  if (!mcpServer) return false
  const old = mcpServer
  mcpServer = null
  for (const transport of [...transports.values()]) transport.close().catch(() => {})
  transports.clear()
  mcpServer = await rebindHttpServer(old, bindHost)
  logEvent('mcp', 'rebound', { bindHost })
  return true
}

export function updateMcpConfig(config) {
  activeToolsConfig = config
}

// Force-closes open sessions without stopping the server — used when
// "Require login" is switched on, since sessions opened while auth was off
// have no account attached to them.
export function closeAllMcpSessions() {
  const allTransports = [...transports.values()]
  for (const transport of allTransports) {
    transport.close().catch(() => {})
  }
  transports.clear()
  if (mcpServer) mcpServer.closeAllConnections()
}

export function getMcpServerRunning() {
  return mcpServer !== null
}

// Estimates the context-window cost of the tool set a given config would
// expose. Every active tool's JSON schema rides along in the prompt of every
// completion request, so this is a per-request standing cost — surfaced in
// the Tools UI so users see why "turn everything on" is a bad default.
// chars/4 is the usual rough token heuristic; close enough for a warning.
export function estimateActiveToolTokens(config) {
  const tools = activeToolCatalog(config)
  return { toolCount: tools.length, approxTokens: Math.ceil(JSON.stringify(tools).length / 4) }
}
