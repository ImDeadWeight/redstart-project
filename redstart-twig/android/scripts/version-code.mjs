// =============================================================================
// Twig for Android: the APK's versionCode, from package.json's version
// =============================================================================
// Android orders installs by versionCode, an integer, not by the version name.
// Tauri derives one from the version but drops the prerelease part, so every
// 1.0.0-alpha.N would be 1000000 and Android (and Obtainium) could not tell
// alpha.35 from alpha.34. This computes it with the alpha number in it:
//
//   ((major * 100 + minor) * 100 + patch) * 1000 + N     for X.Y.Z-alpha.N (N < 999)
//   ((major * 100 + minor) * 100 + patch) * 1000 + 999   for a release X.Y.Z
//
// so every alpha sorts below its release and above the previous release.
// 1.0.0-alpha.34 -> 10000034; 1.0.0 -> 10000999. Android's ceiling is
// 2100000000, which this reaches at major 210.
//
// Run with no arguments it writes the code into shell/tauri.conf.json
// (bundle.android.versionCode); the release workflow does that right after
// `npm version`, and so should a hand bump. `--check` exits 1 if they differ.
// =============================================================================

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

export function versionCode(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-alpha\.(\d+))?$/.exec(version)
  if (!m) throw new Error(`${version} is not X.Y.Z or X.Y.Z-alpha.N`)
  const [major, minor, patch] = [m[1], m[2], m[3]].map(Number)
  if (minor > 99 || patch > 99) throw new Error(`${version}: minor and patch must be below 100`)
  if (m[4] !== undefined && Number(m[4]) >= 999) throw new Error(`${version}: the alpha number must be below 999`)
  const n = m[4] === undefined ? 999 : Number(m[4])
  return ((major * 100 + minor) * 100 + patch) * 1000 + n
}

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const CONF = path.join(ROOT, 'shell', 'tauri.conf.json')

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const code = versionCode(version)
  const raw = fs.readFileSync(CONF, 'utf8')
  const conf = JSON.parse(raw)
  if (process.argv.includes('--check')) {
    const have = conf.bundle?.android?.versionCode
    if (have !== code) {
      console.error(`shell/tauri.conf.json has versionCode ${have}; ${version} needs ${code} (run node scripts/version-code.mjs)`)
      process.exit(1)
    }
    console.log(`versionCode ${code} matches ${version}`)
  } else {
    conf.bundle.android.versionCode = code
    const eol = raw.includes('\r\n') ? '\r\n' : '\n'
    fs.writeFileSync(CONF, JSON.stringify(conf, null, 2).replace(/\n/g, eol) + eol)
    console.log(`${version} -> versionCode ${code}`)
  }
}
