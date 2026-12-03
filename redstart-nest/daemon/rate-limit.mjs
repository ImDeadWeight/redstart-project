'use strict'

// =============================================================================
// Redstart Nest — Rate limiting
// =============================================================================
// For the routes that are reachable WITHOUT a credential and hand one out if
// you get them right: the control plane's login and bootstrap token, and the
// data plane's chat login (gateway/auth-routes.mjs). Everything else is
// already behind a session, where a rate limit would be protecting an attacker
// who has already won.
//
// A fixed window, not a token bucket. The thing being bounded is guessing
// attempts against a secret, and for that the two behave the same; a fixed
// window is a Map and a timestamp, and this codebase hand-rolls its primitives
// by preference (path-scope.mjs, external-mcp-url.mjs) rather than shipping a
// dependency for a dozen lines.
//
// KEYED BY REMOTE ADDRESS, WHICH IS NOT A STRONG IDENTITY, and the limit is
// chosen knowing that. A LAN attacker can change source address, and a reverse
// proxy (the documented way to expose this) makes every request
// arrive from loopback, collapsing all callers onto one bucket. That second case
// is the awkward one and it is deliberately not solved by trusting
// X-Forwarded-For: a header the client controls is not an identity, and behind
// no proxy it is a way to get a fresh bucket per request. So this is a brake on
// automated guessing, not an access control. What actually makes the secrets
// unguessable is their entropy — 32 CSPRNG bytes for the token, scrypt for the
// password — and the limit exists so a slow attempt is also a loud one.
//
// ONE PROXY IS TRUSTED: NEST'S OWN CADDY (proxy-trust.mjs). The chat login
// keys on clientAddress(), which takes the first X-Forwarded-For hop only for
// a loopback request carrying the per-launch secret that Nest gave its Caddy
// in this process's lifetime. Caddy overwrites both headers, so neither is
// the client's word. A bring-your-own proxy gets no secret and keeps the
// shared-bucket behaviour above. The control plane is never proxied (D6), so
// it stays socket-keyed.
//
// No cleanup timer: an address's entry is replaced the next time that same
// address is seen after its window has reset, and cleared on a successful
// login. Entries for addresses that never return stay until restart, which is
// acceptable because the set of addresses that can reach a loopback-or-LAN
// listener is small and bounded.
// =============================================================================

/**
 * @param {object} options
 * @param {number} options.limit    attempts permitted per window
 * @param {number} options.windowMs window length
 */
export function createRateLimiter({ limit, windowMs }) {
  const hits = new Map() // key -> { count, resetAt }

  return {
    /**
     * Record an attempt and say whether it is permitted.
     *
     * @returns {{ ok: boolean, retryAfterMs: number }}
     */
    check(key) {
      const now = Date.now()
      const id = typeof key === 'string' && key ? key : 'unknown'
      const entry = hits.get(id)

      if (!entry || entry.resetAt <= now) {
        hits.set(id, { count: 1, resetAt: now + windowMs })
        return { ok: true, retryAfterMs: 0 }
      }

      entry.count++
      if (entry.count > limit) return { ok: false, retryAfterMs: entry.resetAt - now }
      return { ok: true, retryAfterMs: 0 }
    },

    /** Forget an address's attempts — called on success, so a legitimate user
     *  who mistyped twice is not still carrying it an hour later. */
    clear(key) {
      hits.delete(typeof key === 'string' && key ? key : 'unknown')
    },

    /** Test seam, and the reset a rotation wants. */
    reset() {
      hits.clear()
    },
  }
}
