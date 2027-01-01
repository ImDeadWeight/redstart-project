'use strict'

// =============================================================================
// Redstart Nest — MCP Provider: web_fetch + web_search
// =============================================================================
// web_fetch: fetches a URL and returns the ARTICLE text, extracted with
// Mozilla Readability (the Firefox Reader Mode engine, running locally) —
// so the model gets the story, not the nav menus. Falls back to tag-stripping
// for pages Readability can't parse.
//
// web_search: searches a source using that source's OWN first-party search
// API (Wikipedia OpenSearch, arXiv API, PubMed E-utilities, MDN, Stack
// Exchange). For those sources no third-party search engine is involved — the
// query goes only to the site being searched. Endpoints are hardcoded here; the
// model picks a source and a query, never a URL, so it cannot redirect a search
// elsewhere.
//
// EXCEPT the "web" source, which reverses that stance on purpose (chat-tooling
// plan, Phase 4b): it sends the query to a general search engine the admin
// chose — a self-hosted SearXNG, or the Brave Search API. It's OFF unless the
// profile picks an engine (cfg.webFetch.searchEngine.kind !== 'none'), and off
// is enforced, not just displayed: with no engine, "web" is absent from the
// schema's source enum (strip, don't refuse — the bans rule), a call naming it
// is refused here, and a role can force it off (permissions.mjs). Adapters live
// in web-search-engines.mjs. docs/security.md records the trade-off.
//
// Whitelist: enforced HERE, per profile. cfg.webFetch.whitelistEnabled
// (default true) restricts web_fetch to allowedBaseUrls and web_search to
// sources whose domain is allowed. With the whitelist toggled OFF, web_fetch
// may fetch any public http(s) URL — but never private/loopback/link-local
// addresses (SSRF guard: an open-web model must not be able to probe the LAN,
// the gateway itself, or a router admin page).
// =============================================================================

import * as dns from 'node:dns/promises'
import { lookup as dnsLookup } from 'node:dns'
import * as zlib from 'node:zlib'
import { parseHTML } from 'linkedom'
import { Readability } from '@mozilla/readability'
import { fetchFollowingRedirects } from './http-redirects.mjs'
import { nodeFetch } from './node-fetch-transport.mjs'
import * as engines from './web-search-engines.mjs'

const TOOL_NAMES = ['web_fetch', 'web_search']
const FETCH_TIMEOUT_MS = 12000
const USER_AGENT = 'Redstart/1.0 (local AI assistant)'
const SEARCH_RESULT_LIMIT = 8

// ---------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------

function isAllowed(url, allowedBaseUrls) {
  if (!allowedBaseUrls?.length) return false
  try {
    const target = new URL(url)
    return allowedBaseUrls.some(base => {
      try {
        const b = new URL(base)
        return target.hostname === b.hostname || target.hostname.endsWith('.' + b.hostname)
      } catch { return false }
    })
  } catch { return false }
}

// Is this literal IP address inside a range the model must never reach?
// Exported so the security suite can drive the range table directly, and shared
// by BOTH the literal-hostname check and the DNS-resolution check below — one
// table, so the two can never disagree about what "private" means.
//
// IPv6 is judged on its 16 bytes, never its spelling: the URL parser rewrites
// [::ffff:127.0.0.1] as [::ffff:7f00:1], and a prefix or regex test on the
// text let that (and [::], NAT64, 6to4) through to loopback. Every form that
// carries an IPv4 address is judged by that address.
//
// A hostname that is not an IP literal is not private by this table; the DNS
// half (hostResolvesPublic) judges what it resolves to.
export function isPrivateAddress(address) {
  const host = String(address).toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  const v4 = parseIPv4(host)
  if (v4) return isPrivateIPv4Bytes(v4)
  const v6 = parseIPv6(host)
  if (v6) return isPrivateIPv6Bytes(v6)
  return false
}

/** Dotted-quad IPv4 to 4 bytes, or null. (The URL parser has already turned
 *  decimal, octal and hex forms into dotted quads.) */
function parseIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
  if (!m) return null
  const b = m.slice(1).map(Number)
  return b.every((n) => n <= 255) ? b : null
}

