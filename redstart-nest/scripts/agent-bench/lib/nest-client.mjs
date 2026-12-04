// =============================================================================
// Agent bench — talking to a running Nest as an ordinary client
// =============================================================================
// Everything goes through the routes any client uses, as the account whose
// API key the bench holds (or the anonymous scope when login is off):
//
//   gateway  POST/DELETE /conversations     a real conversation per run, so
//                                           its workspace is a real one
//            POST /files/mkdir, /files/upload  seed the fixtures
//            GET  /files/list, /files/download read the workspace back
//            POST /v1/chat/completions      the model, through the gateway's
//                                           prompt, bans and tool retrieval
//   MCP      tools/list, tools/call         Nest's tools, with the run's
//                                           conversation id in _meta exactly
//                                           as chat-ui sends it
//
// No daemon module is imported: the bench must see what a client sees.
// =============================================================================

import * as crypto from 'node:crypto'
import { connectMcpClient } from '../../lib/mcp-test-client.mjs'
import { formatMcpToolResult } from '../../../../shared/agent-core/tool-result.mjs'
import { approvalRequired, APPROVAL_ID_META_KEY } from '../../../../shared/agent-core/approval.mjs'

export const META_CONVERSATION_KEY = 'redstart/conversationId'
export const META_CLASS_KEY = 'redstart/class'
// Mirrors daemon/interaction-tools.mjs; no daemon module is imported here.
export const HOST_TOOLS_CAPABILITY = 'redstart/hostTools'
// daemon/tool-text-arms.mjs TOOL_TEXT_ARM_CAPABILITY.
export const TOOL_TEXT_ARM_CAPABILITY = 'redstart/toolTextArm'
const DOCS_SPACE = 'documents'

/**
 * Where the File System tools write: the account's own Documents folder since
 * 2026-12-03 (unified-files plan D1), outside chats/. A snapshot of it skips
 * chats/ (every run's workspace), so only what a tool wrote is counted.
 */
export const FS_SPACE = DOCS_SPACE
export const FS_SNAPSHOT_SKIP = ['chats']
const MAX_READBACK_BYTES = 1024 * 1024
// A bench account's File System folder holds what runs leave there: a few
// files. More than this is someone's real folder.
export const FILES_SNAPSHOT_LIMIT = 2000

/**
 * Complete SSE frames out of a buffer, and the unfinished tail. Comment lines
 * (the daemon's heartbeat) and frames that are not a numbered event are
 * skipped. The task stream's frames are `id: <seq>` + `data: <json>`.
 *
 * @param {string} buffer
 * @returns {{ events: Array<{ seq: number, type: string, [k: string]: any }>, rest: string }}
 */
export function parseSseFrames(buffer) {
  const parts = buffer.replace(/\r\n/g, '\n').split('\n\n')
  const rest = parts.pop() ?? ''
  const events = []
  for (const part of parts) {
    const data = part.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n')
    if (!data) continue
    try {
      const e = JSON.parse(data)
      if (e && typeof e.seq === 'number' && typeof e.type === 'string') events.push(e)
    } catch { /* a torn or foreign frame */ }
  }
  return { events, rest }
}

/**
 * The gateway request helper: auth on every call, a deadline, and an error
 * that names the call when the status is not one of `ok`.
 *
 * @param {{ gateway: string, auth: Record<string, string>, doFetch: typeof fetch, requestTimeoutMs: number }} ctx
 */
