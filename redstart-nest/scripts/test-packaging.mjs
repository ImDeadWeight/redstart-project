// =============================================================================
// Packaging invariants: imports that escape the app root must be shipped
// =============================================================================
// Both apps' Node halves import modules that live OUTSIDE their own app root:
//
//   redstart-nest/daemon/*.mjs, bin/*.mjs        -> ../../shared/*.mjs
//   redstart-twig/desktop/{bin,daemon}/*.mjs     -> ../../../shared/*.mjs
//
// In a dev checkout that resolves fine, because the repo has the parent
// directories. Packaged, each app's tree is copied under resources/ by its
// stage-shell-bundle.mjs, and a specifier that climbs above it lands wherever
// the staging put (or did not put) the directory. The build still succeeds.
// The installer still installs. The app then dies at startup with
// ERR_MODULE_NOT_FOUND, which is exactly what shipped once under Electron.
//
// This test derives the escape depth from the source and checks the staging
// script writes that directory where the import will look.
//
// Reads only JSON and source text: no build.
//
// Run:  node scripts/test-packaging.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(__dirname, '..', '..')

const results = []

function test(name, fn) {
  try {
    const detail = fn()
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

const NEST = path.join(REPO, 'redstart-nest')
const STAGE_SRC = fs.readFileSync(path.join(NEST, 'scripts', 'stage-shell-bundle.mjs'), 'utf8')

function walk(dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      out.push(...walk(full))
    } else if (entry.name.endsWith('.mjs') || entry.name.endsWith('.js')) {
      out.push(full)
    }
  }
  return out
}

