// =============================================================================
// Tests for "Check fit" before a download: daemon/gguf-tensors.mjs (a GGUF
// tensor list and where each tensor lives), daemon/hub-fit.mjs (reading the
// headers from Hugging Face with range requests) and fit-calc's tensor tier.
// =============================================================================
// No network: a fake Hugging Face serves synthetic GGUF files and honours
// Range. The real-model numbers are recorded: the tensor split of
// unsloth/Qwen4-35B-A3B-GGUF UD-Q4_K_XL and of Ornith-1.5-9B-Q6_K as this
// reader computed it (2026-12-13), which equals what llama.cpp's planner
// (llama-fit-params b13002) reported for the same files on an RTX 3060.
//
// Run:  node scripts/test-hub-fit.mjs
// =============================================================================

const gt = await import('../daemon/gguf-tensors.mjs')
const hf = await import('../daemon/hub-fit.mjs')
const fc = await import('../daemon/fit-calc.mjs')
const models = await import('../daemon/ipc/models.mjs')
const lp = await import('../daemon/launch-profile-tool.mjs')
const nodeFs = await import('fs')
const nodePath = await import('path')
const os = await import('os')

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
function eq(a, b, message) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${message}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`)
}
function assert(cond, message) { if (!cond) throw new Error(message) }
const MiB = 1024 ** 2
const GiB = 1024 ** 3

// ---------------------------------------------------------------------------
// A GGUF writer: settings, then the tensor list, then (optionally) data.
// ---------------------------------------------------------------------------

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b }
const gstr = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u64(b.length), b]) }
/** kv: [key, 'str' | 'u32' | 'strs', value]; tensors: [name, bytes] in file order. */
function gguf({ kv = [], tensors = [], alignment = 32, version = 3 }) {
  const parts = [Buffer.from('GGUF'), u32(version), u64(tensors.length), u64(kv.length + (alignment !== 32 ? 1 : 0))]
  for (const [key, type, value] of kv) {
    parts.push(gstr(key))
    if (type === 'str') parts.push(u32(8), gstr(value))
    else if (type === 'u32') parts.push(u32(4), u32(value))
    else if (type === 'strs') parts.push(u32(9), u32(8), u64(value.length), ...value.map(gstr))
  }
  if (alignment !== 32) parts.push(gstr('general.alignment'), u32(4), u32(alignment))
  let offset = 0
  for (const [name, bytes] of tensors) {
    parts.push(gstr(name), u32(1), u64(bytes), u32(0), u64(offset))
    offset += Math.ceil(bytes / alignment) * alignment
  }
  const header = Buffer.concat(parts)
  const dataStart = Math.ceil(header.length / alignment) * alignment
  return { header, dataStart, fileSize: dataStart + offset }
}

const ARCH = [['general.architecture', 'str', 'qwen4exp'], ['qwen4exp.block_count', 'u32', 4], ['qwen4exp.nextn_predict_layers', 'u32', 1]]

await test('layout: settings walked, tensor list read, data start aligned', () => {
  const g = gguf({ kv: [...ARCH, ['tokenizer.ggml.tokens', 'strs', ['a', 'bb', 'ccc']]], tensors: [['token_embd.weight', 100], ['blk.0.attn_q.weight', 64]], alignment: 64 })
  const L = gt.parseGgufLayout(g.header)
  eq([L.complete, L.alignment, L.dataStart, L.tensors.map((t) => [t.name, t.offset])], [true, 64, g.dataStart, [['token_embd.weight', 0], ['blk.0.attn_q.weight', 128]]], 'layout')
  eq(L.dataStart % 64, 0, 'aligned')
})

await test('layout: a cut-off header asks for more; not GGUF, or a hostile count, is bad', () => {
  const g = gguf({ kv: ARCH, tensors: [['token_embd.weight', 100]] })
  eq(gt.parseGgufLayout(g.header.subarray(0, g.header.length - 3)), { complete: false, bad: false }, 'truncated')
  eq(gt.parseGgufLayout(Buffer.from('NOTAGGUF....')).bad, true, 'not GGUF')
  const hostile = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(10_000_000), u64(0)])
  eq(gt.parseGgufLayout(hostile).bad, true, 'ten million tensors')
  eq(gt.parseGgufLayout(Buffer.concat([Buffer.from('GGUF'), u32(9), u64(0), u64(0)])).bad, true, 'unknown version')
})

await test('sizes: from the offsets and the file size; offsets past the end are refused', () => {
  const g = gguf({ kv: ARCH, tensors: [['a', 100], ['b', 50]] })
  const L = gt.parseGgufLayout(g.header)
  eq(gt.tensorSizes(L, g.fileSize), [{ name: 'a', bytes: 128 }, { name: 'b', bytes: 64 }], 'sizes (padding included)')
  eq(gt.tensorSizes(L, g.dataStart + 100), null, 'a file too short for its tensors')
  eq(gt.tensorSizes(L, 10), null, 'smaller than the header')
})

await test('split: tables stay on the CPU, experts apart, the MTP block unloaded, a tied output on the GPU', () => {
  const t = [
    { name: 'token_embd.weight', bytes: 100 },
    { name: 'per_layer_token_embd.weight', bytes: 1000 },
    { name: 'blk.0.attn_q.weight', bytes: 10 },
    { name: 'blk.0.ffn_up_exps.weight', bytes: 40 },
    { name: 'blk.0.ffn_up_shexp.weight', bytes: 5 },
    { name: 'blk.3.attn_q.weight', bytes: 7 },
    { name: 'output.weight', bytes: 20 },
  ]
  eq(gt.splitTensors(t, { blockCount: 4, nextn: 1 }), { gpuBytes: 35, expertBytes: 40, coldBytes: 1100, unloadedBytes: 7, tensorCount: 7 }, 'split')
  const tied = gt.splitTensors(t.filter((x) => x.name !== 'output.weight'), { blockCount: 4, nextn: 0 })
  eq([tied.gpuBytes, tied.unloadedBytes], [100 + 10 + 5 + 7, 0], 'tied: token_embd also on the GPU; no MTP block')
})

// ---------------------------------------------------------------------------
// fit-calc's tensor tier, on the recorded real splits
// ---------------------------------------------------------------------------

// Qwen4-35B-A3B UD-Q4_K_XL, read off Hugging Face: equals the planner's
// CUDA model buffer (22,724 MiB), its --cpu-moe buffer (2,324) and Host (11,259).
const QWEN4_SPLIT = { gpuBytes: 2324 * MiB, expertBytes: 20400 * MiB, coldBytes: 11259 * MiB, unloadedBytes: 566 * MiB, tensorCount: 912 }
const QWEN4_GEOMETRY = { ints: { block_count: 41, embedding_length: 2048, 'attention.head_count': 16, 'attention.head_count_kv': 2, 'attention.key_length': 256, 'attention.value_length': 256, expert_count: 256, expert_used_count: 8, full_attention_interval: 4, nextn_predict_layers: 1, 'ssm.inner_size': 4096, 'ssm.state_size': 128, 'ssm.conv_kernel': 4, 'ssm.group_count': 16, 'attention.indexer.head_count': 4, 'attention.indexer.key_length': 128 }, arrays: {}, vocabSize: 248320 }
const HW = { memory: { total: 31.9 }, gpu: { name: 'RTX 3060', vram: 12288, devices: [{ id: 'CUDA0', backend: 'CUDA', name: 'RTX 3060', totalMb: 12288 }] }, cpu: { cores: 8, threads: 16 } }

await test('indexer: Qwen4\'s sparse-attention keys are costed (the arithmetic was 20% under the planner)', () => {
  const geo = fc.modelGeometry(QWEN4_GEOMETRY)
  eq([geo.indexerKeyBytesPerToken, fc.kvBytesPerToken(geo, 'off')], [10 * 4 * 128 * 2, 20480 + 10240], 'per token')
  assert(fc.kvBytesPerToken(geo, 'off') >= 25600, 'at or above the planner\'s measured 25,600 bytes a token')
  eq(fc.modelGeometry({ ints: { block_count: 4, 'attention.head_count': 4, embedding_length: 512 } }).indexerKeyBytesPerToken, 0, 'none without an indexer')
})

await test('tensor tier: Qwen4 Q4 on a 12 GB GPU + 32 GB RAM runs at 64K with experts in RAM', () => {
  const geometry = fc.modelGeometry(QWEN4_GEOMETRY)
  const measured = fc.tensorMeasured({ split: QWEN4_SPLIT, geometry, kvCache: 'balanced' })
  eq([measured.weightsBytes, measured.denseBytes, measured.coldBytes, measured.source], [22724 * MiB, 2324 * MiB, 11259 * MiB, 'tensors'], 'the planner\'s weight terms')
  const fit = fc.fitContext({ geometry, hw: HW, kvCache: 'balanced', targetCtx: hf.CHECK_CTX, trainedCtx: 1048576, measured })
  eq([fit.verdict, fit.ctx, fit.confidence, hf.CHECK_CTX], ['experts-offload', 65536, 'tensors', 65536], 'verdict, at the check\'s 64K')
  assert(fit.reasons.includes('from-tensor-list') && fit.reasons.includes('tables-read-from-disk'), fit.reasons.join(','))
  assert(!fit.reasons.includes('measured-by-llama-cpp') && !fit.reasons.includes('compute-upper-bound'), 'not the planner\'s reasons')
  assert(fit.reasons.includes('hybrid-attention'), 'the arithmetic\'s context reasons still apply')
  const p = hf.placement(fit)
  assert(p.gpuBytes <= fit.budget.gpuBytes && p.ramBytes > 0 && p.diskBytes === 11259 * MiB, JSON.stringify(p))
  return `GPU ${(p.gpuBytes / GiB).toFixed(1)} GB, RAM ${(p.ramBytes / GiB).toFixed(1)}, disk ${(p.diskBytes / GiB).toFixed(1)}`
})

await test('tensor tier: the same file summed as size alone would not fit RAM (the old grey bar)', () => {
  const total = QWEN4_SPLIT.gpuBytes + QWEN4_SPLIT.expertBytes + QWEN4_SPLIT.coldBytes + QWEN4_SPLIT.unloadedBytes
  assert(total > HW.memory.total * GiB, 'the download is bigger than RAM')
})

await test('placement: a CPU-only machine counts the tables in RAM, as the verdict does', () => {
  const geometry = fc.modelGeometry(QWEN4_GEOMETRY)
  const measured = fc.tensorMeasured({ split: QWEN4_SPLIT, geometry, kvCache: 'off' })
  const fit = fc.fitContext({ geometry, hw: { memory: { total: 64 }, gpu: {} }, kvCache: 'off', targetCtx: 8192, measured })
  const p = hf.placement(fit)
  eq([p.gpuBytes, p.diskBytes, p.ramBytes > QWEN4_SPLIT.coldBytes], [0, 0, true], 'all in RAM')
})

// ---------------------------------------------------------------------------
// Reading headers from a fake Hugging Face
// ---------------------------------------------------------------------------

/** A fake Hub: files by URL path, Range honoured unless `ignoreRange`. Records every request. */
function fakeHub(files, { ignoreRange = false, status = null, redirect = null } = {}) {
  const calls = []
  const fetchImpl = async (url, { headers }) => {
    const u = new URL(url)
    calls.push({ url, range: headers.Range })
    if (redirect && u.hostname === 'huggingface.co') return new Response(null, { status: 302, headers: { location: redirect } })
    if (status) return new Response('no', { status })
    const file = files[decodeURIComponent(u.pathname)]
    if (!file) return new Response('missing', { status: 404 })
    const m = /^bytes=(\d+)-(\d+)$/.exec(headers.Range ?? '')
    if (ignoreRange || !m) {
      let sent = 0
      const body = new ReadableStream({
        pull(c) {
          if (sent >= file.length) { c.close(); return }
          const chunk = file.subarray(sent, sent + 1 * MiB)
          sent += chunk.length
          calls.at(-1).sent = sent
          c.enqueue(chunk)
        },
      })
      return new Response(body, { status: 200, headers: { 'content-length': String(file.length) } })
    }
    const start = Number(m[1])
    if (start >= file.length) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${file.length}` } })
    const end = Math.min(Number(m[2]), file.length - 1)
    return new Response(file.subarray(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${file.length}` } })
  }
  return { fetchImpl, calls }
}

const REPO = 'unsloth/Tiny-GGUF'
const REV = 'abc123'
const path = (name) => `/${REPO}/resolve/${REV}/${name}`
/** A whole file: header, then zero bytes for the data. */
const fileOf = (g) => Buffer.concat([g.header, Buffer.alloc(g.fileSize - g.header.length)])

// A small model whose header is past FIRST_READ: a tokenizer of 5 MB.
const BIG_TOKENIZER = ['x'.repeat(5 * MiB)]
const MODEL_KV = [
  ['general.architecture', 'str', 'llama'], ['llama.block_count', 'u32', 2], ['llama.context_length', 'u32', 8192],
  ['llama.embedding_length', 'u32', 256], ['llama.attention.head_count', 'u32', 4],
  ['tokenizer.ggml.tokens', 'strs', BIG_TOKENIZER],
]
const MODEL = gguf({ kv: MODEL_KV, tensors: [['token_embd.weight', 4096], ['blk.0.attn_q.weight', 1024], ['blk.1.attn_q.weight', 1024], ['output.weight', 4096]] })
const MODEL_FILE = fileOf(MODEL)
const ARTIFACT = { id: 'Q4', files: [{ rfilename: 'tiny-Q4.gguf', size: 1, shardIndex: null }], projector: null }

await test('read: the header grows by doubling until the tensor list ends, and no further', async () => {
  const hub = fakeHub({ [path('tiny-Q4.gguf')]: MODEL_FILE })
  const h = await hf.readHeader(`https://huggingface.co${path('tiny-Q4.gguf')}`, { fetchImpl: hub.fetchImpl })
  eq([h.layout.complete, h.layout.tensors.length, h.fileSize], [true, 4, MODEL.fileSize], 'read')
  eq(hub.calls.map((c) => c.range), [`bytes=0-${hf.FIRST_READ - 1}`, `bytes=${hf.FIRST_READ}-${2 * hf.FIRST_READ - 1}`], 'two reads: 4 MB, then the next 4')
})

