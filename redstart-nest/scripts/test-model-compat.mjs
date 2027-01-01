// =============================================================================
// Unit tests for model-compat.mjs and the checks built on it: will a GGUF run
// as a chat model on this Nest, and why did one fail to load?
// =============================================================================
// Guards (found on a Mac, 2026-11-30): a DFlash draft head named like
// Inkling 2 Mini was offered as the model, then failed in llama.cpp with a
// tensor-shape error the launcher showed only as "Process exited with code 1".
//
//   - the architecture list is the pinned llama.cpp's (release.yml LLAMA_TAG)
//   - helpers (draft heads, projectors) are refused at launch and listed apart
//   - a failed load is explained in words, from llama-server's own output
//   - the Hub's security scan is parsed, and a flagged file is never fetched
//
// Offline: the scan is injected, and GGUF headers are written by hand.
//
// Run:  node scripts/test-model-compat.mjs
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { LLAMA_ARCHS, classifyArchitecture, explainLoadFailure, draftModelFromArgs, draftMismatch } from '../daemon/model-compat.mjs'
import { parseArchNames, releaseLlamaTag } from './gen-llama-archs.mjs'
import { isDraftHeadFile, parseScan, artifactFlagged, isRecommendedPublisher } from '../daemon/hf-catalog.mjs'
import { listLocalModels, startModelDownload } from '../daemon/ipc/models.mjs'
import { launchServer } from '../daemon/ipc/server.mjs'

const results = []
async function test(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}${detail ? `  (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, pass: false })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}
function assert(cond, message) { if (!cond) throw new Error(message) }

// A minimal GGUF v3 header: no tensors, string keys only.
function ggufHeader(kv) {
  const parts = [Buffer.from('GGUF'), u32(3), u64(0), u64(Object.keys(kv).length)]
  for (const [k, v] of Object.entries(kv)) parts.push(str(k), u32(8), str(v))
  return Buffer.concat(parts)
}
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
function str(s) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u64(b.length), b]) }

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-model-compat-')))
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }))

console.log('\n--- the architecture list ---')

await test('llama-archs.json is for the llama.cpp release.yml bundles (run gen-llama-archs.mjs when the pin moves)', () => {
  const tag = releaseLlamaTag()
  assert(LLAMA_ARCHS.tag === tag, `llama-archs.json is for ${LLAMA_ARCHS.tag}, release.yml bundles ${tag}`)
  assert(LLAMA_ARCHS.architectures.length > 100, `only ${LLAMA_ARCHS.architectures.length} architectures`)
  return `${tag}, ${LLAMA_ARCHS.architectures.length} architectures`
})

await test('parseArchNames reads LLM_ARCH_NAMES and drops "(unknown)"', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `    { LLM_ARCH_M${i}, "m${i}" },`).join('\n')
  const src = `static const std::map<llm_arch, const char *> LLM_ARCH_NAMES = {\n    { LLM_ARCH_LLAMA, "llama" },\n${rows}\n    { LLM_ARCH_CLIP, "clip" }, // dummy\n    { LLM_ARCH_UNKNOWN, "(unknown)" },\n};\nstatic other = { { LLM_ARCH_X, "not-this" } };`
  const names = parseArchNames(src)
  assert(names.includes('llama') && names.includes('clip') && names.includes('m59'), 'missed names')
  assert(!names.includes('(unknown)') && !names.includes('not-this'), 'read past the table')
})

await test('parseArchNames refuses a missing or tiny table rather than writing an empty list', () => {
  let threw = 0
  for (const src of ['nothing here', 'LLM_ARCH_NAMES = { { LLM_ARCH_LLAMA, "llama" } };']) {
    try { parseArchNames(src) } catch { threw++ }
  }
  assert(threw === 2, 'accepted a bad table')
})

console.log('\n--- classifyArchitecture ---')

await test('ordinary chat architectures are supported, Inkling 2 included', () => {
  for (const a of ['llama', 'qwen3', 'gemma4', 'inkling2']) {
    const c = classifyArchitecture(a)
    assert(c.role === 'chat' && c.support === 'supported' && c.usable && c.message === null, `${a}: ${JSON.stringify(c)}`)
  }
})