// Every static/dynamic relative import in a file, as raw specifiers.
function importSpecifiers(source) {
  const out = []
  const patterns = [
    /\bfrom\s+['"](\.[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) {
    let m
    while ((m = re.exec(source)) !== null) out.push(m[1])
  }
  return out
}

// How many directory levels above the app root does this specifier land?
// 0 or less means it stays inside the app (and therefore inside app.asar).
function escapeLevels(appRoot, fileAbs, specifier) {
  const fromDir = path.dirname(fileAbs)
  const target = path.resolve(fromDir, specifier)
  const rel = path.relative(appRoot, target)
  if (!rel.startsWith('..')) return 0
  // rel looks like `..\..\shared\x.mjs` — count the leading `..` segments.
  return rel.split(path.sep).filter((s) => s === '..').length
}

// The first path segment of the escaped target, e.g. `shared`.
function escapedTopLevel(appRoot, fileAbs, specifier) {
  const target = path.resolve(path.dirname(fileAbs), specifier)
  const rel = path.relative(appRoot, target)
  const parts = rel.split(path.sep).filter((s) => s !== '..')
  return parts[0] ?? null
}

console.log('\n-- imports that escape the app root are shipped --')

const TWIG = path.join(REPO, 'redstart-twig', 'desktop')
const TWIG_STAGE_SRC = fs.readFileSync(path.join(TWIG, 'scripts', 'stage-shell-bundle.mjs'), 'utf8')

// Twig: twigd runs from resources/app/twigd/{bin,daemon}, so an import
// escaping redstart-twig/desktop/ by two levels lands in resources/<top>.
{
  const escaping = []
  for (const dir of ['daemon', 'bin']) {
    for (const file of walk(path.join(TWIG, dir))) {
      for (const spec of importSpecifiers(fs.readFileSync(file, 'utf8'))) {
        const levels = escapeLevels(TWIG, file, spec)
        if (levels > 0) escaping.push({ file, spec, levels, top: escapedTopLevel(TWIG, file, spec) })
      }
    }
  }
  test('🔍 Redstart Twig: every escaping import is staged where twigd will look', () => {
    assert(escaping.length > 0, 'expected at least the ../../../shared imports')
    for (const { file, spec, levels, top } of escaping) {
      assert(levels === 2, `${path.relative(REPO, file)} imports ${spec}, escaping ${levels} levels; twigd is staged two below resources/`)
      assert(fs.existsSync(path.resolve(path.dirname(file), spec)), `${spec} does not exist`)
      assert(TWIG_STAGE_SRC.includes(`out('${top}')`), `${spec} lands in resources/${top}, which Twig's stage-shell-bundle.mjs never writes`)
    }
    assert(TWIG_STAGE_SRC.includes("out('app', 'twigd', 'bin')") && TWIG_STAGE_SRC.includes("out('app', 'twigd', 'daemon')"),
      'twigd must be staged at resources/app/twigd/{bin,daemon}, two levels below resources/')
    return `${escaping.length} escaping import(s)`
  })
}

// Nest: the daemon runs from resources/app, so an import escaping
// redstart-nest/ by one level lands in resources/<top>. stage-shell-bundle
// must copy exactly that directory there, or nestd dies at startup with
// ERR_MODULE_NOT_FOUND.
{
  const escaping = []
  for (const dir of ['daemon', 'bin']) {
    for (const file of walk(path.join(NEST, dir))) {
      for (const spec of importSpecifiers(fs.readFileSync(file, 'utf8'))) {
        const levels = escapeLevels(NEST, file, spec)
        if (levels > 0) escaping.push({ file, spec, levels, top: escapedTopLevel(NEST, file, spec) })
      }
    }
  }
  test('🔍 Redstart Nest: every escaping import is staged where the daemon will look', () => {
    assert(escaping.length > 0, 'expected at least the ../../../shared import')
    for (const { file, spec, levels, top } of escaping) {
      assert(levels === 1, `${path.relative(REPO, file)} imports ${spec}, escaping ${levels} levels; only resources/<dir> is staged`)
      assert(fs.existsSync(path.resolve(path.dirname(file), spec)), `${spec} does not exist`)
      assert(STAGE_SRC.includes(`out('${top}')`), `${spec} lands in resources/${top}, which stage-shell-bundle.mjs never writes`)
    }
    return `${escaping.length} escaping import(s)`
  })
}

console.log('\n-- the launcher title bar --')

// TopBar is the window's title bar in the Tauri shell (Windows: it carries the
// page-drawn buttons at full height; macOS: the traffic lights sit over it),
// and index.html draws the same bar before React has loaded. If the two
// heights differ the bar jumps the moment the app mounts.
test('🔍 the title bar is the same height in React and in index.html', () => {
  const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8')
  // Tailwind's h-12 is 3rem — 48px at the browser default root size.
  const ui = read('redstart-nest/src/launcher/components/ui.tsx')
  // A plain string or a template literal (TopBar's padding differs by platform).
  assert(/className=(?:"|\{`)[^"`]*\bh-12[ "`]/.test(ui), 'TopBar no longer uses h-12')
  const bootHeight = Number(/height:\s*(\d+)px/.exec(read('redstart-nest/index.html'))?.[1])
  assert(bootHeight === 48, `index.html's pre-mount bar is ${bootHeight}px but TopBar is h-12 (48px)`)
  return '48px, both ways'
})

console.log('\n-- what the daemon needs at runtime is staged --')

test('🔍 Nest stages its production dependencies from the lockfile, including the MCP server it spawns', () => {
  assert(/npm ci --omit=dev/.test(STAGE_SRC), 'stage-shell-bundle.mjs must install from package-lock.json with --omit=dev')
  const pkg = JSON.parse(fs.readFileSync(path.join(NEST, 'package.json'), 'utf8'))
  // The File System capability spawns it as a child process from a real path.
  assert(pkg.dependencies?.['@modelcontextprotocol/server-filesystem'], 'server-filesystem must be a production dependency or it is not staged')
  assert(!pkg.dependencies?.electron && !pkg.devDependencies?.electron, 'Nest no longer ships Electron')
  return 'npm ci --omit=dev'
})

test('🔍 Nest stages bin/ and the daemon tree, where the shell spawns nestd', () => {
  for (const d of ["out('app', 'bin')", "out('app', 'daemon')", "out('app', 'dist')"]) {
    assert(STAGE_SRC.includes(d), `stage-shell-bundle.mjs no longer writes ${d}`)
  }
  for (const f of ['nestd.mjs', 'shell-mode.mjs', 'stdout-guard.mjs', 'nest-dir.mjs']) {
    assert(fs.existsSync(path.join(NEST, 'bin', f)), `bin/${f} is missing`)
  }
})

// The agent loop core lives in shared/agent-core/, a SUBFOLDER of shared/.
// chat-ui bundles its own copy, but the daemon's task runtime (agent-runtime
// plan Phase 3) will import it from resources/shared/agent-core/. The
// escaping-import test above checks only the top-level folder name, so this
// pins that the shared/ copy recurses into subfolders.
test('🔍 Nest stages shared/ recursively, so shared/agent-core reaches resources/', () => {
  assert(/copyDir\(path\.join\(REPO, 'shared'\), out\('shared'\), \(p\) => p\.endsWith\('\.mjs'\)\)/.test(STAGE_SRC),
    "stage-shell-bundle.mjs no longer copies shared/*.mjs with copyDir")
  assert(/function copyDir[\s\S]{0,200}recursive: true[\s\S]{0,120}isDirectory\(\) \|\| filter\(src\)/.test(STAGE_SRC),
    'copyDir no longer recurses into directories the .mjs filter would reject')
  for (const f of ['loop.mjs', 'tool-calls.mjs', 'timings.mjs']) {
    assert(fs.existsSync(path.join(REPO, 'shared', 'agent-core', f)), `shared/agent-core/${f} is missing`)
  }
})

test('🔍 Nest stages the pinned Node runtime with its licence', () => {
  assert(/stagedBinaryPath\(process\.platform\)/.test(STAGE_SRC), 'the staged Node is not the one stage-node.mjs pinned')
  assert(STAGE_SRC.includes("out('node', 'LICENSE')"), "Node's LICENSE travels with the binary it covers")
})

console.log('\n-- the Tauri shell and its installer (daemon split T2/T3) --')

const SHELL = path.join(REPO, 'redstart-nest', 'shell')
const readShell = (rel) => fs.readFileSync(path.join(SHELL, rel), 'utf8')

test('🔍 the window-controls capability covers the admin origin and nothing but window chrome', () => {
  const cap = JSON.parse(readShell('capabilities/window-controls.json'))
  const ports = fs.readFileSync(path.join(REPO, 'redstart-nest', 'daemon', 'ports.mjs'), 'utf8')
  const adminPort = /ADMIN_PORT\s*=\s*(\d+)/.exec(ports)?.[1]
  assert(adminPort, 'could not read ADMIN_PORT from ports.mjs')
  assert(cap.remote?.urls?.includes(`http://127.0.0.1:${adminPort}/*`),
    `the capability's origin must be the admin listener (127.0.0.1:${adminPort}), or the page's window buttons stop working`)
  assert(cap.windows?.length === 1 && cap.windows[0] === 'main', 'granted to a window other than main')
  const bad = (cap.permissions ?? []).filter((p) => !/^core:(window|event):allow-/.test(p))
  assert(bad.length === 0, `the admin page must get window chrome only, not: ${bad.join(', ')}`)
  return `${cap.permissions.length} permissions`
})

test('🔍 the shell is the same app (identifier) at the same version, with an updater key', () => {
  const conf = JSON.parse(readShell('tauri.conf.json'))
  assert(conf.identifier === 'com.redstart.nest', `identifier ${conf.identifier}`)
  assert(conf.version === '../package.json', 'version must come from package.json, which the release job bumps')
  const pub = Buffer.from(conf.plugins?.updater?.pubkey ?? '', 'base64').toString('utf8')
  assert(pub.startsWith('untrusted comment: minisign public key'), 'plugins.updater.pubkey is not a minisign public key')
})

test('🔍 the installer ships the staged layout paths.rs reads, signed for the updater', () => {
  const b = JSON.parse(readShell('tauri.bundle.conf.json')).bundle
  assert(b.resources?.['bundle/resources/'] === 'resources/', 'bundle/resources/ must land at <resource_dir>/resources/')
  assert(b.createUpdaterArtifacts === true, 'no .sig, no update')
  assert(b.windows?.nsis?.installMode === 'currentUser', 'per-user, like the Electron install it replaces')
  assert(fs.existsSync(path.join(SHELL, b.windows.nsis.installerHooks)), 'installerHooks file missing')
  const paths = readShell('src/paths.rs')
  assert(paths.includes('.join("node").join(node_exe())') && paths.includes('.join("app").join("bin").join("nestd.mjs")'),
    'paths.rs no longer reads resources/node and resources/app/bin/nestd.mjs')
  const stage = fs.readFileSync(path.join(REPO, 'redstart-nest', 'scripts', 'stage-shell-bundle.mjs'), 'utf8')
  assert(stage.includes("out('node', win ? 'node.exe' : 'node')") && stage.includes("out('app', 'bin')"), 'stage-shell-bundle.mjs no longer writes that layout')
})

test('🔍 the bridge replaces the Electron install it updates from', () => {
  const hooks = readShell(JSON.parse(readShell('tauri.bundle.conf.json')).bundle.windows.nsis.installerHooks)
  // electron-builder's per-user uninstall key: a UUID v5 of the appId.
  assert(hooks.includes('09e3ae85-f70e-5de1-8268-af6ccbf16b9b'), 'the Electron uninstall key GUID is missing')
  assert(hooks.includes('_?='), 'without _?= the uninstaller returns at once and ExecWait does not wait')
  assert(hooks.includes('"electron.app.Redstart Nest"'), "Electron's login item would survive the bridge")
  assert(hooks.includes('--force-run'), "electron-updater's Restart to update would leave the app stopped")
})

console.log('\n-- Twig\'s Tauri shell and its installer --')

const TWIG_SHELL = path.join(TWIG, 'shell')
const readTwig = (rel) => fs.readFileSync(path.join(TWIG_SHELL, rel), 'utf8')

test('🔍 Twig: the same app at the same version, updated with the same key as Nest', () => {
  const conf = JSON.parse(readTwig('tauri.conf.json'))
  const nest = JSON.parse(readShell('tauri.conf.json'))
  assert(conf.identifier === 'com.redstart.twig', `identifier ${conf.identifier}`)
  assert(conf.version === '../package.json', 'version must come from package.json, which the release job bumps')
  assert(conf.mainBinaryName === 'Redstart Twig', 'the exe name taskbar pins point at')
  assert(conf.plugins?.updater?.pubkey === nest.plugins?.updater?.pubkey,
    'one signing secret signs both apps in CI; a different pubkey here means no Twig update ever verifies')
})

test('🔍 Twig: the installer ships the layout paths.rs reads, signed for the updater', () => {
  const b = JSON.parse(readTwig('tauri.bundle.conf.json')).bundle
  assert(b.resources?.['bundle/resources/'] === 'resources/', 'bundle/resources/ must land at <resource_dir>/resources/')
  assert(b.createUpdaterArtifacts === true, 'no .sig, no update')
  assert(b.windows?.nsis?.installMode === 'currentUser', 'per-user')
  assert(b.macOS?.signingIdentity === '-', 'macOS must be ad-hoc signed')
  const paths = readTwig('src/paths.rs')
  assert(paths.includes('.join("app").join("twigd").join("bin").join("twigd.mjs")') && paths.includes('resources.join("chat-ui")'),
    'paths.rs no longer reads resources/app/twigd/bin/twigd.mjs and resources/chat-ui')
  for (const d of ["out('node', win ? 'node.exe' : 'node')", "out('node', 'LICENSE')", "out('chat-ui')", "out('shared')"]) {
    assert(TWIG_STAGE_SRC.includes(d), `Twig's stage-shell-bundle.mjs no longer writes ${d}`)
  }
  assert(/adhocSignMachO\(BUNDLE_DIR\)/.test(TWIG_STAGE_SRC), 'Twig: staged Mach-O files (node) are not signed')
})

test('🔍 Twig: the installer replaces an Electron Twig instead of sitting beside it', () => {
  const hooks = readTwig(JSON.parse(readTwig('tauri.bundle.conf.json')).bundle.windows.nsis.installerHooks)
  // electron-builder's uninstall key: UUIDv5 of com.redstart.twig (the same
  // derivation gives Nest's known 09e3ae85-… for com.redstart.nest).
  assert(hooks.includes('347afa00-6d01-59bd-b1c4-8860b58f9de1'), 'the Electron Twig uninstall key GUID is missing')
  assert(hooks.includes('HKCU') && hooks.includes('HKLM'), 'Electron Twig could be per-user or all-users; both must be handled')
  assert(hooks.includes('_?='), 'without _?= the uninstaller returns at once and ExecWait does not wait')
})

test('🔍 Twig no longer ships Electron', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(TWIG, 'package.json'), 'utf8'))
  assert(!pkg.dependencies?.electron && !pkg.devDependencies?.electron && !pkg.devDependencies?.['electron-builder'], 'Electron is still a dependency')
  assert(!fs.existsSync(path.join(TWIG, 'electron')) && !fs.existsSync(path.join(TWIG, 'electron-builder.json')), 'the Electron tree is still there')
})