await test('read: a server that ignores Range is read only as far as asked', async () => {
  const big = Buffer.concat([MODEL_FILE, Buffer.alloc(40 * MiB)])
  const hub = fakeHub({ [path('tiny-Q4.gguf')]: big }, { ignoreRange: true })
  let err = null
  try { await hf.readHeader(`https://huggingface.co${path('tiny-Q4.gguf')}`, { fetchImpl: hub.fetchImpl }) } catch (e) { err = e }
  assert(hub.calls[0].sent <= hf.FIRST_READ + MiB, `pulled ${hub.calls[0].sent} bytes of ${big.length}`)
  assert(err && /HTTP 200/.test(err.message), 'the second read is refused, not taken as the whole file')
})

await test('read: a redirect off Hugging Face is refused; a gated file says so', async () => {
  const off = fakeHub({}, { redirect: 'https://evil.example/x.gguf' })
  const r1 = await hf.checkHubFit({ repoId: REPO, revision: REV, artifact: ARTIFACT }, { hardware: async () => HW, fetchImpl: off.fetchImpl })
  assert(!r1.ok && /not an approved address/.test(r1.error), r1.error)
  eq(off.calls.length, 1, 'the off-site address was never requested')
  const gated = fakeHub({}, { status: 403 })
  const r2 = await hf.checkHubFit({ repoId: REPO, revision: 'r2', artifact: ARTIFACT }, { hardware: async () => HW, fetchImpl: gated.fetchImpl })
  assert(!r2.ok && /Hugging Face account/.test(r2.error), r2.error)
})