await test('draft heads and projectors are not usable as the model, whatever the list says', () => {
  for (const [a, role] of [['dflash', 'draft'], ['eagle3', 'draft'], ['gemma4-assistant', 'draft'], ['clip', 'projector']]) {
    const c = classifyArchitecture(a)
    assert(c.role === role && c.usable === false && c.message, `${a}: ${JSON.stringify(c)}`)
  }
})

await test('an embedding model loads but carries a warning', () => {
  const c = classifyArchitecture('nomic-bert')
  assert(c.role === 'embedding' && c.usable && /embedding/.test(c.message), JSON.stringify(c))
})

await test('an architecture this llama.cpp lacks is a warning naming the tag, never a block', () => {
  const c = classifyArchitecture('brand-new-arch')
  assert(c.support === 'unsupported' && c.usable && c.message.includes(LLAMA_ARCHS.tag), JSON.stringify(c))
})

await test('no architecture, or no list, is "unknown" with nothing to say', () => {
  const a = classifyArchitecture(null)
  assert(a.support === 'unknown' && a.usable && a.message === null, JSON.stringify(a))
  const b = classifyArchitecture('qwen3', { archs: { tag: null, architectures: [] } })
  assert(b.support === 'unknown' && b.usable && b.message === null, JSON.stringify(b))
})

console.log('\n--- explainLoadFailure ---')

// The log from the Mac, trimmed of nothing that matters.
const INKLING_DRAFT_LOG = `[redstart] chat template: embedded in the GGUF
[redstart] vision: on — projector unsloth_Inkling-2-Mini-GGUF.mmproj-F16.gguf (paired)
0.00.041.595 I srv    load_model: loading model '/Users/x/Redstart/Models/dspark-Inkling-2-Mini-BF16.gguf'
0.00.171.875 E llama_model_load: error loading model: check_tensor_dims: tensor 'markov_w1.weight' has wrong shape; expected    256, 200058, got    256, 201024,      1,      1
0.00.171.983 E llama_model_load_from_file_impl: failed to load model
0.00.172.009 E common_fit_params: encountered an error while trying to fit params to free device memory: failed to load model
0.00.276.687 E cmn  common_init_: failed to load model '/Users/x/Redstart/Models/dspark-Inkling-2-Mini-BF16.gguf'
0.00.276.850 E srv  server_run_i: exiting due to model loading error`.split('\n')

await test('the Mac Inkling log: a conversion mismatch, with what to do about it', () => {
  const r = explainLoadFailure(INKLING_DRAFT_LOG)
  assert(r?.kind === 'bad_conversion', `kind ${r?.kind}`)
  assert(/Unsloth/.test(r.message) && /speed-up helper/.test(r.message), r.message)
})

await test('an unknown architecture or tokenizer names it and the bundled tag', () => {
  const a = explainLoadFailure(["llama_model_load: error loading model: error loading model architecture: unknown model architecture: 'futurenet'", 'failed to load model'], { tag: 'b1' })
  assert(a.kind === 'unsupported_architecture' && a.message.includes('futurenet') && a.message.includes('b1'), JSON.stringify(a))
  const t = explainLoadFailure(["llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'inkling2'"], { tag: 'b1' })
  assert(t.kind === 'unsupported_tokenizer' && t.message.includes('inkling2'), JSON.stringify(t))
})

await test('out of memory wins over the generic "failed to load model" printed after it', () => {
  const r = explainLoadFailure(['ggml_metal_buffer_init: error: failed to allocate buffer, size = 18000.00 MiB', 'llama_model_load_from_file_impl: failed to load model'])
  assert(r.kind === 'out_of_memory', r.kind)
})

await test('a damaged file and an unreadable quant', () => {
  assert(explainLoadFailure(['gguf_init_from_file_impl: invalid magic characters: ....']).kind === 'not_gguf', 'not_gguf')
  assert(explainLoadFailure(['tensor blk.0.attn_q.weight has invalid ggml type 42']).kind === 'unsupported_quant', 'quant')
})