console.log('\n-- resources the daemon reaches for at runtime --')

// Each of these shipped broken once and failed nothing: the app starts fine
// without them and only degrades. They read stage-shell-bundle.mjs
// statically, so they hold in CI where deps/ and llama-cpp/ do
// not exist.

test('🔍 Nest stages elevate.exe, which firewall.mjs resolves from the resources dir', () => {
  assert(STAGE_SRC.includes("out('elevate.exe')"),
    'firewall.mjs looks for <resources>/elevate.exe to add inbound rules with UAC when no desktop shell is ' +
      'there to elevate itself (a headless nestd). It fails SOFT when the ' +
      'file is absent (logs a warning, skips the rule), so LAN mode would appear broken for no visible reason.')
  return 'staged'
})

test('🔍 the DLL filter is case-insensitive, or uppercase .DLL files are dropped', () => {
  assert(/\/\\\.dll\$\/i/.test(STAGE_SRC),
    'stage-shell-bundle.mjs must match DLLs case-insensitively: the VC++ redistributable ships VCOMP140.DLL in ' +
      'uppercase, llama-server is built with OPENMP=1 and links it, and a case-sensitive filter silently dropped it once.')
  return '/\\.dll$/i'
})

test("🔍 Nest's mac build stages llama-server and its dylibs where daemon.mjs looks", () => {
  // resolveBinary() checks <resources>/bin/<serverBinaryName()> and nothing
  // else when packaged.
  assert(/path\.basename\(p\) === 'llama-server'/.test(STAGE_SRC), 'no mac llama-server (no .exe) staged into bin/')
  assert(/\\\.dylib\$/.test(STAGE_SRC),
    'llama-server on macOS loads libllama/libggml*.dylib beside it; the executable alone dies with "Library not loaded"')
})