export function makeRequester({ gateway, auth, doFetch, requestTimeoutMs }) {
  return async function req(method, route, { json, body, headers = {}, ok = [200, 201, 204] } = {}) {
    let res
    try {
      res = await doFetch(`${gateway}${route}`, {
        method,
        headers: { ...auth, ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: json !== undefined ? JSON.stringify(json) : body,
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
    } catch (err) {
      const why = err?.name === 'TimeoutError' ? `no answer in ${Math.round(requestTimeoutMs / 1000)} s` : (err?.cause?.message ?? err?.message ?? String(err))
      throw new Error(`${method} ${route.split('?')[0]}: ${why}`)
    }
    if (!ok.includes(res.status)) {
      const text = await res.text().catch(() => '')
      throw new Error(`${method} ${route}: HTTP ${res.status} ${text.slice(0, 300)}`)
    }
    return res
  }
}

/**
 * The background-task routes (agent-runtime Phase 3, the bench's --runtime),
 * on their own so a test can drive the real routes without an MCP server.
 * `req` is connectNest's request helper (deadline, auth, status check).
 *
 * @param {{ gateway: string, auth: Record<string, string>, doFetch: typeof fetch,
 *           req: (method: string, route: string, o?: object) => Promise<Response> }} ctx
 */
export function taskRoutesClient({ gateway, auth, doFetch, req }) {
  return {
    /** POST /tasks: the daemon runs the loop for this conversation. */
    async startTask(conversationId, content, generation, maxTurns) {
      const res = await req('POST', '/tasks', { json: { conversationId, content, generation, maxTurns } })
      return res.json()
    },

    async getTask(id) {
      const res = await req('GET', `/tasks/${encodeURIComponent(id)}`)
      return res.json()
    },

    /** Answer what the task waits on. False when it no longer waits (409). */
    async answerTask(id, body) {
      const res = await req('POST', `/tasks/${encodeURIComponent(id)}/answer`, { json: body, ok: [200, 409] })
      return res.status === 200
    },

    async cancelTask(id) {
      await req('POST', `/tasks/${encodeURIComponent(id)}/cancel`, { ok: [200, 404] })
    },

    /** Decide an approval a task is parked on. False when it was gone. */
    async decideApproval(approvalId, decision) {
      const res = await req('POST', `/approvals/${encodeURIComponent(approvalId)}`, { json: { decision }, ok: [200, 404, 409] })
      return res.status === 200
    },

    /** The conversation as stored (record and messages). */
    async getConversation(id) {
      const res = await req('GET', `/conversations/${encodeURIComponent(id)}`)
      return res.json()
    },

    /**
     * The task's events after `afterSeq`, then live, until the daemon closes
     * the stream (the task ended) or `signal` aborts. `onEvent` is awaited,
     * so an answer is posted before the next event is read. No request
     * deadline: the stream lasts as long as the task.
     */
    async taskEvents(id, afterSeq, onEvent, signal) {
      const res = await doFetch(`${gateway}/tasks/${encodeURIComponent(id)}/events?after=${afterSeq}`, {
        headers: { ...auth, Accept: 'text/event-stream' },
        signal,
      })
      if (!res.ok || !res.body) throw new Error(`GET /tasks/${id}/events: HTTP ${res.status}`)
      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true })
        const { events, rest } = parseSseFrames(buffer)
        buffer = rest
        for (const e of events) await onEvent(e)
      }
      for (const e of parseSseFrames(buffer + '\n\n').events) await onEvent(e)
    },
  }
}

/**
 * `hostTools`: the host-resolved tools this run answers itself (default
 * ask_user and update_plan); Nest offers only those.
 *
 * @param {{ gateway: string, mcp: string, apiKey?: string | null, fetch?: typeof fetch, mcpTimeoutMs?: number, requestTimeoutMs?: number, hostTools?: string[], toolTextArm?: string | null }} opts
 *
 * `toolTextArm` (--arms): the tool-text arm this client asks for, on its MCP
 * session (tool descriptions) and on every completions request (prompt);
 * daemon/tool-text-arms.mjs. Unset: whatever the daemon's profile says.
 */