await test('check: a verdict for the quant; sizes from Content-Range, not the request', async () => {
  hf._clearHubFits()
  const hub = fakeHub({ [path('tiny-Q4.gguf')]: MODEL_FILE })
  const r = await hf.checkHubFit({ repoId: REPO, revision: REV, artifact: ARTIFACT }, { hardware: async () => HW, fetchImpl: hub.fetchImpl })
  assert(r.ok, r.error)
  eq([r.fit.verdict, r.fit.ctx, r.fit.confidence, r.fit.targetCtx, r.fit.kvCache], ['comfortable', 8192, 'tensors', hf.CHECK_CTX, hf.CHECK_KV], 'verdict, capped to the trained 8K')
  eq(r.fit.diskBytes, 4096, 'token_embd read from disk (the request said the file was 1 byte)')
  assert(r.fit.headerBytes >= MODEL.header.length && r.fit.headerBytes <= 2 * hf.FIRST_READ, String(r.fit.headerBytes))
})

await test('check: shards in order, each read; a second check reads nothing; a failure is not kept', async () => {
  hf._clearHubFits()
  const s1 = gguf({ kv: MODEL_KV, tensors: [['blk.0.attn_q.weight', 1024], ['blk.1.attn_q.weight', 1024], ['output.weight', 4096]] })
  const s2 = gguf({ kv: [['split.no', 'u32', 1]], tensors: [['token_embd.weight', 4096]] })
  const files = { [path('m-00001-of-00002.gguf')]: fileOf(s1), [path('m-00002-of-00002.gguf')]: fileOf(s2) }
  const artifact = { id: 'm', files: [{ rfilename: 'm-00002-of-00002.gguf', shardIndex: 2 }, { rfilename: 'm-00001-of-00002.gguf', shardIndex: 1 }] }
  const hub = fakeHub(files)
  const r1 = await hf.checkHubFit({ repoId: REPO, revision: REV, artifact }, { hardware: async () => HW, fetchImpl: hub.fetchImpl })
  assert(r1.ok, r1.error)
  assert(/00001/.test(hub.calls[0].url), 'shard 1 first (its header has the settings)')
  eq(r1.fit.diskBytes, 4096, 'the table in shard 2 is counted')
  const n = hub.calls.length
  await hf.checkHubFit({ repoId: REPO, revision: REV, artifact }, { hardware: async () => HW, fetchImpl: hub.fetchImpl })
  eq(hub.calls.length, n, 'cached')

  const broken = fakeHub({})
  const bad = { id: 'x', files: [{ rfilename: 'gone.gguf' }] }
  const f1 = await hf.checkHubFit({ repoId: REPO, revision: REV, artifact: bad }, { hardware: async () => HW, fetchImpl: broken.fetchImpl })
  await hf.checkHubFit({ repoId: REPO, revision: REV, artifact: bad }, { hardware: async () => HW, fetchImpl: broken.fetchImpl })
  assert(!f1.ok && /HTTP 404/.test(f1.error), f1.error)
  eq(broken.calls.length, 2, 'asked again after a failure')
})