/** An IPv6 literal to 16 bytes, or null. Takes '::' and an IPv4 tail. */
function parseIPv6(s) {
  if (!s.includes(':') || !/^[0-9a-f:.]+$/.test(s)) return null
  const tail4 = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s)
  if (tail4) {
    const v4 = parseIPv4(tail4[2])
    if (!v4) return null
    s = `${tail4[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const part = (h) => (h === '' ? [] : h.split(':'))
  const head = part(halves[0])
  const rest = halves.length === 2 ? part(halves[1]) : []
  const fill = 8 - head.length - rest.length
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...rest]
  const bytes = []
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    const n = parseInt(g, 16)
    bytes.push(n >> 8, n & 0xff)
  }
  return bytes
}

function isPrivateIPv4Bytes([a, b, c]) {
  if (a === 0 || a === 10 || a === 127) return true           // this network, RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return true           // 100.64/10 CGNAT (Tailscale, carrier NAT)
  if (a === 169 && b === 254) return true                     // link-local (cloud metadata lives here)
  if (a === 172 && b >= 16 && b <= 31) return true            // RFC1918
  if (a === 192 && b === 168) return true                     // RFC1918
  if (a === 192 && b === 0 && c === 0) return true            // 192.0.0/24 IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true        // 198.18/15 benchmarking
  if (a >= 224) return true                                   // multicast, reserved, broadcast
  return false
}

function isPrivateIPv6Bytes(b) {
  const zero = (from, to) => b.slice(from, to).every((x) => x === 0)
  const v4 = () => b.slice(12, 16)
  if (zero(0, 16)) return true                                       // :: unspecified
  if (zero(0, 15) && b[15] === 1) return true                        // ::1 loopback
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return isPrivateIPv4Bytes(v4()) // ::ffff:a.b.c.d mapped
  if (zero(0, 12)) return isPrivateIPv4Bytes(v4())                   // ::a.b.c.d compatible (deprecated)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (zero(4, 12)) return isPrivateIPv4Bytes(v4())                 // 64:ff9b::/96 NAT64
    if (b[4] === 0x00 && b[5] === 0x01) return true                  // 64:ff9b:1::/48 local-use NAT64
  }
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateIPv4Bytes(b.slice(2, 6)) // 2002::/16 6to4
  if ((b[0] & 0xfe) === 0xfc) return true                            // fc00::/7 unique-local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true           // fe80::/10 link-local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true           // fec0::/10 site-local (deprecated)
  if (b[0] === 0xff) return true                                     // ff00::/8 multicast
  return false
}

// SSRF guard for whitelist-off mode: public http(s) only. Blocks loopback,
// RFC1918 ranges, link-local, and .local names so the model can't reach the
// gateway, llama-server, or anything else on the user's network.
//
// LITERAL check only — this is what the hostname SAYS. A public name that
// resolves into private space passes here; hostResolvesPublic() below is the
// half that catches that.
function isPublicHttpUrl(url) {
  let target
  try { target = new URL(url) } catch { return false }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false
  const host = target.hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) return false
  return !isPrivateAddress(host)
}

// The other half of the SSRF guard: what the hostname RESOLVES to.
//
// The literal check above inspects the string a URL carries, so
// `http://intranet.example.com/` sails through it and then connects to
// 192.168.1.1 anyway — a public name pointed at private space is the ordinary
// way this guard gets walked around, and it needs no attacker-controlled DNS,
// just a misconfigured or hostile record.
//
// Every resolved address must be public; one private answer rejects the fetch.
// A hostname that does not resolve is also rejected — a fetch that cannot
// succeed should fail as policy rather than as a network error, so the model
// gets a clear reason.
//
// This check is for the clear refusal. On its own it is check-then-connect: a
// record that changes between this lookup and the socket's (DNS rebinding)
// would pass. publicOnlyLookup() below is what closes that.
async function hostResolvesPublic(url) {
  let hostname
  try { hostname = new URL(url).hostname } catch { return false }
  // An IP literal has nothing to resolve; isPublicHttpUrl already judged it.
  if (isPrivateAddress(hostname)) return false
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) return true
  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true })
    if (!records.length) return false
    return records.every(r => !isPrivateAddress(r.address))
  } catch {
    return false // NXDOMAIN / no answer — refuse rather than let fetch try anyway
  }
}

