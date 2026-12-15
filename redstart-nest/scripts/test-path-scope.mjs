// =============================================================================
// Unit tests for daemon/path-scope.mjs — the shared containment check
// used by every file-based MCP capability provider.
// =============================================================================
// Pure Node, no Electron dependency (path-scope.mjs imports only fs/path).
// Same tiny harness style as scripts/test-auth.mjs.
//
// Run:  node scripts/test-path-scope.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { resolveWithinRoot, tryResolveWithinRoot } from '../daemon/path-scope.mjs'

// ---------------------------------------------------------------------------
// Harness (mirrors scripts/test-auth.mjs)
// ---------------------------------------------------------------------------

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

function expectThrow(fn, why) {
  try { fn() } catch { return }
  throw new Error(`expected throw: ${why}`)
}

// ---------------------------------------------------------------------------
// Fixture: root dir with a file, a subdir, and a sibling "outside" dir
// ---------------------------------------------------------------------------

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-path-scope-'))
const root = path.join(base, 'root')
const outside = path.join(base, 'outside')
fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
fs.mkdirSync(outside, { recursive: true })
fs.writeFileSync(path.join(root, 'a.txt'), 'a')
fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'b')
fs.writeFileSync(path.join(outside, 'secret.txt'), 's')

console.log('\n--- resolveWithinRoot: containment ---')

await test('relative path inside root resolves', () => {
  const p = resolveWithinRoot(root, 'a.txt')
  if (!fs.existsSync(p)) throw new Error(`resolved to missing file: ${p}`)
})

await test('nested relative path resolves', () => {
  resolveWithinRoot(root, path.join('sub', 'b.txt'))
})

await test('nonexistent target inside root is allowed (write case)', () => {
  const p = resolveWithinRoot(root, path.join('sub', 'new-report.docx'))
  if (!p.startsWith(fs.realpathSync.native(root))) throw new Error('escaped')
})

await test('root itself ("." ) resolves', () => {
  resolveWithinRoot(root, '.')
})

await test('absolute path inside root is accepted', () => {
  resolveWithinRoot(root, path.join(root, 'a.txt'))
})

await test('"../" traversal is rejected', () => {
  expectThrow(() => resolveWithinRoot(root, path.join('..', 'outside', 'secret.txt')), '.. escape')
})

await test('deep "../.." traversal is rejected', () => {
  expectThrow(() => resolveWithinRoot(root, 'sub/../../outside/secret.txt'), 'nested .. escape')
})

await test('absolute path outside root is rejected', () => {
  expectThrow(() => resolveWithinRoot(root, path.join(outside, 'secret.txt')), 'absolute escape')
})

await test('prefix-sibling dir is rejected (root vs root-extra)', () => {
  // Guards against naive startsWith(root) without a trailing separator:
  // "…/root-extra" starts with "…/root" as a string but is NOT inside it.
  const sibling = root + '-extra'
  fs.mkdirSync(sibling, { recursive: true })
  expectThrow(() => resolveWithinRoot(root, sibling), 'prefix-sibling escape')
})

await test('NUL byte in path is rejected', () => {
  expectThrow(() => resolveWithinRoot(root, 'a\0.txt'), 'NUL byte')
})

await test('non-string path is rejected', () => {
  expectThrow(() => resolveWithinRoot(root, 42), 'non-string')
})

await test('missing root throws a config error', () => {
  expectThrow(() => resolveWithinRoot(path.join(base, 'does-not-exist'), 'a.txt'), 'missing root')
})

await test('null root throws a config error', () => {
  expectThrow(() => resolveWithinRoot(null, 'a.txt'), 'null root')
})

if (process.platform === 'win32') {
  console.log('\n--- win32 specifics ---')

  await test('other-drive path is rejected', () => {
    // Any drive letter other than the temp dir's own.
    const drive = root[0].toLowerCase() === 'c' ? 'D:' : 'C:'
    expectThrow(() => resolveWithinRoot(root, `${drive}\\Windows\\system.ini`), 'other drive')
  })

  await test('case-differing path inside root is accepted', () => {
    resolveWithinRoot(root, 'A.TXT') // NTFS is case-insensitive; must not false-reject
  })
}

console.log('\n--- symlink escape (junction) ---')

// A junction inside the root pointing outside it — the exact hole a lexical
// resolve()+startsWith() check does not catch. Junctions need no privileges
// on Windows; on POSIX use a plain symlink.
const linkPath = path.join(root, 'link-out')
let linkMade = false
try {
  fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  linkMade = true
} catch (err) {
  console.log(`  (skipping symlink tests — could not create link: ${err.message})`)
}

if (linkMade) {
  await test('path through an inside->outside symlink is rejected', () => {
    expectThrow(() => resolveWithinRoot(root, path.join('link-out', 'secret.txt')), 'symlink escape')
  })

  await test('nonexistent file under the escaping symlink is still rejected', () => {
    expectThrow(() => resolveWithinRoot(root, path.join('link-out', 'new.txt')), 'symlink escape, missing leaf')
  })
}

console.log('\n--- dangling symlinks (the target does not exist yet) ---')

// A link to a file that does not exist is an entry existsSync calls absent.
// Judged by its parent, root/dangling looked inside, and a write through it
// created the file OUTSIDE the root. Each case: the link is made, and if the
// platform refuses (a file symlink on Windows without Developer Mode), skipped.
function tryLink(target, at, type) {
  try { fs.symlinkSync(target, at, type); return true } catch (err) {
    console.log(`  (skipping: could not create ${path.basename(at)}: ${err.message})`)
    return false
  }
}
const outsideNew = path.join(outside, 'created-through-link.txt')