const macDylibs = await import('./bundle-mac-dylibs.mjs')

test('🔍 the mac dylib closure treats only macOS paths as system, so Homebrew paths get bundled', () => {
  // The prebuilt llama-server linked /opt/homebrew/opt/openssl@3/... and
  // SIGABRTed on the first tester's Mac, which had no Homebrew.
  const { isSystemPath, isRelativePath } = macDylibs
  for (const p of ['/usr/lib/libc++.1.dylib', '/System/Library/Frameworks/Metal.framework/Versions/A/Metal']) {
    assert(isSystemPath(p), `${p} should count as part of macOS`)
  }
  for (const p of ['/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib', '/usr/local/lib/libomp.dylib', '/Users/runner/work/lib/libllama.dylib']) {
    assert(!isSystemPath(p) && !isRelativePath(p), `${p} must be bundled, not trusted to exist on a user's Mac`)
  }
  assert(isRelativePath('@rpath/libllama.dylib') && isRelativePath('@loader_path/libssl.3.dylib'), '@rpath/@loader_path are bundle-relative')
})

test('🔍 otool -L parsing drops the dylib\'s own install name', () => {
  const out = [
    '/tmp/bin/libssl.3.dylib:',
    '\t@loader_path/libssl.3.dylib (compatibility version 3.0.0, current version 3.0.0)',
    '\t/opt/homebrew/Cellar/openssl@3/3.4.0/lib/libcrypto.3.dylib (compatibility version 3.0.0, current version 3.0.0)',
    '\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)',
  ].join('\n')
  const deps = macDylibs.parseOtoolL(out, '@loader_path/libssl.3.dylib')
  assert(deps.length === 2 && deps[0].endsWith('libcrypto.3.dylib') && deps[1] === '/usr/lib/libSystem.B.dylib',
    `got ${JSON.stringify(deps)}`)
})

test('🔍 the mac release job bundles and closure-checks dylibs before the smoke run', () => {
  const yml = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'release.yml'), 'utf8')
  const bundle = yml.indexOf('scripts/bundle-mac-dylibs.mjs "$bin/llama-server" "$bin"')
  const smoke = yml.indexOf('"$bin/llama-server" --version')
  assert(bundle !== -1, 'release.yml no longer runs bundle-mac-dylibs.mjs: a Homebrew-linked llama-server would ship again')
  assert(bundle < smoke, 'bundle-mac-dylibs.mjs must run before the --version smoke')
})

test("🔍 llama.cpp's planner (llama-fit-params) ships beside llama-server on every build", () => {
  // fit-probe.mjs looks for it next to the server binary. Missing, nothing
  // fails: launch profiles fall back to the header arithmetic, which errs
  // (Qwen4's n-gram table counted as memory) where the planner does not.
  const yml = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n')
  assert(/llama-fit-params\.exe llama-fit-params-impl\.dll/.test(yml), 'Windows: the planner and its -impl DLL are not extracted')
  assert(yml.includes('check-dll-closure.mjs "$bin/llama-fit-params.exe" "$bin" "$deps"'), 'Windows: the planner\'s DLL closure is not checked')
  assert(yml.includes('"$dl/llama-$LLAMA_TAG/llama-fit-params"'), 'macOS: the planner is not copied')
  assert(yml.includes('bundle-mac-dylibs.mjs "$bin/llama-fit-params" "$bin"'), 'macOS: the planner\'s dylibs are not closure-checked')
  assert(STAGE_SRC.includes('(llama-server|llama-fit-params)\\.exe$/i'), 'stage-shell-bundle.mjs drops llama-fit-params.exe')
  assert(STAGE_SRC.includes("path.basename(p) === 'llama-fit-params'"), 'stage-shell-bundle.mjs drops the mac llama-fit-params')
  const docker = fs.readFileSync(path.join(REPO, 'deploy', 'docker', 'Dockerfile'), 'utf8')
  assert(docker.includes('-name llama-fit-params') && docker.includes('test -x /llama/bin/llama-fit-params'), 'Docker: the planner is not copied and checked')
})