/**
 * A dns.lookup that fails when any address is private. Given to the socket
 * itself (nodeFetch's `lookup`), so what is judged is what is connected to and
 * there is no second lookup for a changed record to answer.
 *
 * Exported, with the resolver as a parameter, so the suite can play a record
 * that turns private after the first check.
 */
export function publicOnlyLookup(resolve = dnsLookup) {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, records) => {
      if (err) { callback(err); return }
      if (!records.length || records.some(r => isPrivateAddress(r.address))) {
        callback(new Error(`"${hostname}" resolves to a private address`))
        return
      }
      if (options?.all) callback(null, records)
      else callback(null, records[0].address, records[0].family)
    })
  }
}

// The transport for whitelist-off mode. Global fetch cannot be told which
// address to use, so this is node:http(s) with the lookup above.
const guardedLookup = publicOnlyLookup()
const publicFetch = (url, init) => nodeFetch(url, { ...init, lookup: guardedLookup })

/** Most a compressed page may unpack to. */
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024

/**
 * The body as text. Global fetch has already unpacked it; nodeFetch has not,
 * and some servers compress whatever the request asked for.
 */
async function bodyText(resp, unpacked) {
  const encoding = unpacked ? '' : (resp.headers.get('content-encoding') || '').trim().toLowerCase()
  if (!encoding || encoding === 'identity') return resp.text()
  const raw = Buffer.from(await resp.arrayBuffer())
  const limit = { maxOutputLength: MAX_UNPACKED_BYTES }
  if (encoding === 'gzip' || encoding === 'x-gzip' || encoding === 'deflate') return zlib.unzipSync(raw, limit).toString('utf8')
  if (encoding === 'br') return zlib.brotliDecompressSync(raw, limit).toString('utf8')
  throw new Error(`The page is compressed in a way Redstart cannot read (${encoding})`)
}

// ---------------------------------------------------------------------------
// web_fetch — Readability extraction with tag-strip fallback
// ---------------------------------------------------------------------------

// Uses a real HTML parser (linkedom, same one Readability runs on) rather
// than regex tag-stripping, so malformed or adversarial markup can't smuggle
// tags past the strip, and entity decoding happens exactly once.
function stripTags(html) {
  try {
    const { document } = parseHTML(html)
    for (const el of document.querySelectorAll('script, style, noscript')) el.remove()
    const text = document.documentElement?.textContent ?? ''
    return text.replace(/\s+/g, ' ').trim()
  } catch {
    return ''
  }
}

// The manual redirect walk lives in ./http-redirects.mjs — every hop is
// re-validated against the same policy as the original URL, because with
// redirect:'follow' a whitelisted page could bounce the fetch to any domain
// (consent pages, shorteners — or, in open mode, a public URL redirecting to a
// LAN address) without the destination ever being checked.
//
// It was extracted there when the Hugging Face model downloader needed the same
// guarantee for a streamed multi-gigabyte body. One policy, two callers; only
// the body handling below is specific to web_fetch.
//
// checkInitial:false because callTool already validated `url` above and owns a
// specific, user-facing denial message — and in whitelist-off mode the
// predicate does a DNS lookup, so re-checking would be a second lookup for no
// gain. Redirect hops are still awaited inside the helper, so a target is
// judged by what it RESOLVES to, not just what it is named.
//
// publicOnly (whitelist off) sends it over publicFetch, whose socket refuses
// private addresses. With the whitelist on, an approved name may be an intranet
// host, so it stays on global fetch.
export async function fetchPage(url, maxTokens, isUrlAllowed, { publicOnly = false, fetchImpl = publicOnly ? publicFetch : undefined } = {}) {
  const { response: resp } = await fetchFollowingRedirects(url, {
    isUrlAllowed,
    headers: { 'User-Agent': USER_AGENT, ...(fetchImpl ? { Accept: '*/*', 'Accept-Encoding': 'gzip, deflate, br' } : {}) },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    checkInitial: false,
    ...(fetchImpl ? { fetchImpl } : {}),
  })
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`)

  const contentType = resp.headers.get('content-type') || ''
  const raw = await bodyText(resp, !fetchImpl)
  let text = raw

  if (contentType.includes('html')) {
    // Reader-mode extraction: pulls the article body and drops navigation,
    // cookie banners, and sidebars — the difference between the model reading
    // the story and reading the menu.
    try {
      const { document } = parseHTML(raw)
      const article = new Readability(document).parse()
      if (article?.textContent && article.textContent.trim().length >= 200) {
        const title = article.title ? `# ${article.title}\n\n` : ''
        const byline = article.byline ? `${article.byline}\n\n` : ''
        text = title + byline + article.textContent.replace(/\n{3,}/g, '\n\n').trim()
      } else {
        text = stripTags(raw)
      }
    } catch {
      text = stripTags(raw)
    }
  }

  const maxChars = (maxTokens ?? 2000) * 4
  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + `\n\n[Content truncated at ~${maxTokens} tokens]`
  }
  return text
}

