// =============================================================================
// npm run test:fast — test:security without the suites that download things
// =============================================================================
// Runs the commands of package.json's test:security in order, stopping at the
// first failure (as `&&` does), and leaves out SKIP: suites that spend their
// time on the network rather than on Nest. It reads the list from
// test:security every time, so there is no second list to fall out of step:
// a suite added there runs here too.
//
// Before a push, test:security is still the full run (see the targeted
// verification rule); CI runs everything, in parallel jobs.
//
// Run:  npm run test:fast
// =============================================================================

import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Left out of test:fast, each with why. Run them with test:security. */
export const SKIP = new Map([
  ['scripts/test-plugin-install-network.mjs', 'real npm and PyPI installs (~2 minutes of downloads)'],
])

const chain = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts['test:security']
const commands = chain.split('&&').map((c) => c.trim()).filter(Boolean)
const skipped = commands.filter((c) => [...SKIP.keys()].some((s) => c === `node ${s}`))
if (skipped.length !== SKIP.size) {
  console.error(`test:fast: a skipped suite is no longer in test:security: ${[...SKIP.keys()].join(', ')}`)
  process.exit(1)
}

const started = Date.now()
let ran = 0
for (const cmd of commands) {
  if (skipped.includes(cmd)) continue
  const r = spawnSync(cmd, { cwd: root, shell: true, stdio: 'inherit' })
  ran++
  if (r.status !== 0) {
    console.error(`\ntest:fast: FAILED at: ${cmd}`)
    process.exit(r.status ?? 1)
  }
}
console.log(`\ntest:fast: ${ran} commands passed in ${Math.round((Date.now() - started) / 1000)} s.`)
for (const [s, why] of SKIP) console.log(`  not run: ${s} (${why}); test:security and CI run it.`)
