// =============================================================================
// web_fetch SSRF guard — the model must not be able to reach the local network.
// =============================================================================
// With the whitelist ON, web_fetch is confined to approved domains and that is
// the primary control. With it OFF the tool may fetch any PUBLIC http(s) URL —
// and "public" has to mean the address as well as the name.
//
// Two halves, tested separately:
//
//   1. The literal check — what the URL SAYS. Rejects loopback, RFC1918,
//      link-local, .local names, IPv6 loopback/ULA, and non-http schemes.
//      Hermetic: no DNS, no network.
//
//   2. The resolution check — what the hostname RESOLVES to. A public name
//      pointed at 192.168.x.x walks straight past half 1, and needs no
//      attacker-controlled DNS to do it, just a hostile or careless record.
//      Needs real DNS, so those cases self-skip when offline.
//
// The range table itself (isPrivateAddress) is exported and driven directly,
// because both halves share it and a disagreement between them would be a hole.
//
// Run:  node scripts/test-web-fetch-ssrf.mjs
// =============================================================================

import { registerElectronStub } from './electron-stub-hooks.mjs'
import * as dns from 'node:dns/promises'
import * as http from 'node:http'
import * as zlib from 'node:zlib'

registerElectronStub()

const webFetch = await import('../daemon/web-fetch-tool.mjs')
const { isPrivateAddress, callTool, publicOnlyLookup, fetchPage } = webFetch
const { nodeFetch } = await import('../daemon/node-fetch-transport.mjs')

// Whitelist OFF — the posture this suite exists to test. With it on, the
// approved-domain list is the control and these URLs never get near a socket.
const OPEN_CONFIG = {
  webFetch: {
    enabled: true,
    whitelistEnabled: false,
    allowedBaseUrls: [],
    activeTools: [],
    maxFetchTokens: 500,
  },
}

const results = []

async function test(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, pass: true, detail })
    console.log(`  ok  - ${name}${detail ? `  (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, pass: false, detail: err.message })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

const denied = (result) =>
  result?.isError === true && /Access denied/i.test(result.content?.[0]?.text ?? '')

async function fetchUrl(url) {
  return callTool('web_fetch', { url }, OPEN_CONFIG, { account: null })
}

// ---------------------------------------------------------------------------
// 1. The shared range table
// ---------------------------------------------------------------------------

console.log('\n-- private address ranges (shared by both halves of the guard) --')

await test('🔍 every private / loopback / link-local range is recognised', () => {
  const mustBePrivate = [
    '127.0.0.1', '127.1.2.3',        // loopback
    '10.0.0.1', '10.255.255.255',    // RFC1918 /8
    '172.16.0.1', '172.31.255.255',  // RFC1918 /12
    '192.168.0.1', '192.168.1.1',    // RFC1918 /16
    '169.254.1.1',                   // link-local / APIPA
    '0.0.0.0',                       // "this host"
    '::1',                           // IPv6 loopback
    'fe80::1',                       // IPv6 link-local
    'fc00::1', 'fd12:3456::1',       // IPv6 unique-local
    '::ffff:192.168.0.1',            // IPv4-mapped IPv6
    // The spellings the URL parser produces, judged by their bytes: before
    // this, each of these reached loopback or the LAN.
    '[::ffff:7f00:1]',               // ::ffff:127.0.0.1 as new URL() writes it
    '::ffff:c0a8:101',               // ::ffff:192.168.1.1, hex
    '::ffff:a9fe:a9fe',              // ::ffff:169.254.169.254 (cloud metadata)
    '::', '[::]',                    // unspecified: connects to this host
    '0:0:0:0:0:0:0:1',               // ::1 written out
    '::127.0.0.1', '::7f00:1',       // IPv4-compatible (deprecated)
    '64:ff9b::7f00:1', '64:ff9b::10.0.0.1', // NAT64 of a private v4
    '64:ff9b:1::1',                  // local-use NAT64
    '2002:7f00:1::',                 // 6to4 of 127.0.0.1
    '2002:c0a8:101::1',              // 6to4 of 192.168.1.1
    'fec0::1',                       // site-local (deprecated)
    'ff02::1',                       // multicast
    'fe80::1%eth0',                  // link-local with a zone
    'FE80::1', 'FD00::1',            // upper case
    '100.64.0.1', '100.127.255.255', // CGNAT 100.64/10 (Tailscale)
    '192.0.0.1',                     // IETF protocol assignments
    '198.18.0.1', '198.19.255.255',  // benchmarking
    '224.0.0.1', '239.255.255.250',  // multicast (SSDP)
    '240.0.0.1', '255.255.255.255',  // reserved, broadcast
  ]
  for (const addr of mustBePrivate) {
    assert(isPrivateAddress(addr), `${addr} was NOT classified private`)
  }
  return `${mustBePrivate.length} addresses`
})