await test('a log that names no cause gives the generic sentence; no load error gives null', () => {
  assert(explainLoadFailure(['something', 'error loading model: who knows']).kind === 'load_failed', 'generic')
  assert(explainLoadFailure(['main: server is listening on http://127.0.0.1:19081']) === null, 'explained a clean log')
  assert(explainLoadFailure([]) === null && explainLoadFailure(null) === null, 'empty')
})

await test('"draft model" alone in a log is not taken for a helper (it is in every -md launch)', () => {
  const r = explainLoadFailure(['load_model: loading draft model', 'cudaMalloc failed: out of memory'])
  assert(r.kind === 'out_of_memory', r.kind)
})

// The second Mac log: a Gemma 4 MTP head left in Additional arguments after
// the profile's model was changed to Inkling 2. The ctx_other line is
// llama.cpp's normal memory-fitting warning, not the cause.
const DRAFT_CRASH_LOG = `[redstart] architecture: inkling2_loop (known to llama.cpp b12651)
0.00.039.881 I srv    load_model: loading model '/Users/x/Redstart/Models/Inkling-2-Mini-UD-IQ1_S.gguf'
0.00.337.933 E llama_init_from_model: failed to initialize the context: Gemma4Assistant requires ctx_other to be set (this warning is normal during memory fitting)
0.00.356.155 W operator(): failed to measure the memory of the extra model, fitting without it: failed to create llama_context from model
0.02.565.830 I cmn          init: llama threadpool init, n_threads = 4
0.03.162.556 I common_speculative_init_result: loading draft model '/Users/x/Redstart/Models/mtp-gemma-4-12b-it-BF16.gguf'
0.03.281.709 W load: '</s>' is a normal token here, removing it from EOG list`.split('\n')

await test('the second Mac log: blamed on the speed-up helper in Additional arguments, not on the model', () => {
  const r = explainLoadFailure(DRAFT_CRASH_LOG)
  assert(r?.kind === 'draft_failed', `kind ${r?.kind}`)
  assert(r.message.includes('mtp-gemma-4-12b-it-BF16.gguf') && /Additional arguments/.test(r.message), r.message)
})

await test('"requires ctx_other" alone (normal during memory fitting) explains nothing', () => {
  const r = explainLoadFailure(['llama_init_from_model: failed to initialize the context: Gemma4Assistant requires ctx_other to be set (this warning is normal during memory fitting)'])
  assert(r === null, JSON.stringify(r))
})

console.log('\n--- a speed-up helper in Additional arguments ---')

await test('draftModelFromArgs finds -md, --model-draft and --model-draft=', () => {
  assert(draftModelFromArgs('--spec-type draft-mtp --spec-draft-n-max 3 -md /m/mtp-g.gguf') === '/m/mtp-g.gguf', '-md')
  assert(draftModelFromArgs('--model-draft /m/d.gguf --foo') === '/m/d.gguf', '--model-draft')
  assert(draftModelFromArgs('--model-draft=/m/d.gguf') === '/m/d.gguf', '=')
  assert(draftModelFromArgs('-md "/my models/d.gguf" --foo') === '/my models/d.gguf', 'quoted path')
  assert(draftModelFromArgs('--flash-attn on') === null && draftModelFromArgs('') === null && draftModelFromArgs(undefined) === null && draftModelFromArgs('-md') === null, 'invented one')
})

await test('draftMismatch: a head for another family is refused; its own family, plain drafts and unknowns pass', () => {
  assert(/gemma4 models, but this model is inkling2_loop/.test(draftMismatch('inkling2_loop', 'gemma4-assistant') ?? ''), 'assistant head for gemma4 on inkling')
  assert(draftMismatch('gemma4', 'gemma4-assistant') === null, 'refused its own family')
  assert(draftMismatch('llama', 'qwen4exp', { draftIsHead: true }) !== null, 'mtp head for another family')
  assert(draftMismatch('qwen4exp', 'qwen4exp', { draftIsHead: true }) === null, 'refused an mtp head on its own family')
  assert(draftMismatch('llama', 'qwen3') === null, 'refused an ordinary small draft model')
  assert(draftMismatch('inkling2', 'dflash', { draftIsHead: true }) === null, 'judged a dflash head it cannot place')
  assert(draftMismatch(null, 'gemma4-assistant') === null && draftMismatch('gemma4', null) === null, 'judged without both headers')
})