await test('check: refused before any request: bad id, revision, names, or no hardware', async () => {
  const hub = fakeHub({})
  const go = (req, hw = HW) => hf.checkHubFit(req, { hardware: async () => hw, fetchImpl: hub.fetchImpl })
  const bad = [
    await go({ repoId: '../etc', revision: REV, artifact: ARTIFACT }),
    await go({ repoId: REPO, revision: '..', artifact: ARTIFACT }),
    await go({ repoId: REPO, revision: null, artifact: ARTIFACT }),
    await go({ repoId: REPO, revision: REV, artifact: { files: [{ rfilename: '../../secret.gguf' }] } }),
    await go({ repoId: REPO, revision: REV, artifact: { files: [{ rfilename: 'readme.md' }] } }),
    await go({ repoId: REPO, revision: REV, artifact: { files: [] } }),
    await go({ repoId: REPO, revision: REV, artifact: { files: Array.from({ length: hf.MAX_FILES + 1 }, (_, i) => ({ rfilename: `m${i}.gguf` })) } }),
    await go({ repoId: REPO, revision: REV, artifact: ARTIFACT }, null),
  ]
  eq(bad.map((r) => r.ok), bad.map(() => false), 'all refused')
  eq(hub.calls.length, 0, 'nothing requested')
})