// ---------------------------------------------------------------------------
// The bundled Caddy (TLS plan C1)
// ---------------------------------------------------------------------------

const { CADDY_TAG, CADDY_ASSETS, stagedCaddyPath } = await import('./fetch-caddy.mjs')
const { caddyBinaryCandidates, caddyBinaryName } = await import('../daemon/caddy-server.mjs')
// LF-normalised: the checks below match line by line, and a Windows checkout
// with core.autocrlf=true has CRLF here while CI's has LF.
const readYml = (name) => fs.readFileSync(path.join(REPO, '.github', 'workflows', name), 'utf8').replace(/\r\n/g, '\n')
const CADDY_YML = readYml('caddy.yml')
const RELEASE_YML = readYml('release.yml')

test('🔍 the Caddy pin names the build caddy.yml publishes', () => {
  const v = /^  CADDY_VERSION: *(\S+)$/m.exec(CADDY_YML)?.[1]
  const n = /^  BUILD: *(\d+)$/m.exec(CADDY_YML)?.[1]
  assert(CADDY_TAG === `caddy-redstart-${v}-${n}`,
    `fetch-caddy.mjs pins ${CADDY_TAG} but caddy.yml builds caddy-redstart-${v}-${n}: bump both in one commit`)
  const targets = { 'win32-x64': 'windows-amd64.exe', 'darwin-arm64': 'darwin-arm64', 'linux-x64': 'linux-amd64' }
  for (const [key, suffix] of Object.entries(targets)) {
    const a = CADDY_ASSETS[key]
    assert(a && a.file === `${CADDY_TAG}-${suffix}`, `${key}: asset ${a?.file}`)
    assert(/^[0-9a-f]{64}$/.test(a.sha256), `${key}: sha256 must be 64 hex chars — copy it from the release's SHA256SUMS`)
    assert(a.notices?.file === `${a.file}.NOTICES.txt` && /^[0-9a-f]{64}$/.test(a.notices.sha256),
      `${key}: the binary's license notices must be pinned beside it (caddy-notices.mjs output)`)
  }
  return CADDY_TAG
})

