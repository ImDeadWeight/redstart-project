#!/usr/bin/env node
// =============================================================================
// Authenticode-sign the Windows builds through Azure Artifact Signing
// =============================================================================
// The release workflow's Windows jobs are the only callers. Locally nothing
// runs this and `tauri build` stays unsigned.
//
//   node tooling/win-sign.mjs <file>...            sign these files. This is
//                                                  Tauri's signCommand, run on
//                                                  the app exe, the installer
//                                                  and the uninstaller.
//   node tooling/win-sign.mjs --tree <dir>         sign every unsigned .exe,
//                                                  .dll and .node under <dir>.
//                                                  This is the staged resources/,
//                                                  which Tauri never signs.
//   node tooling/win-sign.mjs --verify <file>...   exit 1 unless each file
//                                                  has a valid signature
//   node tooling/win-sign.mjs --tauri-config <out> write the --config file
//                                                  that points Tauri's
//                                                  signCommand at this script
//
// Files that already have a valid signature are left alone: node.exe
// (OpenJS), the VC++ runtime (Microsoft) and the CUDA DLLs (NVIDIA) keep their
// vendors' signatures. Anything without one is signed as Redstart's.
//
// Signing uses signtool and Microsoft's dlib (Microsoft.ArtifactSigning.Client,
// pinned by sha256 in release.yml). The dlib signs in with Azure.Identity's
// DefaultAzureCredential, which here resolves to WorkloadIdentityCredential:
// AZURE_CLIENT_ID + AZURE_TENANT_ID + AZURE_FEDERATED_TOKEN_FILE. That file
// holds a GitHub OIDC token, the one the app registration's federated
// credential trusts (subject repo:ImDeadWeight/redstart-project:environment:release).
// GitHub's tokens last minutes and signing runs at the end of a long Rust
// build, so before each signtool run this script asks GitHub for a fresh token
// instead of signing in once at the start of the job (as azure/login would).
//
// Environment (release.yml's "Set up Windows code signing" step sets it):
//   REDSTART_SIGN_DLIB        path to bin/x64/Azure.CodeSigning.Dlib.dll
//   REDSTART_SIGN_METADATA    path to the metadata.json (endpoint, account, profile)
//   AZURE_CLIENT_ID, AZURE_TENANT_ID, AZURE_FEDERATED_TOKEN_FILE
//   ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN
//                             set by GitHub when the job has id-token: write
//   REDSTART_SIGNTOOL         optional; otherwise the newest Windows SDK x64 signtool
// =============================================================================

import * as fs from 'node:fs'
import * as path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const TIMESTAMP_URL = 'http://timestamp.acs.microsoft.com'
const SIGNABLE = /\.(exe|dll|node)$/i
const KITS = 'C:/Program Files (x86)/Windows Kits/10/bin'

/** Newest SDK version directory that holds an x64 signtool, or null. */
export function pickSdkVersion(versions) {
  const parse = (v) => v.split('.').map(Number)
  const valid = versions.filter((v) => /^\d+(\.\d+)+$/.test(v))
  valid.sort((a, b) => {
    const [x, y] = [parse(a), parse(b)]
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0)
    }
    return 0
  })
  return valid[0] ?? null
}

function signtoolPath() {
  if (process.env.REDSTART_SIGNTOOL) return process.env.REDSTART_SIGNTOOL
  const versions = fs.existsSync(KITS)
    ? fs.readdirSync(KITS).filter((v) => fs.existsSync(path.join(KITS, v, 'x64', 'signtool.exe')))
    : []
  const v = pickSdkVersion(versions)
  if (!v) throw new Error(`no x64 signtool.exe under ${KITS} (set REDSTART_SIGNTOOL)`)
  return path.join(KITS, v, 'x64', 'signtool.exe')
}

/** The signtool arguments for one batch. SHA-256 for the digest and the RFC 3161 timestamp. */
export function signArgs(dlib, metadata, files) {
  return ['sign', '/v', '/fd', 'SHA256', '/tr', TIMESTAMP_URL, '/td', 'SHA256',
    '/dlib', dlib, '/dmdf', metadata, ...files]
}

