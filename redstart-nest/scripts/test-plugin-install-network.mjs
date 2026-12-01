// =============================================================================
// daemon/plugin-install.mjs against the real registries: pinned npm installs,
// and PyPI installs through uv (task T15, Phase 7).
// =============================================================================
// Split out of test-plugin-install.mjs on 2026-11-30: these tests download
// real packages and took ~2 minutes of CI's security job. They run as a CI job
// of their own, in parallel, and test:fast leaves them out; test:security
// still runs them.
//
// Each part skips cleanly, with a printed notice, when its registry is
// unreachable (and the PyPI part when uv is missing), so an outage of
// npmjs.org or pypi.org does not fail the suite.
//
// Run:  node scripts/test-plugin-install-network.mjs
// =============================================================================
import { registerElectronStub } from './electron-stub-hooks.mjs'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-plugin-install-test-'))
process.env.REDSTART_TEST_USERDATA_DIR = tmpDir

registerElectronStub()

// Explicit, main-thread trigger for the stub's platform-paths.mjs initialization.
// module.register() hooks run in a separate worker thread, so a side effect
// inside auth-test-loader.mjs itself can't reach this thread's copy of
// platform-paths.mjs -- only an ordinary import, resolved here in the main
// thread, can. Needed because production code no longer imports 'electron'
// at all in several modules this suite exercises, so nothing else would
// trigger the stub's initPaths() call.
await import('./electron-stub.mjs')

const install = await import('../daemon/plugin-install.mjs')
const registry = await import('../daemon/plugin-registry.mjs')

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(__dirname, 'fixtures', 'fake-mcp-server.mjs')

// ---------------------------------------------------------------------------
// Harness (mirrors scripts/test-plugin-registry.mjs / test-plugin-client.mjs)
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

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`test itself timed out waiting on: ${label}`)), ms)),
  ])
}

async function isNpmRegistryReachable() {
  try {
    const res = await fetch('https://registry.npmjs.org/', { signal: AbortSignal.timeout(3000) })
    return res.ok
  } catch {
    return false
  }
}

async function isPypiReachable() {
  try {
    const res = await fetch('https://pypi.org/simple/', { signal: AbortSignal.timeout(3000) })
    return res.ok
  } catch {
    return false
  }
}

const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-plugin-install-logs-'))

// ---------------------------------------------------------------------------
// Network-dependent: real installs
// ---------------------------------------------------------------------------

const online = await isNpmRegistryReachable()