test('🔍 Caddy is staged into resources/bin, where the packaged lookup looks, after re-checking its hash', () => {
  assert(/fetch-caddy\.mjs'\), '--check'\]/.test(STAGE_SRC), 'stage-shell-bundle.mjs must run fetch-caddy.mjs --check before copying')
  assert(/copyFileSync\(need\(stagedCaddyPath\(\)\), out\('bin', caddyName\)\)/.test(STAGE_SRC), 'Caddy is not copied into bin/')
  assert(/copyFileSync\(need\(STAGED_NOTICES\), out\('licenses', 'caddy-NOTICES\.txt'\)\)/.test(STAGE_SRC),
    "the Go modules' license notices are not shipped in licenses/")
  // ...and that is where the supervisor looks first in an install.
  for (const platform of ['win32', 'darwin']) {
    const first = caddyBinaryCandidates({ packaged: true, resourcesDir: 'RES', nestRoot: 'N', configDir: 'C', platform })[0]
    assert(first === path.join('RES', 'bin', caddyBinaryName(platform)), `${platform}: packaged lookup is ${first}`)
    assert(caddyBinaryName(platform) === path.basename(stagedCaddyPath(platform)), `${platform}: staged name differs from looked-up name`)
  }
  assert(/- name: Stage Caddy\n\s+if: matrix\.app == 'nest'[\s\S]{0,300}node scripts\/fetch-caddy\.mjs/.test(RELEASE_YML),
    'release.yml must fetch Caddy for the Nest builds')
})

test('🔍 every mac build is ad-hoc signed, or Apple Silicon calls it damaged', () => {
  // Nest (Tauri): every staged Mach-O is signed, and the .app ad-hoc.
  assert(/adhocSignMachO\(BUNDLE_DIR\)/.test(STAGE_SRC) && /'codesign'/.test(STAGE_SRC), 'Nest: staged Mach-O files are not signed')
  const mac = JSON.parse(fs.readFileSync(path.join(NEST, 'shell', 'tauri.bundle.conf.json'), 'utf8')).bundle.macOS
  assert(mac?.signingIdentity === '-', 'Nest: bundle.macOS.signingIdentity must be "-" (ad-hoc)')
  return 'Nest staged + ad-hoc (Twig: see its installer test)'
})

// ---------------------------------------------------------------------------
// The Docker image (deploy/docker/Dockerfile, Linux/Docker plan)
// ---------------------------------------------------------------------------

const DOCKERFILE = fs.readFileSync(path.join(REPO, 'deploy', 'docker', 'Dockerfile'), 'utf8').replace(/\r\n/g, '\n')

test('🔍 the Docker image pins the same llama.cpp as the installers, checksummed', () => {
  const tag = (src, re) => (src.match(re) || [])[1]
  const release = tag(RELEASE_YML, /^\s*LLAMA_TAG:\s*(b\d+)\s*$/m)
  const image = tag(DOCKERFILE, /^ARG LLAMA_TAG=(b\d+)\s*$/m)
  assert(release && image === release, `Dockerfile LLAMA_TAG ${image} != release.yml ${release}: the image would run a different engine than the installers`)
  // Every asset it downloads is followed by a 64-hex digest the build checks.
  const assets = DOCKERFILE.match(/"(?:cudart-)?llama-\$\{LLAMA_TAG\}-bin-[^"]+\.tar\.gz" [0-9a-f]{64}/g) || []
  assert(assets.length === 3, `expected 3 checksummed llama.cpp assets (cpu, cuda, cudart), found ${assets.length}`)
  assert(/sha256sum -c -/.test(DOCKERFILE), 'the downloads are not checked against their digests')
})

test('🔍 a release builds and attests both Docker images before it publishes', () => {
  const job = (RELEASE_YML.match(/\n  docker:\n[\s\S]*?(?=\n  [a-z][a-z-]*:\n)/) || [])[0] || ''
  assert(job, 'release.yml has no docker job')
  assert(/variant: \[cpu, cuda\]/.test(job), 'the docker job must build both variants')
  assert(/ref: refs\/tags\/\$\{\{ needs\.version\.outputs\.version \}\}/.test(job), 'the images must be built from the release tag, like the installers')
  assert(/file: deploy\/docker\/Dockerfile/.test(job) && /push: true/.test(job), 'the docker job must build deploy/docker/Dockerfile and push it')
  assert(/actions\/attest-build-provenance@/.test(job) && /attestations: write/.test(job), 'the pushed images must carry a provenance attestation')
  assert(/\n  release:\n[\s\S]*?needs: \[[^\]]*\bdocker\b/.test(RELEASE_YML), 'the release must wait for the images')
  // The compose files pull the moving variant tags the job pushes.
  for (const [file, tag] of [['compose.yml', 'cuda'], ['compose.cpu.yml', 'cpu']]) {
    const src = fs.readFileSync(path.join(REPO, 'deploy', 'docker', file), 'utf8')
    assert(src.includes(`image: ghcr.io/imdeadweight/redstart-nest:${tag}`), `${file} must pull :${tag}`)
  }
})

test('🔍 the Docker image runs nestd as a packaged build, never as root', () => {
  assert(/--resources", "\/opt\/redstart"/.test(DOCKERFILE) && /nestd\.mjs", "--dir", "\/data"/.test(DOCKERFILE),
    'the entrypoint must pass --dir /data and --resources /opt/redstart (the installers\' layout)')
  assert(/^USER redstart$/m.test(DOCKERFILE), 'the image must switch to the redstart user')
  // Only Caddy gets the low-port capability, never node.
  const caps = DOCKERFILE.match(/setcap cap_\S+ \S+/g) || []
  assert(caps.length === 1 && caps[0].endsWith(' /opt/redstart/bin/caddy'), `setcap must name Caddy only: ${caps.join(' | ')}`)
  // llama.cpp's CPU backend and Node 26 both need libraries a container base lacks.
  for (const lib of ['libgomp1', 'libatomic1']) assert(DOCKERFILE.includes(lib), `the runtime image is missing ${lib}`)
})

// redstart_info (redstart-info plan, piece 1) reads <daemon>/../product-docs
// and <daemon>/../../docs/configuration.md. Neither is code, so the
// escaping-import test above cannot see them: an installer without them has
// a tool that answers "the documentation is missing".
test('🔍 redstart_info\'s pages ship in the installers and the image, where the daemon looks', () => {
  const tool = fs.readFileSync(path.join(NEST, 'daemon', 'redstart-info-tool.mjs'), 'utf8')
  assert(tool.includes("path.join(here, '..', 'product-docs')") && tool.includes("path.join(here, '..', '..', 'docs')"),
    'redstart-info-tool.mjs moved its corpus; update the staging and this test with it')
  assert(STAGE_SRC.includes("copyDir(path.join(NEST, 'product-docs'), out('app', 'product-docs')"), 'stage-shell-bundle.mjs does not stage product-docs at app/product-docs')
  assert(STAGE_SRC.includes("out('docs', 'configuration.md')"), 'stage-shell-bundle.mjs does not stage docs/configuration.md at resources/docs')
  assert(/cp -r [^;]*redstart-nest\/product-docs[^;]* \/out\/app\//.test(DOCKERFILE), 'the Dockerfile does not copy product-docs into /out/app')
  assert(DOCKERFILE.includes('cp docs/configuration.md /out/docs/configuration.md'), 'the Dockerfile does not copy docs/configuration.md to /out/docs')
  const ignore = fs.readFileSync(path.join(REPO, '.dockerignore'), 'utf8').split(/\r?\n/)
  assert(ignore.includes('!docs/configuration.md') && ignore.indexOf('!docs/configuration.md') > ignore.indexOf('docs'),
    '.dockerignore excludes docs/ without re-including docs/configuration.md after it')
  const pages = fs.readdirSync(path.join(NEST, 'product-docs')).filter((f) => f.endsWith('.md'))
  assert(pages.length >= 8, `expected the product pages in redstart-nest/product-docs, found ${pages.length}`)
  return `${pages.length} pages + configuration.md`
})

// ---------------------------------------------------------------------------
// Twig for Android (twig-android plan, Phase 4)
// ---------------------------------------------------------------------------

const ANDROID = path.join(REPO, 'redstart-twig', 'android')
const androidJob = (RELEASE_YML.match(/\n  android:\n[\s\S]*?(?=\n  [a-z][a-z-]*:\n)/) || [])[0] || ''

test('🔍 Twig for Android: the same app and version as desktop Twig, with a versionCode that orders alphas', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ANDROID, 'package.json'), 'utf8'))
  const desktop = JSON.parse(fs.readFileSync(path.join(TWIG, 'package.json'), 'utf8'))
  assert(pkg.version === desktop.version, `Android is ${pkg.version}, desktop Twig ${desktop.version}: the release bump refuses to run`)
  const conf = JSON.parse(fs.readFileSync(path.join(ANDROID, 'shell', 'tauri.conf.json'), 'utf8'))
  assert(conf.identifier === 'com.redstart.twig' && conf.version === '../package.json', 'tauri.conf.json identity changed')
  // Run, not imported: a test may read another app's files, not import its code.
  const out = execFileSync(process.execPath, [path.join(ANDROID, 'scripts', 'version-code.mjs'), '--check'], { encoding: 'utf8' })
  return out.trim()
})