await test('public addresses are not swept up by the ranges', () => {
  const mustBePublic = [
    '8.8.8.8', '1.1.1.1',
    '172.15.0.1', '172.32.0.1',  // just outside the /12
    '192.169.0.1', '191.168.0.1', // near-misses on the /16
    '11.0.0.1',
    '2606:4700::1111',            // public IPv6
    '::ffff:808:808',             // ::ffff:8.8.8.8, mapped public
    '64:ff9b::808:808',           // NAT64 of 8.8.8.8
    '2002:808:808::1',            // 6to4 of 8.8.8.8
    '100.63.255.255', '100.128.0.1', // either side of 100.64/10
    '198.17.0.1', '198.20.0.1',   // either side of 198.18/15
    '192.0.1.1',                  // beside 192.0.0/24
    '223.255.255.255',            // last unicast /8
    '2001:4860:4860::8888',       // Google public DNS v6
  ]
  for (const addr of mustBePublic) {
    assert(!isPrivateAddress(addr), `${addr} was wrongly classified private`)
  }
  return `${mustBePublic.length} addresses`
})

// ---------------------------------------------------------------------------
// 2. Literal hostnames — hermetic
// ---------------------------------------------------------------------------

console.log('\n-- literal hostnames (no DNS involved) --')

await test('🔍 loopback and private literals are refused', async () => {
  const targets = [
    'http://127.0.0.1:19080/v1/chat/completions', // the gateway itself
    'http://127.0.0.1:19081/health',              // llama-server
    'http://localhost:19082/sse',                 // the MCP transport
    'http://192.168.1.1/',                        // a router admin page
    'http://10.0.0.5/',
    'http://172.16.0.1/',
    'http://169.254.169.254/latest/meta-data/',   // cloud metadata endpoint
    'http://[::1]:19080/',
    'http://redstart.local:19080/',
    // IPv6 spellings of loopback and private space (the URL parser rewrites
    // the first to [::ffff:7f00:1], which a text check missed).
    'http://[::ffff:127.0.0.1]:19080/',
    'http://[::ffff:7f00:1]:19080/',
    'http://[::]:19080/',
    'http://[0:0:0:0:0:0:0:1]:19080/',
    'http://[64:ff9b::7f00:1]/',
    'http://[2002:c0a8:101::]/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://100.100.100.100/',                    // a Tailscale peer
    'http://2130706433:19080/',                   // 127.0.0.1 as one decimal number
    'http://0x7f.1/',                             // 127.0.0.1, hex shorthand
  ]
  for (const url of targets) {
    assert(denied(await fetchUrl(url)), `NOT refused: ${url}`)
  }
  return `${targets.length} targets refused`
})

await test('non-http(s) schemes are refused', async () => {
  for (const url of ['file:///C:/Windows/win.ini', 'ftp://example.com/x', 'gopher://example.com/']) {
    assert(denied(await fetchUrl(url)), `NOT refused: ${url}`)
  }
  return 'file/ftp/gopher'
})

// ---------------------------------------------------------------------------
// 2b. Rebinding — the address the socket itself uses. Hermetic: a local server
// and a resolver that answers what a rebound record would.
// ---------------------------------------------------------------------------