// ---------------------------------------------------------------------------
// web_search — first-party search endpoints per source
// ---------------------------------------------------------------------------

async function getJson(url) {
  const resp = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
  return resp.json()
}

// Each provider: the whitelist domain it belongs to, and a search(query)
// returning "Title — URL" lines. Endpoints are OURS, not the model's — the
// model supplies only the query string, which is URL-encoded.
const SEARCH_PROVIDERS = {
  wikipedia: {
    domain: 'en.wikipedia.org',
    label: 'Wikipedia',
    async search(query) {
      const data = await getJson(`https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=${SEARCH_RESULT_LIMIT}&format=json`)
      return (data[1] || []).map((title, i) => `${title} — ${data[3][i]}`)
    },
  },
  arxiv: {
    domain: 'arxiv.org',
    label: 'arXiv',
    async search(query) {
      const resp = await fetch(`https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(`"${query}"`)}&max_results=${SEARCH_RESULT_LIMIT}`, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const xml = await resp.text()
      const out = []
      for (const entry of xml.split('<entry>').slice(1)) {
        const title = (entry.match(/<title>([\s\S]*?)<\/title>/) || [])[1]?.replace(/\s+/g, ' ').trim()
        const id = (entry.match(/<id>([\s\S]*?)<\/id>/) || [])[1]?.trim()
        if (title && id) out.push(`${title} — ${id}`)
      }
      return out
    },
  },
  pubmed: {
    domain: 'pubmed.ncbi.nlm.nih.gov',
    label: 'PubMed',
    async search(query) {
      const search = await getJson(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(query)}&retmode=json&retmax=${SEARCH_RESULT_LIMIT}`)
      const ids = search?.esearchresult?.idlist || []
      if (ids.length === 0) return []
      const summary = await getJson(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${ids.join(',')}&retmode=json`)
      return ids.map(id => `${summary?.result?.[id]?.title || '(untitled)'} — https://pubmed.ncbi.nlm.nih.gov/${id}/`)
    },
  },
  mdn: {
    domain: 'developer.mozilla.org',
    label: 'MDN Web Docs',
    async search(query) {
      const data = await getJson(`https://developer.mozilla.org/api/v1/search?q=${encodeURIComponent(query)}&locale=en-US`)
      return (data?.documents || []).slice(0, SEARCH_RESULT_LIMIT).map(d => `${d.title} — https://developer.mozilla.org${d.mdn_url}`)
    },
  },
  stackoverflow: {
    domain: 'stackoverflow.com',
    label: 'Stack Overflow',
    async search(query) {
      const data = await getJson(`https://api.stackexchange.com/2.3/search/advanced?q=${encodeURIComponent(query)}&site=stackoverflow&pagesize=${SEARCH_RESULT_LIMIT}&order=desc&sort=relevance`)
      return (data?.items || []).map(i => `${decodeHtml(i.title)} — ${i.link}`)
    },
  },
}