test('🔍 the release bump moves the Android version and its versionCode with the others', () => {
  const bump = (RELEASE_YML.match(/- name: Compute and apply the next -alpha\.N[\s\S]*?(?=\n      - name:)/) || [])[0] || ''
  assert(bump.includes('npm version "$next" --no-git-tag-version --prefix redstart-twig/android'), 'the bump does not move redstart-twig/android/package.json')
  assert(bump.indexOf('scripts/version-code.mjs') > bump.indexOf('--prefix redstart-twig/android'), 'version-code.mjs must run after the Android version moves')
  assert(/\[ "\$nest" != "\$android" \]/.test(bump), 'the bump must refuse to run when Android is out of step')
})

test('🔍 a release builds a signed arm64 APK from the tag, and the key never stays on the runner', () => {
  assert(androidJob, 'release.yml has no android job')
  assert(/ref: refs\/tags\/\$\{\{ needs\.version\.outputs\.version \}\}/.test(androidJob), 'the APK must be built from the release tag')
  for (const s of ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS']) {
    assert(androidJob.includes(`secrets.${s}`), `the android job does not read ${s}`)
  }
  assert(/if \[ -z "\$KEYSTORE_BASE64" \]/.test(androidJob), 'a missing key must fail the job, not ship an unsigned APK')
  assert(/apk\/universal\/release\/app-universal-release\.apk/.test(androidJob) && /apksigner" verify/.test(androidJob),
    'the job must take the signed APK (not *-unsigned.apk) and verify its signature')
  assert(/if: always\(\)\n\s+run: rm -f "\$RUNNER_TEMP\/twig-release\.jks" [^\n]*keystore\.properties/.test(androidJob), 'the key must be removed even when the build fails')
  assert(/name: twig-Android/.test(androidJob), 'the artifact must match the release job\'s {nest,twig}-* pattern')
  assert(/\n  release:\n[\s\S]*?needs: \[[^\]]*\bandroid\b/.test(RELEASE_YML), 'the release must wait for the APK')
  const pkg = JSON.parse(fs.readFileSync(path.join(ANDROID, 'package.json'), 'utf8'))
  assert(/tauri android build --apk --target aarch64/.test(pkg.scripts.build) && !pkg.scripts.build.includes('--debug'), 'npm run build must build the release APK for arm64')
})