console.log('\n--- helper files by name (the catalog) ---')

await test('isDraftHeadFile catches MTP, DFlash and EAGLE heads, by whole token', () => {
  for (const n of ['mtp-Qwen3-Q8_0.gguf', 'dspark-Inkling-2-Mini-BF16.gguf', 'Model-dflash-Q4_K_M.gguf', 'BF16/eagle3-llama-F16.gguf', 'x.EAGLE.gguf']) {
    assert(isDraftHeadFile(n), `missed ${n}`)
  }
  for (const n of ['smtpd-7B-Q4_K_M.gguf', 'beagle-7b-Q4_K_M.gguf', 'Qwen2.5-0.5B-Instruct-draft-Q8_0.gguf', 'Inkling-2-Mini-Q4_K_M.gguf']) {
    assert(!isDraftHeadFile(n), `flagged ${n}`)
  }
})

console.log('\n--- local models ---')

await test('the model list reads each header: a helper named like its model is listed apart', async () => {
  const dir = path.join(tmp, 'models')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'Inkling-2-Mini-BF16.gguf'), ggufHeader({ 'general.architecture': 'dflash', 'general.name': 'Inkling-2-Mini' }))
  fs.writeFileSync(path.join(dir, 'Qwen3-4B-Q4_K_M.gguf'), ggufHeader({ 'general.architecture': 'qwen3' }))
  fs.writeFileSync(path.join(dir, 'Future-7B-Q4_K_M.gguf'), ggufHeader({ 'general.architecture': 'futurenet' }))
  fs.writeFileSync(path.join(dir, 'mmproj-x-F16.gguf'), ggufHeader({ 'general.architecture': 'clip' }))
  const r = await listLocalModels({ resolveModelsDir: () => dir })
  assert(r.ok, r.error)
  const by = Object.fromEntries(r.files.map(f => [f.name, f]))
  assert(by['Inkling-2-Mini-BF16.gguf'].mtpHead === true, 'dflash head offered as a model')
  assert(by['Qwen3-4B-Q4_K_M.gguf'].mtpHead === false && by['Qwen3-4B-Q4_K_M.gguf'].archWarning === null, 'ordinary model flagged')
  assert(by['Qwen3-4B-Q4_K_M.gguf'].architecture === 'qwen3', 'architecture not reported')
  assert(/does not support/.test(by['Future-7B-Q4_K_M.gguf'].archWarning ?? ''), 'unsupported architecture not warned')
  assert(by['mmproj-x-F16.gguf'].projector === true, 'projector not flagged')
})

console.log('\n--- the launch gate ---')

const launchDeps = () => ({ serverState: { process: null }, resolveBinary: () => null, readSettings: () => ({}) })

await test('a draft head is refused before anything starts, with the reason', async () => {
  const file = path.join(tmp, 'dspark-Inkling-2-Mini-BF16.gguf')
  fs.writeFileSync(file, ggufHeader({ 'general.architecture': 'dflash' }))
  const r = await launchServer({ modelPath: file, port: 19080 }, launchDeps())
  assert(r.success === false && /speed-up helper/.test(r.error), JSON.stringify(r))
})

await test('a model whose Additional arguments carry another family\'s speed-up head is refused, naming the fix', async () => {
  const model = path.join(tmp, 'Inkling-2-Mini-UD-IQ1_S.gguf')
  const head = path.join(tmp, 'mtp-gemma-4-12b-it-BF16.gguf')
  fs.writeFileSync(model, ggufHeader({ 'general.architecture': 'inkling2_loop' }))
  fs.writeFileSync(head, ggufHeader({ 'general.architecture': 'gemma4-assistant' }))
  const r = await launchServer({ modelPath: model, port: 19080, additionalArgs: `--spec-type draft-mtp --spec-draft-n-max 3 -md ${head}` }, launchDeps())
  assert(r.success === false && /made for gemma4 models/.test(r.error) && /-md/.test(r.error), JSON.stringify(r))
  const gemma = path.join(tmp, 'gemma-4-12b-it-Q4_K_M.gguf')
  fs.writeFileSync(gemma, ggufHeader({ 'general.architecture': 'gemma4' }))
  const ok = await launchServer({ modelPath: gemma, port: 19080, additionalArgs: `-md ${head}` }, launchDeps())
  assert(ok.success === false && /not found/.test(ok.error), `its own head was refused: ${JSON.stringify(ok)}`)
})

