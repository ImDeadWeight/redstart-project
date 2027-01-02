// =============================================================================
// Dependency audit — every npm and Cargo lockfile in the repo.
// =============================================================================
// Fails on a high or critical npm advisory, or any RustSec vulnerability, that
// is not in ACCEPTED below. Run by .github/workflows/dependency-audit.yml (when
// a lockfile changes, and weekly), and by hand:
//
//   node tooling/audit-deps.mjs            npm only
//   node tooling/audit-deps.mjs --cargo    npm and Cargo (needs cargo-audit)
//
// Reads lockfiles only, so nothing has to be installed. Dev dependencies count:
// chat-ui lists everything it bundles as one.
// =============================================================================

import { exec } from 'node:child_process'
import { existsSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NPM = ['redstart-nest', 'chat-ui', 'redstart-twig/desktop', 'redstart-twig/android', 'infra/name-service']
const CARGO = ['redstart-nest/shell', 'redstart-twig/desktop/shell', 'redstart-twig/android/shell']

/**
 * What is known and left, with why. `advisory` accepts one; `package` accepts
 * all of a package's, for tools that never ship and never read foreign input.
 * Remove an entry when its fix lands: an entry that matches nothing is printed.
 */
const ACCEPTED = [
  { dir: 'redstart-nest', package: 'tar', why: 'Build-time only, under license-checker; it unpacks nothing here.' },
  { dir: 'infra/name-service', package: 'ws', why: 'Under wrangler, the local dev and deploy tool; the newest wrangler still pins it.' },
  { dir: 'chat-ui', advisory: 'GHSA-3r8g-jcqq-3p5j', why: 'SvelteKit remote functions: a static, hash-routed app has no SvelteKit server. The fix is SvelteKit 3.' },
]

/** Run a command for its JSON. Both audits exit non-zero when they find something. */
function json(command, cwd) {
  return new Promise((resolve, reject) => {
    exec(command, { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      try { resolve(JSON.parse(stdout)) } catch { reject(new Error(`${command} in ${cwd}: ${(stderr || err?.message || 'no output').slice(0, 400)}`)) }
    })
  })
}

async function auditNpm(dir) {
  const report = await json('npm audit --package-lock-only --json', path.join(REPO, dir))
  // An npm error is JSON too, and must not read as "nothing found".
  if (!report.vulnerabilities) throw new Error(`npm audit in ${dir}: ${report.message || report.error?.summary || 'no report'}`)
  return Object.values(report.vulnerabilities).flatMap((v) => v.via
    .filter((a) => a.url && /^(high|critical)$/.test(a.severity))
    .map((a) => ({ dir, package: v.name, advisory: a.url.split('/').pop(), title: a.title })))
}

async function auditCargo(dir) {
  const report = await json('cargo audit --json', path.join(REPO, dir))
  if (!report.vulnerabilities) throw new Error(`cargo audit in ${dir}: no report`)
  return report.vulnerabilities.list.map((v) => ({ dir, package: v.package.name, advisory: v.advisory.id, title: v.advisory.title }))
}

for (const dir of [...NPM, ...CARGO]) {
  if (!existsSync(path.join(REPO, dir))) throw new Error(`${dir} has moved: update tooling/audit-deps.mjs`)
}

const jobs = [...NPM.map(auditNpm), ...(process.argv.includes('--cargo') ? CARGO.map(auditCargo) : [])]
const found = (await Promise.all(jobs)).flat()
const covers = (a, f) => a.dir === f.dir && (a.advisory ? a.advisory === f.advisory : a.package === f.package)
const open = found.filter((f) => !ACCEPTED.some((a) => covers(a, f)))

for (const a of ACCEPTED) {
  const n = found.filter((f) => covers(a, f)).length
  console.log(n ? `accepted  ${a.dir}: ${a.advisory ?? a.package} (${n}). ${a.why}` : `STALE     ${a.dir}: ${a.advisory ?? a.package} matches nothing now; remove it from ACCEPTED.`)
}
for (const f of open) console.log(`OPEN      ${f.dir}: ${f.package} ${f.advisory} ${f.title}`)
console.log(open.length ? `\n${open.length} open advisories` : '\nNo open advisories')
process.exit(open.length ? 1 : 0)