test('🔍 the release signing config is read from a gitignored file, and cleartext stays allowed for TLS-off Nests', () => {
  const gen = path.join(ANDROID, 'shell', 'gen', 'android')
  const ignore = fs.readFileSync(path.join(gen, '.gitignore'), 'utf8').split(/\r?\n/)
  assert(ignore.includes('keystore.properties'), 'gen/android/.gitignore must ignore keystore.properties')
  const gradle = fs.readFileSync(path.join(gen, 'app', 'build.gradle.kts'), 'utf8')
  assert(gradle.includes('rootProject.file("keystore.properties")') && /signingConfigs\.findByName\("release"\)/.test(gradle),
    'build.gradle.kts must sign release builds from keystore.properties')
  assert(/defaultConfig \{[\s\S]*?manifestPlaceholders\["usesCleartextTraffic"\] = "true"/.test(gradle),
    'release builds must allow cleartext: discovery falls back to http://<LAN IP> when TLS is off')
})

test('🔍 the APK is signed for the in-app updater with the desktop key, bound to its version (Phase 5)', () => {
  assert(/TAURI_SIGNING_PRIVATE_KEY: \$\{\{ secrets\.TAURI_SIGNING_PRIVATE_KEY \}\}/.test(androidJob), 'the android job does not read the updater key')
  assert(/npx tauri signer sign --app-version "\$VERSION" "\$apk"/.test(androidJob),
    'the APK must be minisign-signed with --app-version: update.rs refuses a signature without the version')
  assert(/make-shell-manifests\.mjs android "\$VERSION" "\$apk" "release\/\$VERSION"/.test(androidJob), 'the job must write the twig-android-latest fragment')
  assert(/release\/\$\{\{ needs\.version\.outputs\.version \}\}\/twig-android-latest\.\*\.json/.test(androidJob), 'the fragment must be uploaded for the release job to merge')
  const rs = fs.readFileSync(path.join(ANDROID, 'shell', 'src', 'update.rs'), 'utf8')
  const key = (rs.match(/pub const PUBLIC_KEY: &str = "([^"]+)"/) || [])[1]
  const desktop = JSON.parse(fs.readFileSync(path.join(TWIG, 'shell', 'tauri.conf.json'), 'utf8'))
  assert(key && key === desktop.plugins?.updater?.pubkey, 'update.rs PUBLIC_KEY differs from desktop Twig\'s: no Android update would ever verify')
  assert(/pub const MANIFEST: &str = "twig-android-latest\.json"/.test(rs), 'update.rs must look for twig-android-latest.json')
})

// ---------------------------------------------------------------------------
// Windows code signing (Azure Artifact Signing, tooling/win-sign.mjs)
// ---------------------------------------------------------------------------

const winSign = await import('../../tooling/win-sign.mjs')
const buildJob = (RELEASE_YML.match(/\n  build:\n[\s\S]*?(?=\n  [a-z][a-z-]*:\n)/) || [])[0] || ''

test('🔍 the Windows build jobs can sign: the release environment, an OIDC token, a pinned dlib', () => {
  assert(buildJob, 'release.yml has no build job')
  assert(/\n    environment: release\n/.test(buildJob), 'the build job must run in the `release` environment: the federated credential trusts only that subject')
  assert(/\n    permissions:\n      contents: read\n      id-token: write\n/.test(buildJob), 'the build job needs id-token: write, or no OIDC token can be requested')
  assert(/ARTIFACT_SIGNING_DLIB_SHA256: [0-9a-f]{64}\n/.test(RELEASE_YML), 'the dlib package must be pinned by sha256')
  assert(/sha256sum -c -[\s\S]*?7z x -y "\$t\/client\.nupkg"/.test(buildJob), 'the dlib must be checked against its pin before it is unpacked')
  for (const v of ['REDSTART_SIGN_DLIB', 'REDSTART_SIGN_METADATA', 'REDSTART_TAURI_SIGN_CONFIG', 'AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_FEDERATED_TOKEN_FILE']) {
    assert(buildJob.includes(`echo "${v}=`), `the signing setup does not export ${v}`)
  }
  assert(!/AZURE_CLIENT_SECRET|secrets\.AZURE/.test(RELEASE_YML), 'signing must stay password-free (federated credential), not a client secret')
})

test('🔍 both Windows installers sign their resources, sign through Tauri, and are checked before publishing', () => {
  for (const [name, tool] of [['Twig', '../../tooling'], ['Nest', '../tooling']]) {
    const step = (buildJob.match(new RegExp(`- name: Build installer \\(${name}, Tauri\\)[\\s\\S]*?(?=\\n      - name:|\\n      - uses:)`)) || [])[0] || ''
    assert(step, `no ${name} build step`)
    const stage = step.indexOf('node scripts/stage-shell-bundle.mjs')
    const tree = step.indexOf(`node ${tool}/win-sign.mjs --tree shell/bundle/resources`)
    const build = step.indexOf('--config "$REDSTART_TAURI_SIGN_CONFIG" --bundles nsis')
    const verify = step.indexOf(`node ${tool}/win-sign.mjs --verify "$(ls $b/nsis/*-setup.exe)"`)
    const manifest = step.indexOf('windows "$VERSION"')
    assert(stage !== -1 && tree > stage, `${name}: the staged resources must be signed after staging`)
    assert(build > tree, `${name}: tauri build must take the signing config, after the resources are signed`)
    assert(verify > build && manifest > verify, `${name}: the installer's signature must be verified before its manifest is written`)
  }
})

test('🔍 win-sign: SHA-256 with an RFC 3161 timestamp, the newest SDK signtool, only real PE files', () => {
  const args = winSign.signArgs('D.dll', 'm.json', ['a.exe'])
  assert(args.join(' ') === 'sign /v /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 /dlib D.dll /dmdf m.json a.exe', `unexpected signtool args: ${args.join(' ')}`)
  assert(winSign.pickSdkVersion(['10.0.19041.0', '10.0.26100.0', '10.0.22621.0', 'x64']) === '10.0.26100.0', 'must pick the newest SDK')
  assert(winSign.pickSdkVersion([]) === null, 'no SDK must be null')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'win-sign-'))
  try {
    fs.mkdirSync(path.join(tmp, 'bin'))
    fs.writeFileSync(path.join(tmp, 'a.exe'), 'MZ....')
    fs.writeFileSync(path.join(tmp, 'bin', 'b.DLL'), 'MZ....')
    fs.writeFileSync(path.join(tmp, 'bin', 'c.node'), 'MZ....')
    fs.writeFileSync(path.join(tmp, 'notes.txt'), 'MZ....')
    fs.writeFileSync(path.join(tmp, 'bin', 'fake.dll'), 'not a PE')
    const found = winSign.findSignable(tmp).map((f) => path.relative(tmp, f).replace(/\\/g, '/'))
    assert(JSON.stringify(found) === JSON.stringify(['a.exe', 'bin/b.DLL', 'bin/c.node']), `found ${JSON.stringify(found)}`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  const conf = winSign.tauriSignConfig('C:/node.exe', 'C:/repo/tooling/win-sign.mjs')
  assert(JSON.stringify(conf.bundle.windows.signCommand) === JSON.stringify({ cmd: 'C:/node.exe', args: ['C:/repo/tooling/win-sign.mjs', '%1'] }), 'signCommand must run this script on %1')
})

test('🔍 local builds stay unsigned: no committed Tauri config carries a signCommand', () => {
  for (const conf of ['redstart-nest/shell/tauri.conf.json', 'redstart-nest/shell/tauri.bundle.conf.json',
    'redstart-twig/desktop/shell/tauri.conf.json', 'redstart-twig/desktop/shell/tauri.bundle.conf.json']) {
    const json = JSON.parse(fs.readFileSync(path.join(REPO, conf), 'utf8'))
    assert(!json.bundle?.windows?.signCommand && !json.bundle?.windows?.certificateThumbprint, `${conf} signs: a local build without Azure credentials would fail`)
  }
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  console.log(`\n${failed.length} FAILED:`)
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
  process.exit(1)
}