console.log('\n-- the socket refuses a name that turned private after the check --')

{
  let hits = 0
  const page = '<html><body><p>secret admin page</p></body></html>'
  const server = http.createServer((req, res) => {
    hits++
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' })
    res.end(zlib.gzipSync(page))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://rebind.example:${server.address().port}/`
  const answers = (...addresses) => (_host, _options, cb) => cb(null, addresses.map((address) => ({ address, family: 4 })))
  // The policy check passed (true): only the socket is left to refuse.
  const fetchWith = (lookup) => fetchPage(url, 500, async () => true, { fetchImpl: (u, init) => nodeFetch(u, { ...init, lookup }) })

  await test('control: with an unguarded lookup the same name does reach the local server', async () => {
    const text = await fetchWith(answers('127.0.0.1'))
    assert(hits === 1 && /secret admin page/.test(text), `hits ${hits}: ${text}`)
    return 'and a gzip body is unpacked'
  })

  await test('🔍 a name that now resolves to loopback never gets a connection', async () => {
    hits = 0
    for (const addresses of [['127.0.0.1'], ['93.184.216.34', '127.0.0.1'], []]) {
      let err = null
      try { await fetchWith(publicOnlyLookup(answers(...addresses))) } catch (e) { err = e }
      assert(/private address/.test(err?.message ?? ''), `${addresses}: ${err?.message ?? 'no error'}`)
    }
    assert(hits === 0, 'a request reached the local server')
  })

  await test('a public answer is passed on in the shape the socket asked for', async () => {
    const lookup = publicOnlyLookup(answers('93.184.216.34'))
    const all = await new Promise((r) => lookup('x', { all: true }, (...a) => r(a)))
    const one = await new Promise((r) => lookup('x', {}, (...a) => r(a)))
    assert(JSON.stringify([all, one]) === JSON.stringify([[null, [{ address: '93.184.216.34', family: 4 }]], [null, '93.184.216.34', 4]]), JSON.stringify([all, one]))
  })
  server.closeAllConnections()
  server.close()
}

// ---------------------------------------------------------------------------
// 3. Resolution — needs real DNS, self-skips offline
//
// sslip.io answers any <ip>.sslip.io with that IP, which is the cleanest way to
// get a genuinely PUBLIC hostname that resolves into private space — exactly
// the shape the literal check cannot see.
// ---------------------------------------------------------------------------

console.log('\n-- hostnames that resolve into private space --')

let dnsAvailable = false
try {
  const probe = await dns.lookup('127.0.0.1.sslip.io', { all: true })
  dnsAvailable = probe.some(r => r.address === '127.0.0.1')
} catch {
  dnsAvailable = false
}

if (!dnsAvailable) {
  console.log('  ..  - skipped: no internet DNS, or sslip.io did not resolve as expected')
} else {
  await test('🔍 a PUBLIC hostname resolving to loopback is refused', async () => {
    const result = await fetchUrl('http://127.0.0.1.sslip.io/')
    assert(denied(result), `not refused — got: ${result?.content?.[0]?.text?.slice(0, 120)}`)
    return 'literal check passes it, resolution check catches it'
  })

  await test('🔍 a PUBLIC hostname resolving into RFC1918 is refused', async () => {
    const result = await fetchUrl('http://192.168.0.1.sslip.io/')
    assert(denied(result), `not refused — got: ${result?.content?.[0]?.text?.slice(0, 120)}`)
    return '192.168.0.1 via public DNS'
  })

  await test('a hostname that does not resolve is refused, not attempted', async () => {
    const result = await fetchUrl('http://this-name-should-not-exist-redstart-test.invalid/')
    assert(denied(result), 'an unresolvable host should fail as policy, not as a network error')
    return 'fails closed'
  })
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const failed = results.filter(r => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  console.log(`\n${failed.length} FAILED:`)
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
  process.exit(1)
}