if (!online) {
  console.log('\n-- network-dependent install tests SKIPPED: registry.npmjs.org unreachable --')
} else {
  console.log('\n-- real npm installs (network) --')

  await test('installing @modelcontextprotocol/server-memory at a pinned version succeeds with an entry point on disk', async () => {
    const result = await withTimeout(
      install.installNpmPackage({ id: 'realinstall', packageName: '@modelcontextprotocol/server-memory', version: '2026.7.4' }),
      120000, 'installNpmPackage server-memory',
    )
    assert(result.ok, `install failed: ${result.reason} ${result.detail ?? ''}`)
    assert(fs.existsSync(result.args[0]), `resolved entry point does not exist: ${result.args[0]}`)
    assert(result.command === process.execPath, 'command should be our own execPath, not a shim')
    fs.rmSync(result.dir, { recursive: true, force: true })
    return `entry: ${result.args[0]}`
  })

  await test('an npm constraint pins a transitive dependency below what the package\'s own range resolves', async () => {
    // server-memory declares @modelcontextprotocol/sdk ^1.29.0; unconstrained,
    // that resolves to the newest 1.x. The override must hold it at 1.29.0.
    const result = await withTimeout(
      install.installNpmPackage({
        id: 'constrainednpm', packageName: '@modelcontextprotocol/server-memory', version: '2026.7.4',
        constraints: ['@modelcontextprotocol/sdk@1.29.0'],
      }),
      120000, 'installNpmPackage constrained',
    )
    assert(result.ok, `install failed: ${result.reason} ${result.detail ?? ''}`)
    const lock = JSON.parse(fs.readFileSync(path.join(result.dir, 'package-lock.json'), 'utf8'))
    const sdk = lock.packages?.['node_modules/@modelcontextprotocol/sdk']?.version
    assert(sdk === '1.29.0', `expected sdk 1.29.0 under the override, got ${sdk}`)
    fs.rmSync(result.dir, { recursive: true, force: true })
    return `sdk ${sdk}`
  })

  await test('a nonexistent package returns reason: package-not-found', async () => {
    const result = await withTimeout(
      install.installNpmPackage({ id: 'nopkgtest', packageName: 'redstart-definitely-does-not-exist-xyz-123', version: '1.0.0' }),
      60000, 'installNpmPackage nonexistent package',
    )
    assert(result.ok === false, 'a nonexistent package was accepted')
    assert(result.reason === 'package-not-found', `expected "package-not-found", got "${result.reason}": ${result.detail ?? ''}`)
    return result.reason
  })

  await test('a real package at a nonexistent version returns reason: version-not-found', async () => {
    const result = await withTimeout(
      install.installNpmPackage({ id: 'noversiontest', packageName: '@modelcontextprotocol/server-memory', version: '999.999.999' }),
      60000, 'installNpmPackage nonexistent version',
    )
    assert(result.ok === false, 'a nonexistent version was accepted')
    assert(result.reason === 'version-not-found', `expected "version-not-found", got "${result.reason}": ${result.detail ?? ''}`)
    return result.reason
  })

  await test('aborting mid-install leaves no directory behind', async () => {
    const controller = new AbortController()
    const promise = install.installNpmPackage({
      id: 'aborttest',
      packageName: '@modelcontextprotocol/server-memory',
      version: '2026.7.4',
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 50)
    const result = await withTimeout(promise, 60000, 'installNpmPackage aborted')
    assert(result.ok === false, 'an aborted install reported success')
    assert(result.reason === 'cancelled', `expected "cancelled", got "${result.reason}"`)
    assert(!fs.existsSync(path.join(install.pluginsRoot(), 'aborttest')), 'the partial install directory was left behind')
    return 'no directory left behind'
  })
}

// ---------------------------------------------------------------------------
// Phase 7, network-dependent: real pypi installs via uv
// ---------------------------------------------------------------------------
//
// Skips cleanly, same posture as the npm section above, on EITHER of two
// absences: uv not on this machine, or pypi.org unreachable. This is also
// the closest thing to an automated AC7 check — a genuinely missing runtime
// must produce install.INSTALL_REASON.uvMissing, not a generic failure.

const { detectUv } = await import('../daemon/plugin-runtimes.mjs')
const uv = await detectUv()

if (!uv.ok) {
  console.log(`\n-- Phase 7 pypi install tests SKIPPED: uv not found on this machine (${uv.reason}) --`)
} else {
  const pypiOnline = await isPypiReachable()
  if (!pypiOnline) {
    console.log('\n-- Phase 7 pypi install tests SKIPPED: pypi.org unreachable --')
  } else {
    console.log(`\n-- real pypi installs via uv ${uv.version} (network) --`)

    await test('installing cowsay==6.1 succeeds with a real, directly-executable entry point', async () => {
      const result = await withTimeout(
        install.installPypiPackage({ id: 'realpypiinstall', identifier: 'cowsay', version: '6.1' }),
        120000, 'installPypiPackage cowsay',
      )
      assert(result.ok, `install failed: ${result.reason} ${result.detail ?? ''}`)
      assert(fs.existsSync(result.command), `resolved entry point does not exist: ${result.command}`)
      assert(result.args.length === 0, 'a uv-installed console-script shim needs no args — the shim itself is the entry point')
      assert(result.resolvedVersion === '6.1', `expected resolvedVersion "6.1" (parsed from uv's own "+ cowsay==6.1" line), got "${result.resolvedVersion}"`)
      fs.rmSync(result.dir, { recursive: true, force: true })
      return `entry: ${result.command}`
    })

    await test('a pypi constraint pins a dependency below what the package\'s own range resolves', async () => {
      // markdown-it-py 3.0.0 declares mdurl~=0.1; unconstrained, that resolves
      // to the newest 0.1.x. The constraints file must hold it at 0.1.0.
      const result = await withTimeout(
        install.installPypiPackage({ id: 'constrainedpypi', identifier: 'markdown-it-py', version: '3.0.0', constraints: ['mdurl==0.1.0'] }),
        120000, 'installPypiPackage constrained',
      )
      assert(result.ok, `install failed: ${result.reason} ${result.detail ?? ''}`)
      const found = fs.readdirSync(result.dir, { recursive: true }).map(String).filter((p) => /mdurl-[^\\/]+\.dist-info$/.test(p))
      assert(found.length === 1 && found[0].endsWith('mdurl-0.1.0.dist-info'), `expected mdurl 0.1.0 under the constraint, found ${JSON.stringify(found)}`)
      fs.rmSync(result.dir, { recursive: true, force: true })
      return path.basename(found[0])
    })

    await test('a nonexistent pypi package returns reason: package-not-found', async () => {
      const result = await withTimeout(
        install.installPypiPackage({ id: 'nopypitest', identifier: 'redstart-definitely-does-not-exist-xyz-123', version: '1.0.0' }),
        60000, 'installPypiPackage nonexistent package',
      )
      assert(result.ok === false, 'a nonexistent package was accepted')
      assert(result.reason === 'package-not-found', `expected "package-not-found", got "${result.reason}": ${result.detail ?? ''}`)
      return result.reason
    })

    await test('a real pypi package at a nonexistent version returns reason: version-not-found', async () => {
      const result = await withTimeout(
        install.installPypiPackage({ id: 'noverpypitest', identifier: 'cowsay', version: '999.999.999' }),
        60000, 'installPypiPackage nonexistent version',
      )
      assert(result.ok === false, 'a nonexistent version was accepted')
      assert(result.reason === 'version-not-found', `expected "version-not-found", got "${result.reason}": ${result.detail ?? ''}`)
      return result.reason
    })

    await test('aborting a pypi install mid-flight leaves no directory behind', async () => {
      const controller = new AbortController()
      const promise = install.installPypiPackage({
        id: 'abortpypitest', identifier: 'cowsay', version: '6.1', signal: controller.signal,
      })
      setTimeout(() => controller.abort(), 50)
      const result = await withTimeout(promise, 60000, 'installPypiPackage aborted')
      assert(result.ok === false, 'an aborted install reported success')
      assert(result.reason === 'cancelled', `expected "cancelled", got "${result.reason}"`)
      assert(!fs.existsSync(path.join(install.pluginsRoot(), 'abortpypitest')), 'the partial install directory was left behind')
      return 'no directory left behind'
    })
  }
}

// ---------------------------------------------------------------------------

fs.rmSync(tmpDir, { recursive: true, force: true })
fs.rmSync(logDir, { recursive: true, force: true })

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  console.log(`\n${failed.length} FAILED:`)
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
  process.exit(1)
}
