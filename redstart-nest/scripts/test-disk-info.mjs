// =============================================================================
// Tests for daemon/disk-info.mjs — free space and SSD/HDD for the models
// folder's drive. The OS is faked; the Windows output is what this machine's
// Get-PhysicalDisk returned (T-FORCE 2TB, SATA SSD), the rest from each tool's
// documented format.
//
// Run:  node scripts/test-disk-info.mjs
// =============================================================================

const d = await import('../daemon/disk-info.mjs')

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}`)
  } catch (err) {
    results.push({ name, pass: false })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}
function eq(a, b, message) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${message}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`)
}

await test('parsers: each OS\'s answer, and anything else is unknown', () => {
  eq(['SSD', 'HDD', 'Unspecified', 'SCM', '', null].map(d.kindFromMediaType), ['ssd', 'hdd', 'unknown', 'unknown', 'unknown', 'unknown'], 'MediaType')
  eq(['0\n', '1\n', '', 'x'].map(d.kindFromRota), ['ssd', 'hdd', 'unknown', 'unknown'], 'ROTA')
  eq(d.kindFromDiskutil('   Device Node:   /dev/disk3s1\n   Solid State:   Yes\n'), 'ssd', 'diskutil yes')
  eq(d.kindFromDiskutil('   Solid State:               No\n'), 'hdd', 'diskutil no')
  eq(d.kindFromDiskutil('   Device Node: /dev/disk4\n'), 'unknown', 'diskutil silent')
})

await test('parsers: the device from df, the drive letter from a Windows path', () => {
  eq(d.deviceFromDf('Source\n/dev/nvme0n1p2\n'), '/dev/nvme0n1p2', 'GNU --output=source')
  eq(d.deviceFromDf('Filesystem     512-blocks      Used Available Capacity iused ifree %iused  Mounted on\n/dev/disk3s5   1942700360 812345 100 50% 1 2 0% /System/Volumes/Data\n'), '/dev/disk3s5', 'BSD')
  eq(d.deviceFromDf('Source\noverlay\n'), null, 'not a device (a container)')
  eq([d.driveLetter('E:\\Models'), d.driveLetter('c:/x'), d.driveLetter('\\\\nas\\models'), d.driveLetter('models')], ['E', 'C', null, null], 'letters')
})

await test('space: from statfs, null when the folder is unreadable', () => {
  eq(d.diskSpace('E:\\Models', { statfsSync: () => ({ bavail: 10, bsize: 4096, blocks: 100 }) }), { freeBytes: 40960, totalBytes: 409600 }, 'space')
  eq(d.diskSpace('gone', { statfsSync: () => { throw new Error('ENOENT') } }), null, 'unreadable')
})

await test('kind on Windows: one PowerShell ask per drive letter, then cached', async () => {
  d._clearDiskKinds()
  const calls = []
  const execFileAsync = async (cmd, args) => { calls.push([cmd, args.at(-1)]); return { stdout: 'SSD\r\n' } }
  eq(await d.diskKind('E:\\Models', { execFileAsync, platform: 'win32' }), 'ssd', 'first')
  eq(await d.diskKind('e:\\Other', { execFileAsync, platform: 'win32' }), 'ssd', 'same drive')
  eq(calls.length, 1, 'asked once')
  eq(calls[0][0], 'powershell', 'via PowerShell')
  eq(/-DriveLetter E /.test(calls[0][1]), true, 'the right drive')
  eq(await d.diskKind('\\\\nas\\models', { execFileAsync, platform: 'win32' }), 'unknown', 'a network share is not asked about')
  eq(calls.length, 1, 'not asked')
})

await test('kind on Linux and macOS: the device from df, then lsblk or diskutil', async () => {
  d._clearDiskKinds()
  const linux = async (cmd) => ({ stdout: cmd === 'df' ? 'Source\n/dev/sda1\n' : '1\n' })
  eq(await d.diskKind('/srv/models', { execFileAsync: linux, platform: 'linux' }), 'hdd', 'linux rotational')
  const mac = async (cmd) => ({ stdout: cmd === 'df' ? 'Filesystem 512-blocks Used\n/dev/disk3s5 100 50\n' : '   Solid State:   Yes\n' })
  eq(await d.diskKind('/Users/me/Models', { execFileAsync: mac, platform: 'darwin' }), 'ssd', 'mac')
})

await test('kind: a failing command is unknown, never a throw', async () => {
  d._clearDiskKinds()
  const fail = async () => { throw new Error('not found') }
  for (const platform of ['win32', 'linux', 'darwin', 'freebsd']) eq(await d.diskKind('E:\\Models', { execFileAsync: fail, platform }), 'unknown', platform)
  eq(await d.diskKind('', { execFileAsync: fail, platform: 'linux' }), 'unknown', 'no folder')
})

const passed = results.filter((r) => r.pass).length
console.log(`\n${passed}/${results.length} passed`)
if (passed !== results.length) process.exit(1)
