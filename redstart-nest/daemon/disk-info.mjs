'use strict'

// =============================================================================
// Redstart Nest — the drive the models folder is on: free space, SSD or HDD
// =============================================================================
// Two facts a model recommendation needs and the hardware scan does not have:
//
//   - FREE SPACE. A Qwen4-35B-A3B Q4 download is 35 GB. fs.statfs answers on
//     every platform without a shell.
//   - SOLID STATE OR SPINNING. A model with a large lookup table (Qwen4's
//     10.7 GiB n-gram table, which llama.cpp leaves in the file and reads a
//     few rows a token: fit-calc.mjs 'tables-read-from-disk') reads the disk
//     on every token, and so does a model whose experts do not fit in RAM.
//     On an SSD that is fine; on a hard disk it is slow. Asked of the OS:
//       win32   Get-Partition -DriveLetter X | Get-Disk | Get-PhysicalDisk
//               → MediaType (SSD / HDD / Unspecified). ~2 s the first time.
//       linux   df --output=source <dir>, then lsblk -ndo ROTA <device>
//               → 0 solid state, 1 rotational
//       darwin  df <dir>, then diskutil info <device> → "Solid State: Yes/No"
//     Cached per volume for the daemon's life (a drive does not change kind);
//     anything unreadable is 'unknown', never a guess.
// =============================================================================

import * as fs from 'fs'
import * as path from 'path'

/** @typedef {'ssd' | 'hdd' | 'unknown'} DiskKind */

/** Free and total bytes on the drive holding `dir`, or null. */
export function diskSpace(dir, { statfsSync = fs.statfsSync } = {}) {
  try {
    const s = statfsSync(dir)
    const freeBytes = Number(s.bavail) * Number(s.bsize)
    const totalBytes = Number(s.blocks) * Number(s.bsize)
    return Number.isFinite(freeBytes) && totalBytes > 0 ? { freeBytes, totalBytes } : null
  } catch {
    return null
  }
}

// --- Parsing the OS's answers (pure) ---------------------------------------

/** Get-PhysicalDisk's MediaType. */
export function kindFromMediaType(text) {
  const t = String(text ?? '').trim().toUpperCase()
  if (t === 'SSD') return 'ssd'
  if (t === 'HDD') return 'hdd'
  return 'unknown'
}

/** lsblk -ndo ROTA. */
export function kindFromRota(text) {
  const t = String(text ?? '').trim().split(/\s+/)[0]
  if (t === '0') return 'ssd'
  if (t === '1') return 'hdd'
  return 'unknown'
}

/** diskutil info's "Solid State:" line. */
export function kindFromDiskutil(text) {
  const m = /^\s*Solid State:\s*(Yes|No)\s*$/im.exec(String(text ?? ''))
  if (!m) return 'unknown'
  return m[1].toLowerCase() === 'yes' ? 'ssd' : 'hdd'
}

/** The device in the last line of `df`'s output (both GNU --output=source and BSD default). */
export function deviceFromDf(text) {
  const lines = String(text ?? '').trim().split(/\r?\n/)
  const last = lines[lines.length - 1] ?? ''
  const dev = last.trim().split(/\s+/)[0]
  return dev && dev.startsWith('/dev/') ? dev : null
}

/** "E" from "E:\\Models"; null for a UNC or relative path. */
export function driveLetter(dir) {
  const m = /^([A-Za-z]):[\\/]/.exec(String(dir ?? ''))
  return m ? m[1].toUpperCase() : null
}

// --- Asking the OS ----------------------------------------------------------

const kinds = new Map()

/** Tests only. */
export function _clearDiskKinds() { kinds.clear() }

const DISK_TIMEOUT_MS = 15000

/**
 * SSD or HDD for the drive holding `dir`. Never throws.
 *
 * @param {string} dir
 * @param {{ execFileAsync: Function, platform?: string }} d
 * @returns {Promise<DiskKind>}
 */
export async function diskKind(dir, { execFileAsync, platform = process.platform }) {
  if (typeof dir !== 'string' || !dir || typeof execFileAsync !== 'function') return 'unknown'
  const run = async (cmd, args) => {
    try {
      const out = await execFileAsync(cmd, args, { timeout: DISK_TIMEOUT_MS, windowsHide: true })
      return String(out?.stdout ?? '')
    } catch {
      return ''
    }
  }
  if (platform === 'win32') {
    const letter = driveLetter(dir)
    if (!letter) return 'unknown'
    const key = `win:${letter}`
    if (kinds.has(key)) return kinds.get(key)
    const ps = `(Get-Partition -DriveLetter ${letter} -ErrorAction Stop | Get-Disk | ForEach-Object { Get-PhysicalDisk -DeviceNumber $_.Number } | Select-Object -First 1).MediaType`
    const kind = kindFromMediaType(await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]))
    kinds.set(key, kind)
    return kind
  }
  const abs = path.resolve(dir)
  if (platform === 'linux') {
    const dev = deviceFromDf(await run('df', ['--output=source', abs]))
    if (!dev) return 'unknown'
    if (kinds.has(dev)) return kinds.get(dev)
    const kind = kindFromRota(await run('lsblk', ['-ndo', 'ROTA', dev]))
    kinds.set(dev, kind)
    return kind
  }
  if (platform === 'darwin') {
    const dev = deviceFromDf(await run('df', [abs]))
    if (!dev) return 'unknown'
    if (kinds.has(dev)) return kinds.get(dev)
    const kind = kindFromDiskutil(await run('diskutil', ['info', dev]))
    kinds.set(dev, kind)
    return kind
  }
  return 'unknown'
}

/**
 * Both facts for the models folder's drive. Null when the folder cannot be
 * read at all.
 *
 * @returns {Promise<{ freeBytes: number, totalBytes: number, kind: DiskKind } | null>}
 */
export async function modelsDiskInfo(dir, d) {
  const space = diskSpace(dir, d)
  if (!space) return null
  return { ...space, kind: await diskKind(dir, d) }
}