await test('ipc: models:check-fit refuses a non-object and passes the request through', async () => {
  eq((await models.checkModelFit('x', {})).ok, false, 'not an object')
  let seen = null
  const r = await models.checkModelFit({ repoId: REPO }, {}, { check: async (req, deps) => { seen = [req.repoId, typeof deps.hardware]; return { ok: true, fit: { verdict: 'tight' } } } })
  eq([r.ok, seen], [true, [REPO, 'function']], 'through')
  assert(typeof models.modelsHandlers({})['models:check-fit'] === 'function', 'registered on the control plane')
})

// ---------------------------------------------------------------------------
// The same split for files on disk: launch profiles' fallback
// ---------------------------------------------------------------------------

const TMP = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'redstart-hub-fit-'))
const write = (name, g) => { const p = nodePath.join(TMP, name); nodeFs.writeFileSync(p, fileOf(g)); return p }

await test('local: a header past the first read is read in growing chunks; parts summed; not GGUF is null', () => {
  gt._clearLocalSplits()
  const s1 = gguf({ kv: MODEL_KV, tensors: [['blk.0.attn_q.weight', 1024], ['blk.1.attn_q.weight', 1024], ['output.weight', 4096]] })
  const s2 = gguf({ kv: [['split.no', 'u32', 1]], tensors: [['per_layer_token_embd.weight', 8192]] })
  const paths = [write('loc-00001-of-00002.gguf', s1), write('loc-00002-of-00002.gguf', s2)]
  const read = gt.readFileLayout(paths[0])
  eq([read?.layout.complete, read?.layout.tensors.length], [true, 3], 'shard 1, header over 4 MB')
  eq(gt.readLocalSplit(paths, { blockCount: 2, nextn: null }), { gpuBytes: 1024 + 1024 + 4096, expertBytes: 0, coldBytes: 8192, unloadedBytes: 0, tensorCount: 4 }, 'split')
  nodeFs.writeFileSync(nodePath.join(TMP, 'junk.gguf'), 'not a model at all')
  eq([gt.readFileLayout(nodePath.join(TMP, 'junk.gguf')), gt.readLocalSplit([nodePath.join(TMP, 'gone.gguf')], {})], [null, null], 'unreadable')
})

