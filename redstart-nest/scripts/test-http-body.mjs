// =============================================================================
// Gateway request bodies — bounded, decoded whole, and never fatal.
// =============================================================================
// The gateway is the one network-facing entry point for every browser, phone
// and CLI on the LAN, and it shares a process with the model supervisor. Three
// properties of reading a request body, all of which failed silently before:
//
//   1. A body over its limit is REFUSED, NOT BUFFERED. Before, `raw += chunk`
//      grew without bound, so a client decided the daemon's heap size.
//      Checked over a real socket, including that the 413 actually reaches
//      the client rather than the connection being torn down under it.
//
//   2. A MULTI-BYTE CHARACTER SPLIT ACROSS CHUNKS SURVIVES. Decoding each chunk
//      on its own turned it into U+FFFD, so long non-English chats reached the
//      model corrupted.
//
//   3. A ROUTE THAT THROWS COSTS ONE REQUEST, NOT THE DAEMON. An unhandled
//      rejection is fatal (crash-handler exits), so the gateway's last line of
//      defence must answer with a 500.
//
// Run:  node scripts/test-http-body.mjs
// =============================================================================

import * as http from 'node:http'
import {
  readBodyText, readJsonBody, sendBodyTooLarge, answerRouteFailure,
} from '../daemon/gateway/http-json.mjs'

const results = []

async function test(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}${detail ? `  (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, pass: false, detail: err.message })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

/** A server running `handler`, a POST helper that writes `chunks` one at a time. */
async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const post = (chunks) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/' }, (res) => {
      const parts = []
      res.on('data', c => parts.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString('utf8') }))
    })
    req.on('error', reject)
    ;(async () => {
      for (const c of chunks) {
        if (!req.write(c)) await new Promise(r => req.once('drain', r))
        await new Promise(r => setImmediate(r))
      }
      req.end()
    })()
  })
  try { return await fn(post) } finally {
    server.closeAllConnections?.()
    await new Promise(r => server.close(r))
  }
}

console.log('\n-- decoding --')

await test('🔍 a character split across two chunks arrives intact', async () => {
  const bytes = Buffer.from(JSON.stringify({ text: 'naïve café — 日本語 🙂' }))
  const at = bytes.indexOf(Buffer.from('日')) + 1 // inside a 3-byte character
  let got
  await withServer(async (req, res) => {
    got = await readJsonBody(req)
    res.end()
  }, post => post([bytes.subarray(0, at), bytes.subarray(at)]))
  assert(got?.text === 'naïve café — 日本語 🙂', `decoded as ${JSON.stringify(got?.text)}`)
  return 'no U+FFFD'
})

await test('an empty body reads as an empty object; malformed JSON as null', async () => {
  const seen = []
  await withServer(async (req, res) => { seen.push(await readJsonBody(req)); res.end() }, async post => {
    await post([])
    await post(['{not json'])
  })
  assert(JSON.stringify(seen[0]) === '{}', `empty body read as ${JSON.stringify(seen[0])}`)
  assert(seen[1] === null, 'malformed JSON was not null')
})

console.log('\n-- limits --')

await test('🔍 a body over the limit is refused, and the 413 reaches the client', async () => {
  const chunk = Buffer.alloc(64 * 1024, 'a')
  let read
  const res = await withServer(async (req, res) => {
    read = await readBodyText(req, 256 * 1024)
    if (read === null) return sendBodyTooLarge(res)
    res.end('accepted')
  }, post => post(Array.from({ length: 16 }, () => chunk))) // 1 MB against 256 KB
  assert(read === null, 'the oversized body was returned')
  assert(res.status === 413, `client saw ${res.status}`)
  return '413 delivered'
})

await test('a body exactly at the limit is accepted', async () => {
  const body = 'x'.repeat(1000)
  let read
  await withServer(async (req, res) => { read = await readBodyText(req, 1000); res.end() }, post => post([body]))
  assert(read === body, 'a body at the limit was refused')
})

console.log('\n-- failures --')

await test('🔍 a route that throws answers 500 instead of reaching the process', async () => {
  let unhandled = null
  const onUnhandled = (err) => { unhandled = err }
  process.on('unhandledRejection', onUnhandled)
  try {
    const res = await withServer((req, res) => {
      Promise.resolve()
        .then(async () => { await readJsonBody(req); throw new Error('route bug') })
        .catch(err => answerRouteFailure(res, err))
    }, post => post(['{}']))
    assert(res.status === 500, `client saw ${res.status}`)
    assert(!unhandled, 'the error escaped as an unhandled rejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
  return 'contained'
})

// ---------------------------------------------------------------------------

const failed = results.filter(r => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  console.log(`\n${failed.length} FAILED:`)
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
  process.exit(1)
}