if (tryLink(outsideNew, path.join(root, 'dangling'), 'file')) {
  await test('🔒 a dangling link to a missing file outside the root is rejected', () => {
    expectThrow(() => resolveWithinRoot(root, 'dangling'), 'dangling link escape')
    if (tryResolveWithinRoot(root, 'dangling') !== null) throw new Error('tryResolveWithinRoot did not return null')
  })
  await test('🔒 ...and nothing is created outside through it', () => {
    let p = null
    try { p = resolveWithinRoot(root, 'dangling') } catch { /* refused: nothing to write */ }
    if (p) fs.writeFileSync(p, 'escaped')
    if (fs.existsSync(outsideNew)) throw new Error(`a file was created outside the root: ${outsideNew}`)
  })
  await test('🔒 a dangling link in a subfolder is rejected too', () => {
    fs.symlinkSync(path.join(outside, 'other-new.txt'), path.join(root, 'sub', 'dangling2'), 'file')
    expectThrow(() => resolveWithinRoot(root, path.join('sub', 'dangling2')), 'nested dangling link')
  })
}

if (tryLink(path.join(outside, 'no-such-dir'), path.join(root, 'dangling-dir'), process.platform === 'win32' ? 'junction' : 'dir')) {
  await test('🔒 a path under a dangling directory link is rejected', () => {
    expectThrow(() => resolveWithinRoot(root, path.join('dangling-dir', 'x.txt')), 'under a dangling dir link')
  })
}

if (tryLink(path.join(root, 'loop-b'), path.join(root, 'loop-a'), 'file') && tryLink(path.join(root, 'loop-a'), path.join(root, 'loop-b'), 'file')) {
  await test('🔒 a symlink cycle is rejected, not thrown as a raw ELOOP', () => {
    if (tryResolveWithinRoot(root, 'loop-a') !== null) throw new Error('cycle resolved')
  })
}

await test('a missing file under a real folder is still allowed (the write case)', () => {
  const p = resolveWithinRoot(root, path.join('sub', 'not-yet', 'new.txt'))
  if (p !== path.join(fs.realpathSync.native(root), 'sub', 'not-yet', 'new.txt')) throw new Error(p)
})

console.log('\n--- tryResolveWithinRoot ---')

await test('returns the path on success', () => {
  if (tryResolveWithinRoot(root, 'a.txt') === null) throw new Error('unexpected null')
})

await test('returns null on escape instead of throwing', () => {
  if (tryResolveWithinRoot(root, '../outside/secret.txt') !== null) throw new Error('expected null')
})

await test('still throws on missing root (config error, not model input)', () => {
  expectThrow(() => tryResolveWithinRoot(path.join(base, 'nope'), 'a.txt'), 'config error passthrough')
})

// ---------------------------------------------------------------------------
// Property fuzz — the containment invariant under many random adversarial
// inputs. For ANY input string, resolveWithinRoot must resolve to a path inside
// the root or reject it; it must never yield a path outside the root. This
// complements the hand-picked cases above by covering combinations (mixed
// separators, encodings, drive letters, unicode, repeated traversal) no one
// enumerated. Deterministic RNG so a breach reproduces from the printed seed.
// ---------------------------------------------------------------------------

console.log('\n--- resolveWithinRoot: property fuzz ---')

await test('🔍 fuzz: no random input ever resolves outside the root', () => {
  const realRoot = fs.realpathSync.native(root)
  const TOKENS = ['..', '.', 'sub', 'outside', 'a.txt', 'secret.txt', '/', '\\', 'C:', 'C:\\', '~',
    '%2e%2e', '%2f', '....//', ' ', 'café', '日本', '..%2f', 'sub/..', 'link-out', 'foo.txt', '']
  const SEPS = ['/', '\\', '', path.sep]

  // Small seeded LCG (deterministic, reproducible).
  const SEED = 0x9e3779b9
  let state = SEED
  const rnd = () => (state = (state * 1664525 + 1013904223) >>> 0) / 0x100000000
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)]

  const N = 3000
  let contained = 0, rejected = 0
  for (let i = 0; i < N; i++) {
    const n = 1 + Math.floor(rnd() * 8)
    let p = ''
    for (let j = 0; j < n; j++) p += pick(TOKENS) + (j < n - 1 ? pick(SEPS) : '')

    let out
    try {
      out = tryResolveWithinRoot(root, p)
    } catch (err) {
      // Only genuine config errors (missing/invalid root) may throw here; the
      // root is valid, so any throw is a bug in the guard.
      throw new Error(`unexpected throw for input ${JSON.stringify(p)}: ${err.message}`)
    }
    if (out === null) { rejected++; continue }

    // Containment == string prefix under the root, mirroring resolveWithinRoot's
    // own comparable() check (case-insensitive on win32). Using path.relative is
    // unreliable here: a contained path that happens to contain a literal "C:"
    // segment makes relative()/isAbsolute() mis-parse it as drive-absolute.
    const norm = (s) => process.platform === 'win32' ? s.toLowerCase() : s
    const r = norm(realRoot)
    const o = norm(out)
    const inside = o === r || o.startsWith(r + path.sep)
    if (!inside) {
      throw new Error(`CONTAINMENT BREACH (seed ${SEED}, iter ${i}): input=${JSON.stringify(p)} -> ${out}`)
    }
    contained++
  }
  return `${N} inputs: ${contained} contained, ${rejected} rejected, 0 escaped`
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

fs.rmSync(base, { recursive: true, force: true })

const failed = results.filter(r => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) process.exit(1)