// &amp; is decoded LAST — decoding it first turns "&amp;lt;" into "&lt;" and
// then into "<", i.e. a double-unescape of content the source escaped once.
function decodeHtml(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

// The source id of the general-engine search. Not a SEARCH_PROVIDERS entry:
// it has no single domain, and it exists only when an engine is configured.
export const WEB_ENGINE_SOURCE = 'web'

// The engine this (already role-narrowed) config resolved to, or null when off.
// Anything but a recognised, configured engine reads as off — including a
// config built before this field existed, which has no searchEngine at all.
function activeEngine(webFetchCfg) {
  const engine = webFetchCfg?.searchEngine
  if (engine?.kind === 'searxng' && engine.url) return engine
  if (engine?.kind === 'brave' && engine.apiKey) return engine
  return null
}

// Which search sources this profile may use: all first-party providers when
// the whitelist is off; otherwise only those whose domain is on the approved
// list. Plus "web" when — and only when — an engine is active. With the
// whitelist on, "web" stays available and its results are filtered to the
// approved domains (a search across the whitelist).
function availableSearchSources(webFetchCfg) {
  const whitelistOn = webFetchCfg?.whitelistEnabled !== false
  const keys = Object.keys(SEARCH_PROVIDERS)
  const firstParty = whitelistOn
    ? keys.filter(k => isAllowed(`https://${SEARCH_PROVIDERS[k].domain}/`, webFetchCfg?.allowedBaseUrls))
    : keys
  return activeEngine(webFetchCfg) ? [...firstParty, WEB_ENGINE_SOURCE] : firstParty
}

function sourceLabel(source, webFetchCfg) {
  if (source === WEB_ENGINE_SOURCE) {
    const engine = activeEngine(webFetchCfg)
    return `general web search via ${engines.ENGINE_LABELS[engine.kind]}`
  }
  return SEARCH_PROVIDERS[source].label
}

// The "web" source: one engine query, whitelist-filtered when the whitelist is
// on, capped at SEARCH_RESULT_LIMIT. With the whitelist on, more results are
// requested than shown so the filter has something to choose from.
async function searchWeb(query, webFetchCfg) {
  const engine = activeEngine(webFetchCfg)
  const whitelistOn = webFetchCfg?.whitelistEnabled !== false
  const results = await engines.search(engine, query, whitelistOn ? 20 : SEARCH_RESULT_LIMIT)
  const kept = whitelistOn ? results.filter(r => isAllowed(r.url, webFetchCfg?.allowedBaseUrls)) : results
  return kept.slice(0, SEARCH_RESULT_LIMIT)
}

// ---------------------------------------------------------------------------
// Provider interface
// ---------------------------------------------------------------------------

export function toolDefs(cfg) {
  const webFetchCfg = cfg?.webFetch
  const whitelistOn = webFetchCfg?.whitelistEnabled !== false
  // `enabled` gates BOTH branches. It used to be consulted only when the
  // whitelist was off, which carried no information while buildGatewayConfig
  // hardcoded it true — but the Web Access card makes it a real per-profile
  // switch, and with the whitelist ON (the default) the old form ignored it:
  // disabling the card while sources were selected still served the web tools.
  const fetchEnabled = !!webFetchCfg?.enabled && (whitelistOn ? !!webFetchCfg?.allowedBaseUrls?.length : true)
  if (!fetchEnabled) return []

  const defs = [{
    name: 'web_fetch',
    description: whitelistOn
      ? 'Fetch a web page from an approved source and return its main article text (extracted reader-mode style). Only domains in the approved whitelist are allowed.'
      : 'Fetch any public web page and return its main article text (extracted reader-mode style).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: whitelistOn ? 'Full URL to fetch — must be from an approved source' : 'Full URL to fetch' },
      },
      required: ['url'],
    },
  }]

  const sources = availableSearchSources(webFetchCfg)
  if (sources.length) {
    defs.push({
      name: 'web_search',
      description: `Search a source and get back result titles with URLs (then use web_fetch to read one). Available sources: ${sources.map(s => `"${s}" (${sourceLabel(s, webFetchCfg)})`).join(', ')}.${sources.includes(WEB_ENGINE_SOURCE) ? ` Prefer a specific source when one fits; use "web" for anything else. "web" results carry a short snippet from the page: web_fetch a result before quoting or relying on it, since snippets are excerpts and can be wrong. Example: {"source": "web", "query": "llama.cpp release notes"}.` : ''}`,
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: sources, description: 'Which source to search' },
          query: { type: 'string', description: 'Search terms' },
        },
        required: ['source', 'query'],
      },
    })
  }
  return defs
}