await test('a chat model, or a file with no readable header, passes the gate (and stops later, at the missing binary)', async () => {
  const file = path.join(tmp, 'qwen3.gguf')
  fs.writeFileSync(file, ggufHeader({ 'general.architecture': 'qwen3' }))
  for (const modelPath of [file, path.join(tmp, 'does-not-exist.gguf')]) {
    const r = await launchServer({ modelPath, port: 19080 }, launchDeps())
    assert(r.success === false && /not found/.test(r.error), `${modelPath}: ${JSON.stringify(r)}`)
  }
})

console.log('\n--- the Hub security scan ---')

await test('parseScan: a clean repo, named files, and an issue that names no file', () => {
  const clean = parseScan({ scansDone: true, filesWithIssues: [] })
  assert(clean.done && clean.flagged.length === 0 && clean.unattributed === 0, JSON.stringify(clean))
  const mixed = parseScan({ scansDone: true, filesWithIssues: ['a.gguf', { path: 'b/c.gguf', level: 'unsafe' }, { rfilename: 'a.gguf' }, { level: 'caution' }] })
  assert(mixed.flagged.join() === 'a.gguf,b/c.gguf' && mixed.unattributed === 1, JSON.stringify(mixed))
  assert(parseScan(null) === null && parseScan([]) === null && parseScan('x') === null, 'accepted junk')
  assert(parseScan({}).done === false, 'scansDone defaulted to true')
})

const ART = {
  id: 'm-Q4_K_M',
  files: [{ rfilename: 'Q4/m-Q4_K_M-00001-of-00002.gguf' }, { rfilename: 'Q4/m-Q4_K_M-00002-of-00002.gguf' }],
  projector: { rfilename: 'mmproj-F16.gguf' },
}

await test('artifactFlagged matches any part or the projector, by path or bare name', () => {
  assert(!artifactFlagged(ART, null) && !artifactFlagged(ART, parseScan({ filesWithIssues: [] })), 'flagged with no issues')
  assert(artifactFlagged(ART, parseScan({ filesWithIssues: ['Q4/m-Q4_K_M-00002-of-00002.gguf'] })), 'missed a later part')
  assert(artifactFlagged(ART, parseScan({ filesWithIssues: ['mmproj-F16.gguf'] })), 'missed the projector')
  assert(artifactFlagged(ART, parseScan({ filesWithIssues: ['m-Q4_K_M-00001-of-00002.gguf'] })), 'missed a bare name')
  assert(!artifactFlagged(ART, parseScan({ filesWithIssues: ['m-Q8_0.gguf'] })), 'flagged another quant')
})

await test('a download the scan flags is refused by the daemon, whatever the browser sent', async () => {
  const r = await startModelDownload(
    { repoId: 'someone/m-GGUF', revision: 'abc', artifact: ART },
    { resolveModelsDir: () => tmp, sendProgress: () => {}, scanRepo: async () => parseScan({ scansDone: true, filesWithIssues: ['mmproj-F16.gguf'] }) },
  )
  assert(r.ok === false && /security scan/.test(r.error), JSON.stringify(r))
})

await test('recommended publishers match case-insensitively; anyone else does not', () => {
  assert(isRecommendedPublisher('unsloth') && isRecommendedPublisher('Unsloth') && isRecommendedPublisher('qwen'), 'missed a recommended publisher')
  assert(!isRecommendedPublisher('dspark') && !isRecommendedPublisher(''), 'recommended a stranger')
})

const failed = results.filter(r => !r.pass).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
