// =============================================================================
// "Add vision" suite — daemon/vision-finder.mjs and its routes in
// ipc/models.mjs (models:find-vision, models:add-vision, models:pair-projector)
// =============================================================================
// Why it exists (2026-11-30): both models on the owner's machine had a vision
// projector published beside them, and Nest never said so, because they were
// downloaded before it fetched projectors. What has to hold:
//   - a downloaded model's source is recorded, and a recorded source is used
//     without a Hub search
//   - a searched repo is trusted ONLY on an exact file name AND size match:
//     a look-alike repo with the same name but another size is never used
//   - a repo that has the file but no projector says so (projector: null)
//   - Add vision downloads only the projector, pairs it, honours the Hub scan
//     and the one-download slot, and skips a projector already on disk
//   - pairing by hand takes only an mmproj file already in the folder, and
//     every name is a bare basename (no path from the client)
//
// No network: the Hub, the scan and the transfer are fakes. Run:
//   node scripts/test-vision-finder.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const results = []
async function test(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}${detail ? `  (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, pass: false, err })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg) }
const eq = (a, b, msg) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)

const { initPaths } = await import('../daemon/platform-paths.mjs')
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-vision-'))
initPaths({ config: path.join(base, 'config'), capabilityBase: path.join(base, 'data'), isPackaged: false })

const { findVisionFor, searchTermFor, recordSource, readSources, forgetSource, SOURCES_INDEX } = await import('../daemon/vision-finder.mjs')
const { readProjectorIndex } = await import('../daemon/projector.mjs')
const models = await import('../daemon/ipc/models.mjs')

const modelsDir = path.join(base, 'Models')
fs.mkdirSync(modelsDir)
const put = (name, bytes) => { fs.writeFileSync(path.join(modelsDir, name), Buffer.alloc(bytes, 1)); return name }
const deps = { resolveModelsDir: () => modelsDir }

// A fake Hub: repos by id, each a list of { rfilename, size }.
function fakeHub(repos) {
  const calls = { search: [], files: [] }
  return {
    calls,
    searchGgufRepoIds: async (q) => { calls.search.push(q); return Object.keys(repos) },
    getRepoFiles: async (id) => {
      calls.files.push(id)
      if (!repos[id]) throw new Error('Model not found on Hugging Face.')
      return { repoId: id, revision: 'abc123', siblings: repos[id] }
    },
  }
}

// ---------------------------------------------------------------------------
console.log('\n-- what to search for --')

await test('the quant suffix, shard suffix and .gguf come off the name', () => {
  eq(searchTermFor('Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf'), 'Qwen3.6-35B-A3B', 'unsloth UD')
  eq(searchTermFor('Ornith-1.5-9B-Q6_K.gguf'), 'Ornith-1.5-9B', 'plain quant')
  eq(searchTermFor('Qwen3-4B-Instruct-2507-UD-Q4_K_XL.gguf'), 'Qwen3-4B-Instruct-2507', 'version kept')
  eq(searchTermFor('Big-Model-Q4_K_M-00001-of-00003.gguf'), 'Big-Model', 'shard')
  eq(searchTermFor('model-BF16.gguf'), 'model', 'precision')
  eq(searchTermFor('justaname.gguf'), 'justaname', 'nothing to strip')
})

// ---------------------------------------------------------------------------
console.log('\n-- finding the repo --')

const QWEN = 'Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf'
put(QWEN, 4096)

await test('🔍 a searched repo counts only with the exact name AND size; a look-alike is passed over', async () => {
  const hub = fakeHub({
    'someone/Qwen3.6-35B-A3B-lookalike-GGUF': [{ rfilename: QWEN, size: 9999 }, { rfilename: 'mmproj-F16.gguf', size: 10 }],
    'unsloth/Qwen3.6-35B-A3B-GGUF': [{ rfilename: QWEN, size: 4096 }, { rfilename: 'mmproj-BF16.gguf', size: 12 }, { rfilename: 'mmproj-F16.gguf', size: 11 }],
  })
  const r = await findVisionFor({ modelsDir, file: QWEN, size: 4096, hub })
  assert(r.found && r.via === 'search' && r.repoId === 'unsloth/Qwen3.6-35B-A3B-GGUF', JSON.stringify(r))
  eq(r.projector?.rfilename, 'mmproj-F16.gguf', 'F16 preferred')
  eq(hub.calls.search, ['Qwen3.6-35B-A3B'], 'searched the stem')
})

await test('a name match with no size match anywhere is not found', async () => {
  const hub = fakeHub({ 'x/y-GGUF': [{ rfilename: QWEN, size: 1 }] })
  const r = await findVisionFor({ modelsDir, file: QWEN, size: 4096, hub })
  eq(r, { found: false, searched: 1 }, 'not found')
})

await test('the repo has the file but no projector: found, projector null', async () => {
  const hub = fakeHub({ 'a/b-GGUF': [{ rfilename: `sub/${QWEN}`, lfs: { size: 4096 } }] })
  const r = await findVisionFor({ modelsDir, file: QWEN, size: 4096, hub })
  assert(r.found && r.projector === null, JSON.stringify(r))
})

await test('🔍 a recorded source is used with no search', async () => {
  recordSource(modelsDir, QWEN, { repoId: 'unsloth/Qwen3.6-35B-A3B-GGUF', revision: 'r1', rfilename: QWEN })
  const hub = fakeHub({ 'unsloth/Qwen3.6-35B-A3B-GGUF': [{ rfilename: QWEN, size: 1 }, { rfilename: 'mmproj-F16.gguf', size: 11 }] })
  const r = await findVisionFor({ modelsDir, file: QWEN, size: 4096, hub })
  assert(r.found && r.via === 'recorded', JSON.stringify(r))
  eq(hub.calls.search, [], 'no search')
  forgetSource(modelsDir, QWEN)
  eq(readSources(modelsDir)[QWEN], undefined, 'forgotten')
})

await test('the sources file survives garbage and drops bad entries', () => {
  fs.writeFileSync(path.join(modelsDir, SOURCES_INDEX), '{ not json')
  eq(readSources(modelsDir), {}, 'garbage')
  fs.writeFileSync(path.join(modelsDir, SOURCES_INDEX), JSON.stringify({
    'ok.gguf': { repoId: 'a/b', rfilename: 'ok.gguf' },
    '../escape.gguf': { repoId: 'a/b', rfilename: 'x' },
    'bad-repo.gguf': { repoId: '../../etc', rfilename: 'x' },
  }))
  eq(Object.keys(readSources(modelsDir)), ['ok.gguf'], 'only the well-formed entry')
  fs.rmSync(path.join(modelsDir, SOURCES_INDEX))
})

await test('a projector file is never looked up as a model', async () => {
  const r = await findVisionFor({ modelsDir, file: 'mmproj-F16.gguf', size: 1, hub: fakeHub({}) })
  eq(r, { found: false, searched: 0 }, 'refused')
})

// ---------------------------------------------------------------------------
console.log('\n-- the routes --')

await test('🔍 find-vision takes only a bare model name from the folder', async () => {
  for (const bad of ['../x.gguf', 'C:\\Windows\\x.gguf', 'missing.gguf', 'notes.txt', '']) {
    const r = await models.findModelVision(bad, { ...deps, hub: fakeHub({}) })
    assert(!r.ok, `${bad}: ${JSON.stringify(r)}`)
  }
  const r = await models.findModelVision(QWEN, { ...deps, hub: fakeHub({ 'u/q-GGUF': [{ rfilename: QWEN, size: 4096 }, { rfilename: 'mmproj-F16.gguf', size: 11 }] }) })
  assert(r.ok && r.found && r.projector.rfilename === 'mmproj-F16.gguf', JSON.stringify(r))
})

const qwenHub = () => fakeHub({ 'unsloth/Qwen3.6-35B-A3B-GGUF': [{ rfilename: QWEN, size: 4096 }, { rfilename: 'mmproj-F16.gguf', size: 11 }] })
const fakeDownload = (log) => async ({ destPath, url }) => { log.push(url); fs.writeFileSync(destPath, 'projector'); return { bytes: 9 } }

await test('🔍 add-vision fetches only the projector, pairs it and records the source', async () => {
  const log = []
  const progress = []
  const r = await models.addModelVision(QWEN, { ...deps, hub: qwenHub(), scanRepo: async () => null, download: fakeDownload(log), sendProgress: (p) => progress.push(p.state) })
  assert(r.ok, JSON.stringify(r))
  eq(log.length, 1, 'one file fetched')
  assert(log[0].includes('mmproj-F16.gguf') && log[0].includes('abc123'), `pinned projector url: ${log[0]}`)
  const paired = readProjectorIndex(modelsDir)[QWEN]
  eq(paired, 'unsloth_Qwen3.6-35B-A3B-GGUF.mmproj-F16.gguf', 'paired under the repo-qualified name')
  assert(fs.existsSync(path.join(modelsDir, paired)), 'projector on disk')
  eq(readSources(modelsDir)[QWEN]?.repoId, 'unsloth/Qwen3.6-35B-A3B-GGUF', 'source recorded')
  eq(progress.at(-1), 'complete', 'progress ends complete')
  const listed = (await models.listLocalModels({ ...deps })).files.find((f) => f.name === QWEN)
  assert(listed.visionProjector === paired && listed.sourceRepo === 'unsloth/Qwen3.6-35B-A3B-GGUF', JSON.stringify(listed))
})

await test('a projector already on disk is paired without a second download', async () => {
  const log = []
  const r = await models.addModelVision(QWEN, { ...deps, hub: qwenHub(), scanRepo: async () => null, download: fakeDownload(log) })
  assert(r.ok && log.length === 0, JSON.stringify({ r, log }))
})

await test('🔍 a projector the Hub scan flags is refused, and nothing is written', async () => {
  const other = put('Other-7B-Q4_K_M.gguf', 2048)
  const hub = fakeHub({ 'p/other-GGUF': [{ rfilename: other, size: 2048 }, { rfilename: 'mmproj-other-f16.gguf', size: 5 }] })
  const log = []
  const r = await models.addModelVision(other, { ...deps, hub, scanRepo: async () => ({ flagged: ['mmproj-other-f16.gguf'] }), download: fakeDownload(log) })
  assert(!r.ok && /security scan/.test(r.error) && log.length === 0, JSON.stringify(r))
  eq(readProjectorIndex(modelsDir)[other], undefined, 'not paired')
})

await test('no projector published, or no repo found: a plain answer, no download', async () => {
  const lone = put('Lonely-3B-Q8_0.gguf', 777)
  const none = await models.addModelVision(lone, { ...deps, hub: fakeHub({ 'a/lonely-GGUF': [{ rfilename: lone, size: 777 }] }), scanRepo: async () => null, download: fakeDownload([]) })
  assert(!none.ok && /publishes no vision projector/.test(none.error), JSON.stringify(none))
  const lost = await models.addModelVision(lone, { ...deps, hub: fakeHub({}), scanRepo: async () => null, download: fakeDownload([]) })
  assert(!lost.ok && /Could not find/.test(lost.error), JSON.stringify(lost))
})

await test('add-vision waits its turn: one download at a time', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const slow = async ({ destPath }) => { await gate; fs.writeFileSync(destPath, 'p'); return { bytes: 1 } }
  const third = put('Third-1B-Q4_0.gguf', 333)
  const hub = fakeHub({ 'b/third-GGUF': [{ rfilename: third, size: 333 }, { rfilename: 'mmproj-third.gguf', size: 1 }] })
  const first = models.addModelVision(third, { ...deps, hub, scanRepo: async () => null, download: slow })
  await new Promise((r) => setTimeout(r, 20))
  const second = await models.addModelVision(QWEN, { ...deps, hub: qwenHub(), scanRepo: async () => null, download: fakeDownload([]) })
  assert(!second.ok && /already in progress/.test(second.error), JSON.stringify(second))
  release()
  assert((await first).ok, 'the first finished')
})

await test('🔍 pairing by hand: only an mmproj file in the folder, by bare name; null unpairs', async () => {
  const proj = put('my-own-mmproj-f16.gguf', 3)
  const model = put('Hand-2B-Q4_K_M.gguf', 50)
  for (const bad of [
    { model, projector: '../mmproj-x.gguf' },
    { model, projector: 'Other-7B-Q4_K_M.gguf' },
    { model, projector: 'mmproj-missing.gguf' },
    { model: proj, projector: proj },
    { model: '../x.gguf', projector: proj },
    'not an object',
  ]) {
    const r = await models.pairModelProjector(bad, deps)
    assert(!r.ok, `${JSON.stringify(bad)} accepted`)
  }
  assert((await models.pairModelProjector({ model, projector: proj }, deps)).ok, 'pair')
  eq(readProjectorIndex(modelsDir)[model], proj, 'paired')
  assert((await models.pairModelProjector({ model, projector: null }, deps)).ok, 'unpair')
  eq(readProjectorIndex(modelsDir)[model], undefined, 'unpaired')
})

await test('deleting a model forgets its source', async () => {
  const gone = put('Gone-1B-Q4_0.gguf', 10)
  recordSource(modelsDir, gone, { repoId: 'a/gone', rfilename: gone })
  const r = await models.deleteLocalModel(gone, deps)
  assert(r.ok, JSON.stringify(r))
  eq(readSources(modelsDir)[gone], undefined, 'source forgotten')
})

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
try { fs.rmSync(base, { recursive: true, force: true }) } catch {}
process.exit(failed.length ? 1 : 0)