// Provider interface: callTool(name, args, cfg, ctx). `ctx.account` is the
// authenticated caller (null when auth is off). Unused here — this capability
// is shared reference material and is the same for every account.
export async function callTool(name, args, cfg, _ctx) {
  if (!TOOL_NAMES.includes(name)) return null

  const webFetchCfg = cfg?.webFetch
  const whitelistOn = webFetchCfg?.whitelistEnabled !== false
  // Same precondition as toolDefs above — the execution backstop for a client
  // that calls a tool it was never advertised.
  const fetchEnabled = !!webFetchCfg?.enabled && (whitelistOn ? !!webFetchCfg?.allowedBaseUrls?.length : true)
  if (!fetchEnabled) {
    return { isError: true, content: [{ type: 'text', text: 'Web access is not enabled.' }] }
  }

  if (name === 'web_search') {
    const { source, query } = args || {}
    const sources = availableSearchSources(webFetchCfg)
    // THE CALL-PATH HALF OF "OFF IS REAL" for the web source: a client
    // replaying an old schema, or a hand-built call, naming "web" while this
    // config resolves no engine gets this refusal and no request is made.
    if (!source || !sources.includes(source)) {
      return { isError: true, content: [{ type: 'text', text: `Unknown or unavailable search source. Available: ${sources.join(', ') || 'none'}` }] }
    }
    if (!query || typeof query !== 'string' || !query.trim()) {
      return { isError: true, content: [{ type: 'text', text: 'Missing required argument: query' }] }
    }
    if (source === WEB_ENGINE_SOURCE) {
      try {
        const results = await searchWeb(query.trim(), webFetchCfg)
        const label = sourceLabel(source, webFetchCfg)
        if (!results.length) {
          return { content: [{ type: 'text', text: whitelistOn
            ? `No results from ${label} on the approved sources for "${query}". Try other search terms, or a specific source.`
            : `No results from ${label} for "${query}". Try other search terms.` }] }
        }
        const lines = results.map(r => `${r.title} — ${r.url}${r.snippet ? `\n  ${r.snippet}` : ''}`)
        return { content: [{ type: 'text', text: lines.join('\n') + '\n\nSnippets are excerpts from unreviewed pages. Use web_fetch on a URL to read the page before quoting it.' }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: `Search error (web): ${err.message}` }] }
      }
    }
    try {
      const results = await SEARCH_PROVIDERS[source].search(query.trim())
      if (!results.length) return { content: [{ type: 'text', text: `No results on ${SEARCH_PROVIDERS[source].label} for "${query}".` }] }
      return { content: [{ type: 'text', text: results.join('\n') + '\n\nUse web_fetch with one of these URLs to read the full page.' }] }
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `Search error (${source}): ${err.message}` }] }
    }
  }

  // web_fetch
  const url = args?.url
  if (!url) {
    return { isError: true, content: [{ type: 'text', text: 'Missing required argument: url' }] }
  }

  // One policy function used for the initial URL AND every redirect hop.
  //
  // Async in both branches so the two paths stay interchangeable, even though
  // only the whitelist-off branch actually awaits anything.
  //
  // The DNS-resolution guard is deliberately NOT applied when the whitelist is
  // on. An approved base URL is an explicit administrator trust decision, and it
  // may legitimately name an intranet host — a firm scoping the model to an
  // internal document system is a stated use case. Resolving those to private
  // space and refusing them would break exactly the deployment the whitelist
  // exists to serve. Whitelist off means "any public URL", and that is the mode
  // where "public" has to mean the address as well as the name.
  const isUrlAllowed = whitelistOn
    ? async (u) => isAllowed(u, webFetchCfg?.allowedBaseUrls)
    : async (u) => isPublicHttpUrl(u) && await hostResolvesPublic(u)

  if (!(await isUrlAllowed(url))) {
    if (whitelistOn) {
      const approvedList = (webFetchCfg?.allowedBaseUrls || []).join(', ') || 'none configured'
      return {
        isError: true,
        content: [{ type: 'text', text: `Access denied: "${url}" is not in the approved sources list.\nApproved domains: ${approvedList}` }],
      }
    }
    return {
      isError: true,
      content: [{ type: 'text', text: `Access denied: "${url}" is not a public http(s) address, or its hostname resolves to a private network address. Local and private network addresses cannot be fetched.` }],
    }
  }

  try {
    const text = await fetchPage(url, webFetchCfg?.maxFetchTokens ?? 2000, isUrlAllowed, { publicOnly: !whitelistOn })
    return { content: [{ type: 'text', text }] }
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Fetch error: ${err.message}` }] }
  }
}