function isPE(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(2)
    return fs.readSync(fd, head, 0, 2, 0) === 2 && head.toString('latin1') === 'MZ'
  } finally {
    fs.closeSync(fd)
  }
}

/** Every .exe/.dll/.node under dir that really is a PE file (by its MZ header). */
export function findSignable(dir) {
  const found = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) found.push(...findSignable(full))
    else if (SIGNABLE.test(entry.name) && isPE(full)) found.push(full)
  }
  return found.sort()
}

/** signtool's own check: a valid signature chaining to a trusted root. */
function hasValidSignature(signtool, file) {
  return spawnSync(signtool, ['verify', '/pa', '/q', file], { stdio: 'ignore' }).status === 0
}

function need(name) {
  const v = process.env[name]
  if (!v) throw new Error(`code signing is not configured: ${name} is not set (release.yml sets it on Windows)`)
  return v
}

/** Writes a fresh GitHub OIDC token where WorkloadIdentityCredential reads it. */
async function refreshFederatedToken() {
  const url = need('ACTIONS_ID_TOKEN_REQUEST_URL')
  const bearer = need('ACTIONS_ID_TOKEN_REQUEST_TOKEN')
  const out = need('AZURE_FEDERATED_TOKEN_FILE')
  need('AZURE_CLIENT_ID')
  need('AZURE_TENANT_ID')
  const res = await fetch(`${url}&audience=${encodeURIComponent('api://AzureADTokenExchange')}`, {
    headers: { Authorization: `bearer ${bearer}` },
  })
  if (!res.ok) throw new Error(`GitHub OIDC token request failed: HTTP ${res.status}`)
  const { value } = await res.json()
  if (!value) throw new Error('GitHub OIDC token response had no value')
  fs.writeFileSync(out, value, { mode: 0o600 })
}

async function sign(files) {
  const signtool = signtoolPath()
  const dlib = need('REDSTART_SIGN_DLIB')
  const metadata = need('REDSTART_SIGN_METADATA')
  const todo = files.filter((f) => {
    if (!fs.existsSync(f)) throw new Error(`no such file to sign: ${f}`)
    if (hasValidSignature(signtool, f)) {
      console.log(`win-sign: already signed, kept: ${f}`)
      return false
    }
    return true
  })
  if (todo.length === 0) return
  await refreshFederatedToken()
  execFileSync(signtool, signArgs(dlib, metadata, todo), { stdio: 'inherit' })
  verify(todo, signtool)
}

function verify(files, signtool = signtoolPath()) {
  const bad = files.filter((f) => !hasValidSignature(signtool, f))
  if (bad.length) throw new Error(`not validly signed:\n  ${bad.join('\n  ')}`)
  for (const f of files) console.log(`win-sign: signature valid: ${f}`)
}

/** The Tauri --config that runs this script as signCommand, by absolute paths. */
export function tauriSignConfig(node = process.execPath, script = fileURLToPath(import.meta.url)) {
  return { bundle: { windows: { signCommand: { cmd: node, args: [script, '%1'] } } } }
}

async function main(argv) {
  if (process.platform !== 'win32') throw new Error('win-sign runs on Windows only')
  const [first, ...rest] = argv
  if (first === '--tauri-config') {
    if (!rest[0]) throw new Error('usage: win-sign.mjs --tauri-config <out.json>')
    fs.writeFileSync(rest[0], JSON.stringify(tauriSignConfig(), null, 2))
    console.log(`win-sign: wrote ${rest[0]}`)
  } else if (first === '--tree') {
    if (!rest[0]) throw new Error('usage: win-sign.mjs --tree <dir>')
    await sign(findSignable(rest[0]))
  } else if (first === '--verify') {
    if (!rest.length) throw new Error('usage: win-sign.mjs --verify <file>...')
    verify(rest)
  } else {
    if (!argv.length) throw new Error('usage: win-sign.mjs <file>... | --tree <dir> | --verify <file>... | --tauri-config <out>')
    await sign(argv)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => { console.error(`win-sign: ${err.message}`); process.exit(1) })
}
