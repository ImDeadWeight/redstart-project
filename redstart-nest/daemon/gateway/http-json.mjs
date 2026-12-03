'use strict'

// =============================================================================
// Redstart Nest — Gateway JSON wire helpers
// =============================================================================
// The two request/response primitives every gateway route module shares:
// write a JSON response with the CORS header the gateway always emits, and
// read a JSON request body.
//
// This module knows nothing about routes, auth, or config — it is the byte
// layer, extracted here only so the route modules do not each grow a private
// copy that can drift.
// =============================================================================

export function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
  res.end(JSON.stringify(body))
}

/** Ordinary JSON routes (tasks, conversations, artifacts, settings). Well
 *  above any real request; anything larger is a bug or an attempt to make the
 *  daemon hold memory — the same process that serves the model. */
export const MAX_BODY_BYTES = 10 * 1024 * 1024

/** Completions resend the whole conversation, images included, so they get
 *  more room. Still a bound: without one, a client decides the heap size. */
export const MAX_COMPLETION_BODY_BYTES = 64 * 1024 * 1024

/**
 * Read a whole request body as a UTF-8 string, or null when it is over `limit`.
 *
 * Chunks are kept as Buffers and decoded once at the end. Decoding each chunk
 * on its own (`raw += chunk`) splits any multi-byte character that lands on a
 * chunk boundary into U+FFFD — non-English text and emoji in long chats
 * reached the model corrupted.
 *
 * An oversized body returns null rather than throwing, as admin/http.mjs does:
 * every caller already answers null with a 400, and /auth/login reads its body
 * before anyone is authenticated, so this path must not depend on each route
 * having its own try/catch.
 *
 * Past the limit the rest of the body is drained and discarded, not buffered,
 * so the caller can still deliver its answer. Destroying the request, or
 * answering with `Connection: close`, resets the socket while the client is
 * still uploading, and the client sees ECONNRESET instead of the 413
 * (test-http-body.mjs). Draining costs bandwidth, not memory, and the server's
 * requestTimeout bounds a client that never stops sending.
 */
export function readBodyText(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0
    let chunks = []
    let settled = false
    const settle = (fn, value) => { if (!settled) { settled = true; fn(value) } }

    const onData = (chunk) => {
      size += chunk.length
      if (size > limit) {
        req.off('data', onData)
        chunks = []
        req.resume() // keep reading, keep nothing
        settle(resolve, null)
        return
      }
      chunks.push(chunk)
    }
    req.on('data', onData)
    req.once('end', () => settle(resolve, Buffer.concat(chunks).toString('utf8')))
    req.once('error', (err) => settle(reject, err))
    req.once('close', () => settle(reject, new Error('request closed before its body was read')))
  })
}

/** The 413 for a body over its limit (see readBodyText on why no close). */
export function sendBodyTooLarge(res) {
  sendJson(res, 413, { error: { message: 'Request body too large', type: 'invalid_request_error' } })
}

/** Parse a JSON body. null for malformed JSON or an oversized body — callers
 *  already treat null as "the request said nothing usable". */
export async function readJsonBody(req) {
  const raw = await readBodyText(req)
  if (raw === null) return null
  try { return JSON.parse(raw || '{}') } catch { return null }
}

/**
 * The last line of defence for a request whose route threw. A 500 when the
 * response has not started; otherwise the half-sent response is cut off so the
 * client sees a failure instead of waiting forever.
 */
export function answerRouteFailure(res, err) {
  console.warn('[gateway] request failed:', err?.message ?? err)
  if (!res.headersSent) {
    sendJson(res, 500, { error: { message: 'Internal error', type: 'internal_error' } })
  } else {
    res.destroy()
  }
}