export async function connectNest(opts) {
  const gateway = opts.gateway.replace(/\/$/, '')
  const doFetch = opts.fetch ?? fetch
  const auth = opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}

  // Every call but the model's reply (which has the task's time limit) gets a
  // deadline. Without one, a call Nest never answered hung the whole bench
  // with every slot idle (2026-11-11, the 35B run T22-00-58: stuck in a
  // task's setup for five minutes, then "fetch failed" and nothing else).
  // Longer than the shell's 120 s recycle-bin timeout, which a delete may wait on.
  const requestTimeoutMs = opts.requestTimeoutMs ?? 180_000
  const req = makeRequester({ gateway, auth, doFetch, requestTimeoutMs })

  // The bench answers ask_user (lib/ask.mjs) and keeps the plan itself, as
  // chat-ui does, so it declares so and Nest offers the tools
  // (daemon/interaction-tools.mjs). --plan off leaves update_plan out.
  const mcp = await connectMcpClient(opts.mcp, {
    headers: auth,
    timeoutMs: opts.mcpTimeoutMs ?? 300_000,
    capabilities: { experimental: {
      [HOST_TOOLS_CAPABILITY]: { names: opts.hostTools ?? ['ask_user', 'update_plan'] },
      ...(opts.toolTextArm ? { [TOOL_TEXT_ARM_CAPABILITY]: { arm: opts.toolTextArm } } : {}),
    } },
  })
  const armField = opts.toolTextArm ? { redstart_tool_text_arm: opts.toolTextArm } : {}

  return {
    /** The account's tools, as MCP lists them (bans and role narrowing already applied). */
    async listTools() {
      const r = await mcp.call('tools/list', {})
      if (r.error) throw new Error(`tools/list: ${r.error.message}`)
      return r.result?.tools ?? []
    },

    /**
     * One tools/call, as chat-ui makes it, and its result as the text
     * chat-ui gives the model.
     *
     * The approval handshake (agent-runtime Phase 2), as chat-ui does it: when
     * Nest refuses an enforced tool for want of an approval, decide it
     * 'once' and repeat the call with its id. Only called for a call the
     * task's approve policy already allowed (the bench's gate), so this is the
     * policy answering, as the person answers the card in chat-ui.
     * `approval` says it happened, for the run log.
     */
    async callTool(name, args, conversationId) {
      const meta = { [META_CONVERSATION_KEY]: conversationId }
      let r = await mcp.call('tools/call', { name, arguments: args, _meta: meta })
      let approval = null
      const pending = r.error ? null : approvalRequired(r.result)
      if (pending) {
        approval = { id: pending.id, decided: false }
        const d = await req('POST', `/approvals/${encodeURIComponent(pending.id)}`, { json: { decision: 'once' }, ok: [200, 404, 409] })
        if (d.status === 200) {
          approval.decided = true
          r = await mcp.call('tools/call', { name, arguments: args, _meta: { ...meta, [APPROVAL_ID_META_KEY]: pending.id } })
        }
      }
      if (r.error) return { text: `Error: ${r.error.message}`, isError: true, approval }
      return { text: formatMcpToolResult(r.result), isError: !!r.result?.isError, approval }
    },

    async createConversation(id, name) {
      await req('POST', '/conversations', { json: { id, name } })
    },

    async deleteConversation(id) {
      await req('DELETE', `/conversations/${encodeURIComponent(id)}`, { ok: [200, 204, 404] })
    },

    /** The ids of the account's conversations. */
    async listConversationIds() {
      const res = await req('GET', '/conversations')
      const list = await res.json()
      return Array.isArray(list) ? list.map((c) => c?.id).filter((id) => typeof id === 'string') : []
    },

    /**
     * The account's saved memories (outside any project), as { id, text }.
     * A model can call memory_save during a run, and what it saves is shown
     * to every later run: the 2026-11-12 runs found "Wrote thank-you note to
     * school bake sale volunteers" from an earlier one.
     */
    async listMemories() {
      const res = await req('GET', '/memories')
      const { memories } = await res.json()
      return Array.isArray(memories) ? memories.map((m) => ({ id: m.id, text: m.text })) : []
    },

    async deleteMemory(id) {
      await req('DELETE', `/memories/${encodeURIComponent(id)}`, { ok: [200, 204, 404] })
    },

    /** Write one file into the run's workspace, creating folders as needed. */
    async seedFile(conversationId, relPath, content) {
      const parts = relPath.split('/')
      const name = parts.pop()
      const dir = ['chats', conversationId, ...parts].join('/')
      const q = new URLSearchParams({ space: DOCS_SPACE, path: dir, name })
      await req('POST', `/files/upload?${q}`, { body: content, headers: { 'Content-Type': 'application/octet-stream' } })
    },

    /**
     * Write one file into the account's own folder, outside any chat (a task
     * fixture's space "files"). That is the Documents space since 2026-12-03:
     * File System works there and the "files" space is gone (unified-files D1).
     */
    async seedFsFile(relPath, content) {
      const parts = relPath.split('/')
      const name = parts.pop()
      const q = new URLSearchParams({ space: DOCS_SPACE, path: parts.join('/') || '.', name })
      await req('POST', `/files/upload?${q}`, { body: content, headers: { 'Content-Type': 'application/octet-stream' } })
    },

    /** Make sure the workspace folder exists even with no fixtures. */
    async ensureWorkspace(conversationId) {
      await req('POST', '/files/mkdir', { json: { space: DOCS_SPACE, path: `chats/${conversationId}` }, ok: [200, 201, 409] })
    },

    /**
     * Every file in the workspace, recursively: workspace-relative path →
     * UTF-8 text (files over 1 MB are listed with content null).
     */
    async readWorkspace(conversationId) {
      const root = `chats/${conversationId}`
      const out = {}
      const walk = async (dir) => {
        const q = new URLSearchParams({ space: DOCS_SPACE, path: dir })
        const res = await req('GET', `/files/list?${q}`, { ok: [200, 404] })
        if (res.status === 404) return
        const { entries } = await res.json()
        for (const e of entries) {
          if (e.type === 'folder') {
            await walk(e.path)
            continue
          }
          const rel = e.path.slice(root.length + 1)
          if (e.size > MAX_READBACK_BYTES) {
            out[rel] = null
            continue
          }
          const dl = await req('GET', `/files/download?${new URLSearchParams({ path: e.path })}`)
          out[rel] = await dl.text()
        }
      }
      await walk(root)
      return out
    },

    /** One file by its documents-relative path (what a [file: ...] line names), as text; null if gone or too big. */
    async readDocument(relPath) {
      const res = await req('GET', `/files/download?${new URLSearchParams({ path: relPath })}`, { ok: [200, 404] })
      if (res.status === 404) return null
      const buf = Buffer.from(await res.arrayBuffer())
      return buf.length > MAX_READBACK_BYTES ? null : buf.toString('utf8')
    },

    /** Move one documents-relative file to the account's trash (recoverable). */
    async deleteDocument(relPath) {
      await this.deleteFile(DOCS_SPACE, relPath)
    },

    /** Move one file in a storage space to the account's trash (recoverable). */
    async deleteFile(space, relPath) {
      await req('POST', '/files/delete', { json: { space, path: relPath }, ok: [200, 204, 404] })
    },

    /**
     * Every file in a storage space, recursively: path → "size|modified".
     * null when the space is not configured for this account; false when it
     * holds more than `limit` entries (a real folder, too big to walk before
     * every task: the caller says so once rather than slowing every run).
     *
     * @param {string} space a storage space id (FS_SPACE is where the File System tools write)
     * @param {number} [limit]
     * @param {string[]} [skip] folders (space-relative paths) not walked
     * @returns {Promise<Map<string, string> | null | false>}
     */
    async snapshotFiles(space, limit = FILES_SNAPSHOT_LIMIT, skip = []) {
      const out = new Map()
      let seen = 0
      let tooBig = false
      /** @returns {Promise<boolean>} false: stop (root unavailable, or too big) */
      const walk = async (dir) => {
        const q = new URLSearchParams({ space, path: dir })
        const res = await req('GET', `/files/list?${q}`, { ok: [200, 400, 403, 404] })
        if (res.status !== 200) return dir !== '.'
        const { entries } = await res.json()
        for (const e of entries) {
          if (++seen > limit) { tooBig = true; return false }
          if (e.type === 'folder') {
            if (skip.includes(e.path)) continue
            if (!(await walk(e.path))) return false
            continue
          }
          out.set(e.path, `${e.size}|${e.modified}`)
        }
        return true
      }
      if (await walk('.')) return out
      return tooBig ? false : null
    },

    /** Who the API key belongs to: { authRequired, user: { username, role } | null }, or null. */
    async whoami() {
      try {
        const res = await req('GET', '/auth/me')
        return await res.json()
      } catch {
        return null
      }
    },

    /**
     * What llama-server says about the loaded model (the gateway passes
     * /props through): the model file and its chat template. The bench
     * records these because a --model-label is only what someone typed, and
     * a template override can survive a model swap (2026-11-11: the 4B ran
     * under the 35B's template, labelled with the wrong quantization). Null
     * when unavailable: diagnostics must never stop a run.
     *
     * @returns {Promise<{ modelFile: string | null, chatTemplateSha: string | null, chatTemplateChars: number | null } | null>}
     */
    async modelInfo() {
      try {
        const res = await req('GET', '/props')
        const props = await res.json()
        const modelPath = typeof props?.model_path === 'string' ? props.model_path : null
        const template = typeof props?.chat_template === 'string' ? props.chat_template : null
        return {
          modelFile: modelPath ? modelPath.split(/[\\/]/).pop() : null,
          chatTemplateSha: template ? crypto.createHash('sha256').update(template).digest('hex').slice(0, 12) : null,
          chatTemplateChars: template ? template.length : null,
        }
      } catch {
        return null
      }
    },

    ...taskRoutesClient({ gateway, auth, doFetch, req }),

    /** The raw completions call; the model port reads the stream. */
    async completion(body, signal) {
      return doFetch(`${gateway}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, ...armField }),
        signal,
      })
    },
  }
}