await test('local: read once per file version; a changed file is read again', () => {
  gt._clearLocalSplits()
  const p = write('cache.gguf', MODEL)
  let opens = 0
  const fsImpl = { ...nodeFs, openSync: (...a) => { opens++; return nodeFs.openSync(...a) } }
  gt.readLocalSplit([p], { blockCount: 2, nextn: null }, { fsImpl })
  gt.readLocalSplit([p], { blockCount: 2, nextn: null }, { fsImpl })
  eq(opens, 1, 'cached')
  nodeFs.utimesSync(p, new Date(), new Date(Date.now() + 5000))
  gt.readLocalSplit([p], { blockCount: 2, nextn: null }, { fsImpl })
  eq(opens, 2, 'a new modified time is a new file')
})

// propose_launch_profile: llama.cpp's planner, then the tensor list, then size alone.
const Q4 = 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'
const Q4_META = { architecture: 'qwen4exp', contextLength: 1048576, geometry: QWEN4_GEOMETRY }
function proposalReaders(extra) {
  const dir = nodePath.resolve('/Models')
  const sizes = { [nodePath.join(dir, Q4)]: 24718000000, [nodePath.join(dir, Q4.replace('00001-of', '00002-of'))]: 11521000000 }
  return {
    modelsDir: () => dir,
    readProfiles: () => ({ profiles: {} }),
    writeProfiles: () => {},
    lastHardware: () => HW,
    scanHardware: async () => HW,
    readMeta: () => Q4_META,
    statFile: (p) => { if (!(p in sizes)) throw new Error('ENOENT'); return { size: sizes[p], isFile: () => true } },
    projectorFor: () => null,
    measured: () => null,
    ...extra,
  }
}
const AGENT = { name: 'Qwen4 agent', model: Q4, useCase: 'agent', contextTarget: 65536 }

await test('propose: no planner, so the tensor list answers (Qwen4 keeps 64K, experts in RAM)', () => {
  const seen = []
  const p = lp.computeProposal(AGENT, proposalReaders({ tensorSplit: (paths, geo) => { seen.push([paths.map((x) => nodePath.basename(x)), geo]); return QWEN4_SPLIT } }))
  eq([p.ok, p.fit.confidence, p.fit.verdict, p.profile.ctxSize], [true, 'tensors', 'experts-offload', 65536], 'proposal')
  eq(seen, [[[Q4, Q4.replace('00001-of', '00002-of')], { blockCount: 41, nextn: 1 }]], 'both parts, part 1 first, with the MTP count')
  assert(p.fit.reasons.includes('from-tensor-list') && p.fit.reasons.includes('tables-read-from-disk'), p.fit.reasons.join(','))
})

await test('propose: size alone (the last resort) is what the tensor list replaces', () => {
  const p = lp.computeProposal(AGENT, proposalReaders({ tensorSplit: () => null }))
  assert(p.fit.confidence === 'exact' && p.fit.verdict !== 'experts-offload', `${p.fit.confidence} ${p.fit.verdict}`)
  assert(!p.ok || p.profile.ctxSize < 65536, 'the n-gram table counted as weights costs context')
})

await test('propose: the planner, when it has a measurement, is used and the files are not read', () => {
  let read = 0
  const planner = { ...fc.tensorMeasured({ split: QWEN4_SPLIT, geometry: fc.modelGeometry(QWEN4_GEOMETRY), kvCache: 'balanced' }), source: 'planner' }
  const p = lp.computeProposal(AGENT, proposalReaders({ measured: () => planner, tensorSplit: () => { read++; return null } }))
  eq([p.fit.confidence, read], ['measured', 0], 'planner first')
})

nodeFs.rmSync(TMP, { recursive: true, force: true })

const passed = results.filter((r) => r.pass).length
console.log(`\n${passed}/${results.length} passed`)
if (passed !== results.length) process.exit(1)
