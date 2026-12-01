// =============================================================================
// CI parity — every local security suite must also gate merges.
// =============================================================================
// `npm run test:security` and .github/workflows/ci.yml list the suites
// independently, so they drift: a suite added to the npm script but not to the
// workflow still passes locally while silently not gating a single pull
// request. That had already happened to six suites before this check existed.
//
// Run:  node scripts/test-ci-parity.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(here, '..')
const workflow = path.join(repoRoot, '..', '.github', 'workflows', 'ci.yml')

const results = []

function test(name, fn) {
  try {
    const detail = fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}${detail ? `  (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, pass: false })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
const testSecurity = pkg.scripts?.['test:security'] ?? ''

// Suites the npm script runs, in the two forms it uses them.
const scriptSuites = new Set(
  [...testSecurity.matchAll(/node (scripts\/[\w.-]+\.mjs)/g)].map(m => m[1])
)
const scriptRunsChatUiVitest = /npm --prefix \.\.\/chat-ui run test:security/.test(testSecurity)

console.log('\n-- test:security vs .github/workflows/ci.yml --')

test('the CI workflow exists where this check expects it', () => {
  assert(fs.existsSync(workflow), `no workflow at ${workflow}`)
})

const ci = fs.existsSync(workflow) ? fs.readFileSync(workflow, 'utf8') : ''
// CI steps that prepare for the suites rather than being one. Listed by name,
// so a real suite cannot hide here by accident.
const CI_SETUP_SCRIPTS = new Set([
  'scripts/fetch-caddy.mjs', // the pinned Caddy that test-caddy-config.mjs validates against
])
const ciSuites = new Set(
  [...ci.matchAll(/node (scripts\/[\w.-]+\.mjs)/g)].map(m => m[1]).filter(s => !CI_SETUP_SCRIPTS.has(s))
)

test('🔍 every suite in test:security is also a step in CI', () => {
  assert(scriptSuites.size > 0, 'parsed no suites out of test:security — has the script format changed?')
  const missing = [...scriptSuites].filter(s => !ciSuites.has(s)).sort()
  assert(
    missing.length === 0,
    `these run locally but do NOT gate pull requests — add a step to ci.yml: ${missing.join(', ')}`
  )
  return `${scriptSuites.size} suites`
})

test('every suite CI runs is also in test:security (so it runs before a push)', () => {
  const missing = [...ciSuites].filter(s => !scriptSuites.has(s)).sort()
  assert(
    missing.length === 0,
    `CI runs suites that test:security does not — add them to package.json: ${missing.join(', ')}`
  )
})

test('🔍 every referenced suite file actually exists', () => {
  const broken = [...new Set([...scriptSuites, ...ciSuites])]
    .filter(s => !fs.existsSync(path.join(repoRoot, s)))
    .sort()
  assert(broken.length === 0, `referenced but missing: ${broken.join(', ')}`)
})

test('the chat-ui vitest security project runs in both places', () => {
  assert(scriptRunsChatUiVitest, 'test:security no longer runs the chat-ui vitest suite')
  assert(
    /npm --prefix \.\.\/chat-ui run test:security/.test(ci),
    'CI no longer runs the chat-ui vitest security suite'
  )
})

test('every scripts/test-*.mjs file is wired into test:security', () => {
  // A suite nobody runs is a suite nobody maintains.
  const onDisk = fs
    .readdirSync(path.join(repoRoot, 'scripts'))
    .filter(f => f.startsWith('test-') && f.endsWith('.mjs'))
    .map(f => `scripts/${f}`)
  const orphans = onDisk.filter(s => !scriptSuites.has(s)).sort()
  assert(orphans.length === 0, `test files that nothing runs: ${orphans.join(', ')}`)
  return `${onDisk.length} files`
})

// The suites run as several CI jobs in parallel (2026-11-30). Two new ways to
// go wrong: a suite listed in two jobs (it runs twice, and a later move edits
// one copy), and a suite in a job without the setup it needs.
const jobBlocks = (() => {
  const jobsAt = ci.search(/^jobs:\s*$/m)
  if (jobsAt < 0) return {}
  const out = {}
  const heads = [...ci.slice(jobsAt).matchAll(/^ {2}([\w-]+):\s*$/gm)].map(m => ({ id: m[1], at: jobsAt + m.index }))
  heads.forEach((h, i) => { out[h.id] = ci.slice(h.at, heads[i + 1]?.at ?? ci.length) })
  return out
})()
const suitesIn = (text) => [...text.matchAll(/node (scripts\/[\w.-]+\.mjs)/g)].map(m => m[1]).filter(s => !CI_SETUP_SCRIPTS.has(s))

test('🔍 every suite is a step in exactly one CI job', () => {
  const where = new Map()
  for (const [id, text] of Object.entries(jobBlocks)) {
    for (const s of suitesIn(text)) where.set(s, [...(where.get(s) ?? []), id])
  }
  const twice = [...where].filter(([, ids]) => ids.length > 1).map(([s, ids]) => `${s} (${ids.join(', ')})`)
  assert(twice.length === 0, `listed more than once: ${twice.join('; ')}`)
  return `${Object.keys(jobBlocks).length} jobs`
})

test('a job that runs the Caddy suites fetches the pinned Caddy first', () => {
  for (const [id, text] of Object.entries(jobBlocks)) {
    const runsCaddy = suitesIn(text).some(s => /test-caddy-/.test(s))
    if (!runsCaddy) continue
    const fetchAt = text.indexOf('scripts/fetch-caddy.mjs')
    const firstCaddy = text.search(/scripts\/test-caddy-/)
    assert(fetchAt >= 0 && fetchAt < firstCaddy, `job "${id}" runs a Caddy suite without fetching Caddy before it`)
  }
})

// 2026-11-30: PR #68 named two jobs `Security: network, …` and `chat-ui: …`
// unquoted. YAML reads "key: value" there as a nested mapping, the whole file
// is invalid, and GitHub ran none of CI's jobs (only CodeQL, a separate
// workflow) until it was found by eye. Every check above reads the file as
// text, so they all passed. No YAML parser is a dependency, so this is the
// rule for that one mistake: a plain scalar may not contain ": ".
test('🔍 no unquoted name, run or other plain value in the workflow contains ": " (invalid YAML)', () => {
  const bad = []
  fs.readFileSync(workflow, 'utf8').split(/\r?\n/).forEach((line, i) => {
    if (/^\s*#/.test(line)) return
    const m = /^\s*(?:- )?[A-Za-z_][\w-]*: (.*)$/.exec(line)
    if (!m) return
    const value = m[1].replace(/\s+#.*$/, '')
    if (/^["'|>[{&*!]/.test(value) || value.startsWith('${{')) return
    if (/: /.test(value)) bad.push(`line ${i + 1}: ${line.trim()}`)
  })
  assert(bad.length === 0, `quote these values:\n        ${bad.join('\n        ')}`)
})

const passed = results.filter(r => r.pass).length
console.log(`\n${passed}/${results.length} passed`)
process.exit(passed === results.length ? 0 : 1)
