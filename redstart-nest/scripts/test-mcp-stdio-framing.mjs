// =============================================================================
// MCP stdio framing — whole characters, bounded lines.
// =============================================================================
// shared/mcp-stdio-process.mjs frames a plugin's stdout into newline-delimited
// JSON-RPC messages, in the same process that serves the model. Two properties:
//
//   1. A MULTI-BYTE CHARACTER SPLIT ACROSS PIPE READS ARRIVES WHOLE. Decoding
//      each chunk on its own turned it into U+FFFD, silently corrupting any
//      non-ASCII text in a tool result larger than one pipe read.
//
//   2. A LINE THAT NEVER ENDS IS DROPPED, NOT BUFFERED FOREVER — and the tail
//      that eventually arrives is not delivered as a message of its own, while
//      the next real message still is.
//
// The child is a real process writing to a real pipe, with pauses between
// writes so the reads land where the test means them to.
//
// Run:  node scripts/test-mcp-stdio-framing.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createStdioProcessManager } from '../../shared/mcp-stdio-process.mjs'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-mcp-framing-'))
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

/** Run a child whose body is `script`; resolve with every framed line once it exits. */
function framedLinesOf(script) {
  const file = path.join(tmpDir, `child-${results.length}.mjs`)
  fs.writeFileSync(file, script)
  return new Promise((resolve) => {
    const lines = []
    const manager = createStdioProcessManager({
      onMessage: (_id, line) => lines.push(line),
      onExit: () => resolve(lines),
      shouldRestart: () => false,
    })
    const r = manager.start('framing', { command: process.execPath, args: [file], shell: false })
    if (!r.ok) throw new Error(r.error)
  })
}

const pause = 'await new Promise(r => setTimeout(r, 150))'
const write = (expr) => `await new Promise(r => process.stdout.write(${expr}, r))`

await test('🔍 a character split across two pipe reads arrives whole', async () => {
  const lines = await framedLinesOf(`
    const bytes = Buffer.from(JSON.stringify({ text: '日本語 🙂' }) + '\\n')
    const at = bytes.indexOf(Buffer.from('本')) + 1
    ${write('bytes.subarray(0, at)')}
    ${pause}
    ${write('bytes.subarray(at)')}
  `)
  assert(lines.length === 1, `got ${lines.length} lines`)
  const text = JSON.parse(lines[0]).text
  assert(text === '日本語 🙂', `decoded as ${JSON.stringify(text)}`)
  return 'no U+FFFD'
})

await test('🔍 an endless line is dropped, its tail is not a message, and the next line arrives', async () => {
  const lines = await framedLinesOf(`
    ${write(`JSON.stringify({ before: true }) + '\\n'`)}
    const block = 'x'.repeat(4 * 1024 * 1024)
    for (let i = 0; i < 9; i++) { ${write('block')} }  // 36M chars, no newline
    ${pause}
    ${write(`'tail-of-the-long-line\\n' + JSON.stringify({ after: true }) + '\\n'`)}
  `)
  assert(lines.length === 2, `got ${lines.length} lines: ${lines.map(l => l.slice(0, 30)).join(' | ')}`)
  assert(JSON.parse(lines[0]).before && JSON.parse(lines[1]).after, 'the surrounding messages were not delivered')
  return 'dropped, framing recovered'
})

// ---------------------------------------------------------------------------

fs.rmSync(tmpDir, { recursive: true, force: true })

const failed = results.filter(r => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  console.log(`\n${failed.length} FAILED:`)
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
  process.exit(1)
}
