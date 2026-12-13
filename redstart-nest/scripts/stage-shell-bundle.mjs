#!/usr/bin/env node
// =============================================================================
// Stage what the Tauri installer ships beside the shell (daemon split T3)
// =============================================================================
// Windows and macOS (Apple Silicon). Mac-specific: node is `node`, bin/ holds
// llama-server + its dylibs, there is no elevate.exe, and every Mach-O is
// ad-hoc signed (Apple Silicon runs nothing unsigned).
//
// Builds shell/bundle/resources/ (gitignored), the layout shell/src/paths.rs
// resolves at <resource_dir>/resources. It is Electron's old `resources/`,
// so the daemon's own lookups (resources/bin, resources/chat-ui,
// resources/elevate.exe, ../../../shared) work unchanged:
//
//   node/node.exe, node/LICENSE      the pinned Node 26 (tooling/stage-node.mjs)
//   app/bin, app/daemon       nestd and the daemon
//   app/dist                         the launcher the admin listener serves
//   app/product-docs                 the pages redstart_info reads
//   docs/configuration.md            the one docs/ page it reads too, at the
//                                    same ../../docs from app/daemon as in
//                                    a checkout (redstart-info-tool.mjs)
//   app/node_modules                 production dependencies only (npm ci)
//   shared/*.mjs                     ../../../shared from app/daemon
//   chat-ui/                         the chat UI llama-server serves
//   bin/                             llama-server + the DLLs it loads,
//                                    and caddy(.exe) (scripts/fetch-caddy.mjs)
//   elevate.exe                      firewall rules with UAC (headless nestd)
//   LICENSE.txt (the repo's LICENSE), THIRD-PARTY-NOTICES.md,
//   TRADEMARKS.md, licenses/
//
// Run after the builds it copies from: `npm run build:chat`, `vite build`,
// `npm run license:gen`, `node ../tooling/stage-node.mjs`, and the llama-server
// staging the release workflow does. Anything missing is an error. An
// installer that silently lacks llama-server is the failure test-packaging
// exists to stop.
//
//   node scripts/stage-shell-bundle.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as path from 'node:path'
import { execFileSync, execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { stagedBinaryPath, STAGE_DIR } from '../../tooling/stage-node.mjs'
import { stagedCaddyPath, STAGED_NOTICES } from './fetch-caddy.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const NEST = path.join(here, '..')
const REPO = path.join(NEST, '..')
export const BUNDLE_DIR = path.join(NEST, 'shell', 'bundle', 'resources')

function need(p) {
  if (!fs.existsSync(p)) throw new Error(`Missing build input: ${path.relative(REPO, p)}`)
  return p
}

function copyDir(from, to, filter = () => true) {
  fs.cpSync(need(from), to, { recursive: true, filter: (src) => fs.statSync(src).isDirectory() || filter(src) })
}

const MACHO_MAGIC = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca])
function isMachO(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(4)
    return fs.readSync(fd, head, 0, 4, 0) === 4 && MACHO_MAGIC.has(head.readUInt32BE(0))
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * macOS: every Mach-O in the staged tree gets an ad-hoc signature of its own,
 * as mac-adhoc-sign.cjs did for the Electron build. Apple Silicon refuses to
 * run an unsigned executable or load an unsigned dylib, and signing the .app
 * (Tauri's signingIdentity "-") does not sign loose files in Resources.
 */
function adhocSignMachO(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) adhocSignMachO(full)
    else if (isMachO(full)) execFileSync('codesign', ['--force', '--sign', '-', full], { stdio: 'inherit' })
  }
}

function main() {
  const win = process.platform === 'win32'
  if (!win && process.platform !== 'darwin') throw new Error('The Tauri shell ships for Windows and macOS only')
  fs.rmSync(BUNDLE_DIR, { recursive: true, force: true })
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const out = (...p) => path.join(BUNDLE_DIR, ...p)

  // The runtime.
  fs.mkdirSync(out('node'))
  fs.copyFileSync(need(stagedBinaryPath(process.platform)), out('node', win ? 'node.exe' : 'node'))
  if (!win) fs.chmodSync(out('node', 'node'), 0o755)
  fs.copyFileSync(need(path.join(STAGE_DIR, 'LICENSE')), out('node', 'LICENSE'))

  // The daemon, and its production dependencies installed from the lockfile.
  copyDir(path.join(NEST, 'bin'), out('app', 'bin'))
  copyDir(path.join(NEST, 'daemon'), out('app', 'daemon'))
  copyDir(path.join(NEST, 'dist'), out('app', 'dist'))
  copyDir(path.join(NEST, 'product-docs'), out('app', 'product-docs'), (p) => p.endsWith('.md'))
  fs.mkdirSync(out('docs'))
  fs.copyFileSync(need(path.join(REPO, 'docs', 'configuration.md')), out('docs', 'configuration.md'))
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(need(path.join(NEST, f)), out('app', f))
  // --ignore-scripts: no production dependency needs an install script, and
  // a release build should not run any.
  // One fixed command string (npm is a .cmd on Windows, which needs a shell).
  execSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', {
    cwd: out('app'),
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
  })

  copyDir(path.join(REPO, 'shared'), out('shared'), (p) => p.endsWith('.mjs'))
  copyDir(path.join(REPO, 'chat-ui', 'dist'), out('chat-ui'))

  // llama-server and exactly what it loads (the release workflow stages these;
  // on Windows check-dll-closure.mjs proves the set is closed), and llama.cpp's
  // memory planner beside it (fit-probe.mjs looks for it there; optional: an
  // install without it sizes profiles with the arithmetic instead).
  if (win) {
    const dll = (p) => /\.dll$/i.test(p)
    copyDir(path.join(NEST, 'llama-cpp', 'build', 'bin', 'Release'), out('bin'),
      (p) => dll(p) || /(llama-server|llama-fit-params)\.exe$/i.test(p))
    copyDir(path.join(NEST, 'deps', 'windows'), out('bin'), dll)
    need(out('bin', 'llama-server.exe'))
    fs.copyFileSync(need(path.join(NEST, 'deps', 'windows', 'elevate.exe')), out('elevate.exe'))
  } else {
    // build/bin, not Release/: the POSIX layout electron-builder's mac build used.
    copyDir(path.join(NEST, 'llama-cpp', 'build', 'bin'), out('bin'),
      (p) => /\.dylib$/.test(p) || path.basename(p) === 'llama-server' || path.basename(p) === 'llama-fit-params')
    need(out('bin', 'llama-server'))
  }

  // The TLS front door (TLS plan C1), beside llama-server where
  // caddy-server.mjs's packaged lookup lands. fetch-caddy.mjs placed it and
  // checked its sha256; --check re-verifies it here, so a stale or tampered
  // deps/caddy never reaches an installer.
  execFileSync(process.execPath, [path.join(here, 'fetch-caddy.mjs'), '--check'], { stdio: 'inherit' })
  const caddyName = path.basename(stagedCaddyPath())
  fs.copyFileSync(need(stagedCaddyPath()), out('bin', caddyName))
  if (!win) fs.chmodSync(out('bin', caddyName), 0o755)

  fs.copyFileSync(need(path.join(REPO, 'LICENSE')), out('LICENSE.txt'))
  fs.copyFileSync(need(path.join(REPO, 'THIRD-PARTY-NOTICES.md')), out('THIRD-PARTY-NOTICES.md'))
  fs.copyFileSync(need(path.join(REPO, 'TRADEMARKS.md')), out('TRADEMARKS.md'))
  // npm-licenses.json (license:gen) and rust-licenses.json (rust-licenses.mjs).
  need(path.join(NEST, 'licenses', 'rust-licenses.json'))
  copyDir(path.join(NEST, 'licenses'), out('licenses'))
  // Every Go module inside the bundled Caddy, with its license files
  // (scripts/caddy-notices.mjs; hash-pinned with the binary by fetch-caddy).
  fs.copyFileSync(need(STAGED_NOTICES), out('licenses', 'caddy-NOTICES.txt'))

  if (!win) adhocSignMachO(BUNDLE_DIR)
  console.log(`Staged ${path.relative(REPO, BUNDLE_DIR)}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (err) { console.error(err.message); process.exit(1) }
}
