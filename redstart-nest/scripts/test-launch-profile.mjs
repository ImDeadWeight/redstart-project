#!/usr/bin/env node
// =============================================================================
// propose_launch_profile (redstart-info plan piece 4): the assistant saves a
// NEW launch profile Nest computed, after an administrator approves it.
// =============================================================================
// What is pinned here (plan, piece 4 "Tests"):
//   - administrators only, or anyone with sign-in off; not offered to others
//   - never overwrites (any case), never takes a path, never takes a number
//     or additionalArgs from the model
//   - the context is clamped to the trained context and to what fits
//   - a model that will not fit is refused with the calculator's reasons
//   - every save needs its own approval ('always'; no standing grant)
//   - the card's summary is the computed profile, and the saved profile is
//     exactly what it said; the preview route gives the same text
//   - deferred by default (search_tools), named in the launch-profiles page
//
// Run:  node scripts/test-launch-profile.mjs
// =============================================================================

import { register } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-launch-profile-test-'))
process.env.REDSTART_TEST_USERDATA_DIR = tmpDir
register('./auth-test-loader.mjs', import.meta.url)
await import('./electron-stub.mjs')

const tool = await import('../daemon/launch-profile-tool.mjs')
const defs = await import('../daemon/tools-definitions.mjs')
const ledger = await import('../daemon/approval-ledger.mjs')
const grants = await import('../daemon/approval-grants.mjs')
const { memoryKey } = await import('../daemon/memory-storage.mjs')
const { inferenceThreads } = await import('../daemon/ipc/profiles.mjs')
const { deferredCapabilities, isDeferredTool, DEFERRED_BY_DEFAULT } = await import('../daemon/tool-deferral.mjs')
const { CAPABILITY_CONFIG_KEY } = await import('../daemon/permissions.mjs')
const logger = await import('../daemon/logger.mjs')
const auth = await import('../daemon/auth.mjs')
logger.initLogger(path.join(tmpDir, 'logs'))

const __dirname = path.dirname(fileURLToPath(import.meta.url))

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
function eq(a, b, what) { assert(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`) }

// ---------------------------------------------------------------------------
// Fixtures: a models folder of synthesized GGUF headers, sized like the real
// files through the statFile seam.
// ---------------------------------------------------------------------------

const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b }
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b }
const gstr = (s) => { const bytes = Buffer.from(s, 'utf8'); return Buffer.concat([u64(bytes.length), bytes]) }
function gguf(arch, ints, vocab) {
  const kvs = [[`general.architecture`, 'str', arch], ...Object.entries(ints).map(([k, v]) => [`${arch}.${k}`, 'u32', v])]
  const parts = [Buffer.from('GGUF', 'ascii'), u32(3), u64(0), u64(kvs.length + 1)]
  for (const [key, type, value] of kvs) {
    parts.push(gstr(key))
    if (type === 'str') parts.push(u32(8), gstr(value))
    else parts.push(u32(4), u32(value))
  }
  parts.push(gstr('tokenizer.ggml.tokens'), u32(9), u32(8), u64(vocab))
  return Buffer.concat(parts)
}
const QWEN3 = { block_count: 36, context_length: 262144, embedding_length: 2560, 'attention.head_count': 32, 'attention.head_count_kv': 8, 'attention.key_length': 128, 'attention.value_length': 128 }
const SMALL_TRAINED = { ...QWEN3, context_length: 40960 }
const QWEN36 = { block_count: 41, context_length: 262144, embedding_length: 2048, 'attention.head_count': 16, 'attention.head_count_kv': 2, expert_count: 256, expert_used_count: 8, 'attention.key_length': 256, 'attention.value_length': 256, 'ssm.conv_kernel': 4, 'ssm.state_size': 128, 'ssm.group_count': 16, 'ssm.inner_size': 4096, full_attention_interval: 4 }

const modelsDir = path.join(tmpDir, 'models')
fs.mkdirSync(modelsDir)
const SIZES = {}
function model(name, arch, ints, size, vocab = 151936) {
  fs.writeFileSync(path.join(modelsDir, name), gguf(arch, ints, vocab))
  SIZES[name] = size
}
model('Qwen3-4B-Q4_K_M.gguf', 'qwen3', QWEN3, 2546340960)
model('Old-4B-Q4_K_M.gguf', 'qwen3', SMALL_TRAINED, 2546340960)
model('Qwen3.6-35B-A3B-Q4.gguf', 'qwen35moe', QWEN36, 22853663008, 248320)
model('Huge-70B-00001-of-00002.gguf', 'llama', { block_count: 80, context_length: 131072, embedding_length: 8192, 'attention.head_count': 64, 'attention.head_count_kv': 8 }, 30 * 1024 ** 3)
model('Huge-70B-00002-of-00002.gguf', 'llama', {}, 12 * 1024 ** 3)
model('Split-00001-of-00003.gguf', 'qwen3', QWEN3, 1024 ** 3)
model('Split-00002-of-00003.gguf', 'qwen3', {}, 1024 ** 3)
model('mmproj-Qwen3-F16.gguf', 'clip', {}, 600 * 1024 ** 2)
model('bge-small-en-v1.5-f16.gguf', 'bert', { block_count: 12, 'attention.head_count': 12, embedding_length: 384 }, 67308128)
fs.writeFileSync(path.join(modelsDir, 'Partial-8B.gguf.part'), 'x')

const statFile = (p) => {
  const st = fs.statSync(p)
  const size = SIZES[path.basename(p)]
  return { size: size ?? st.size, isFile: () => st.isFile() }
}

// An RTX 3060 in a 32 GB machine; a 16 GB laptop with no usable GPU.
const HW_3060 = { cpu: { name: 'Ryzen 7', cores: 8, threads: 16 }, memory: { total: 32 }, gpu: { vram: 12288, devices: [{ id: 'CUDA0', backend: 'CUDA', totalMb: 12288, freeMb: 1000 }] } }
const HW_LAPTOP = { cpu: { cores: 4, threads: 8 }, memory: { total: 16 }, gpu: { devices: [] } }

let store
let hardware
function readersFor() {
  return {
    modelsDir: () => modelsDir,
    readProfiles: () => structuredClone(store),
    writeProfiles: (d) => { store = structuredClone(d) },
    lastHardware: () => hardware,
    scanHardware: async () => { hardware = HW_3060; return hardware },
    statFile,
  }
}
function reset({ hw = HW_3060 } = {}) {
  store = {
    profiles: { 'Productivity': { name: 'Productivity', modelPath: path.join(modelsDir, 'Qwen3-4B-Q4_K_M.gguf'), ctxSize: 16384 } },
    last: { profile: 'Productivity', config: { port: 19500, tools: { enabled: true, activeToolIds: ['memory'], retrieval: { enabled: true } } } },
  }
  hardware = hw
  tool._setReaders(readersFor())
}
reset()

const OWNER = { id: 'owner-1', username: 'owner', tier: 'owner' }
const USER = { id: 'user-2', username: 'pat', tier: 'user', roleIds: [] }
const CFG = { launchProfiles: { enabled: true } }
const call = (args, account = OWNER, cfg = CFG) => tool.callTool(tool.TOOL_NAME, args, cfg, { account })
const text = (r) => r.content.map((c) => c.text).join('\n')
const ARGS = { name: 'Chat 4B', model: 'Qwen3-4B-Q4_K_M.gguf', useCase: 'agent' }

console.log('\n-- who, and how it is offered --')

await test('administrators only: a user is refused and nothing is written', async () => {
  const before = JSON.stringify(store)
  const r = await call(ARGS, USER)
  assert(r.isError && /Only an administrator/.test(text(r)), text(r))
  eq(JSON.stringify(store), before, 'store')
})

await test('hasAssistantAdminAccess (also mcp-server configFor and redstart_info): admins, or anyone with sign-in off', async () => {
  try {
    auth.setAuthRequired(true)
    eq([OWNER, USER, null].map(auth.hasAssistantAdminAccess), [true, false, false], 'sign-in on')
    auth.setAuthRequired(false)
    eq([OWNER, USER, null].map(auth.hasAssistantAdminAccess), [true, false, true], 'sign-in off')
  } finally {
    auth.setAuthRequired(true)
  }
})

await test('no account with sign-in ON is refused (broken plumbing, not auth off)', async () => {
  auth.setAuthRequired(true)
  const r = await call(ARGS, null)
  assert(r.isError && /Only an administrator/.test(text(r)), text(r))
})

await test('with sign-in off, anyone can save a profile (user, 2026-12-03)', async () => {
  reset()
  auth.setAuthRequired(false)
  try {
    const r = await call({ ...ARGS, name: 'Auth off 4B' }, null)
    assert(!r.isError, text(r))
    assert(store.profiles['Auth off 4B'], 'not saved')
  } finally {
    auth.setAuthRequired(true)
    reset()
  }
})

await test('switched off: not listed, and a direct call is refused', async () => {
  eq(tool.toolDefs({ launchProfiles: { enabled: false } }), [], 'defs')
  eq(tool.toolDefs({}), [], 'absent config')
  const r = await call(ARGS, OWNER, { launchProfiles: { enabled: false } })
  assert(r.isError && /switched off/.test(text(r)), text(r))
  eq(tool.toolDefs(CFG).map((t) => t.name), ['propose_launch_profile'], 'listed when on')
})

await test('its own capability, deferred by default (found through search_tools, plan U9)', () => {
  eq(defs.capabilityForTool('propose_launch_profile'), 'launch_profiles', 'capability')
  assert(DEFERRED_BY_DEFAULT.includes('launch_profiles'), 'not deferred by default')
  const deferred = deferredCapabilities({ builtinIds: defs.BUILTIN_CAPABILITIES.map((c) => c.id), pluginIds: [] })
  assert(isDeferredTool('propose_launch_profile', { deferredCapabilities: deferred }, defs.capabilityForTool), 'not deferred')
  eq(CAPABILITY_CONFIG_KEY.launch_profiles, 'launchProfiles', 'config key')
})

await test('on by default in the gateway config; an explicit false turns it off', async () => {
  const { buildGatewayConfig } = await import('../daemon/gateway-config.mjs')
  eq(buildGatewayConfig({ tools: { enabled: true, activeToolIds: [] } }).launchProfiles, { enabled: true }, 'default')
  eq(buildGatewayConfig({ tools: { enabled: true, activeToolIds: [], launchProfilesEnabled: false } }).launchProfiles, { enabled: false }, 'off')
})

console.log('\n-- the approval: every save is its own decision (U8) --')

await test("the rule is 'always' and the server enforces it", () => {
  eq([defs.classifyTool('propose_launch_profile'), defs.approvalRule('propose_launch_profile'), defs.isApprovalEnforced('propose_launch_profile')], ['write', 'always', true], 'class, rule, enforced')
})

await test('no standing grant can be added for it', () => {
  const r = grants.addGrant(memoryKey(OWNER), 'propose_launch_profile', { source: 'card' })
  assert(!r.ok, 'a grant was added')
})

await test('the server opens a pending approval whose summary is the computed profile', async () => {
  const { approvalGate } = await import('../daemon/mcp-server.mjs')
  const g = approvalGate('propose_launch_profile', ARGS, undefined, { account: OWNER })
  assert(!g.ok && g.pending, 'no pending approval')
  eq(g.pending.summary, tool.summarize(tool.computeProposal(ARGS, readersFor())), 'summary')
  assert(/^Save profile "Chat 4B": Qwen3-4B-Q4_K_M\.gguf, ctx 32768, memory saving Balanced, 8 threads, batch 512; fits in GPU memory$/.test(g.pending.summary), g.pending.summary)
})

console.log('\n-- what the model may and may not say --')

await test('a valid proposal: Nest fills in every number, additionalArgs empty, GPU layers unset', () => {
  const p = tool.computeProposal(ARGS, readersFor())
  assert(p.ok, p.error)
  const pr = p.profile
  eq([pr.ctxSize, pr.batchSize, pr.threads, pr.port, pr.host, pr.kvCache, pr.additionalArgs, pr.createdBy],
    [32768, 512, inferenceThreads(HW_3060.cpu), 19500, '127.0.0.1', 'balanced', '', 'assistant'], 'fields')
  assert(!('gpuLayers' in pr) && !('nCpuMoe' in pr), 'gpuLayers / nCpuMoe set')
  eq(pr.modelPath, path.join(modelsDir, 'Qwen3-4B-Q4_K_M.gguf'), 'modelPath')
  eq(pr.tools, store.last.config.tools, 'the launcher\'s tools come along')
})

await test('any argument but the five is refused, so numbers are never the model\'s', () => {
  for (const extra of [{ additionalArgs: '--rpc 1.2.3.4:50052' }, { threads: 64 }, { gpuLayers: 99 }, { ctxSize: 999999 }, { modelPath: 'C:/x.gguf' }]) {
    const p = tool.computeProposal({ ...ARGS, ...extra }, readersFor())
    assert(!p.ok && /Unknown argument/.test(p.error), `${JSON.stringify(extra)}: ${p.error}`)
  }
})

await test('a path is refused; only a file name from the models folder', () => {
  for (const m of ['C:/Models/Qwen3-4B-Q4_K_M.gguf', '..\\Qwen3-4B-Q4_K_M.gguf', '/etc/passwd', 'sub/Qwen3-4B-Q4_K_M.gguf', path.join(modelsDir, 'Qwen3-4B-Q4_K_M.gguf')]) {
    const p = tool.computeProposal({ ...ARGS, model: m }, readersFor())
    assert(!p.ok && /is a path/.test(p.error), `${m}: ${p.error}`)
  }
})

await test('not a chat model: projector, embedding model, unfinished download, later shard, missing, header role', () => {
  const cases = [
    ['mmproj-Qwen3-F16.gguf', /vision projector/],
    ['bge-small-en-v1.5-f16.gguf', /embedding model/],
    ['Partial-8B.gguf.part', /unfinished download/],
    ['Huge-70B-00002-of-00002.gguf', /later part/],
    ['Nope-7B.gguf', /No model named/],
    ['Split-00001-of-00003.gguf', /part 3 is missing/],
    ['Qwen3-4B-Q4_K_M', /not a model file name/],
  ]
  for (const [m, re] of cases) {
    const p = tool.computeProposal({ ...ARGS, model: m }, readersFor())
    assert(!p.ok && re.test(p.error), `${m}: ${p.error}`)
  }
})

await test('a split model is weighed by all its parts', () => {
  const r = tool.resolveModelFile(modelsDir, 'Huge-70B-00001-of-00002.gguf', (p) => ({ architecture: 'llama', geometry: {} }), statFile)
  eq(r.weightsBytes, 42 * 1024 ** 3, 'both parts')
})

await test('bad useCase, kvCache, contextTarget and name are refused', () => {
  const bad = [{ useCase: 'gaming' }, { kvCache: 'turbo' }, { contextTarget: -5 }, { contextTarget: 'lots' }, { name: '' }, { name: 'x'.repeat(65) }, { name: 'a\nb' }]
  for (const b of bad) {
    const p = tool.computeProposal({ ...ARGS, ...b }, readersFor())
    assert(!p.ok, `${JSON.stringify(b)} accepted`)
  }
})

console.log('\n-- never overwrites, never deletes --')

await test('an existing name is refused, in any case, and nothing is written', async () => {
  for (const name of ['Productivity', 'productivity', 'PRODUCTIVITY']) {
    const before = JSON.stringify(store)
    const r = await call({ ...ARGS, name })
    assert(r.isError && /already exists/.test(text(r)), text(r))
    eq(JSON.stringify(store), before, 'store')
  }
})

await test('a save adds one profile and touches nothing else', async () => {
  reset()
  const before = structuredClone(store)
  const r = await call(ARGS)
  assert(!r.isError, text(r))
  eq(Object.keys(store.profiles), ['Productivity', 'Chat 4B'], 'profiles')
  eq(store.profiles.Productivity, before.profiles.Productivity, 'the other profile')
  eq(store.last, before.last, 'the launcher\'s working settings')
  assert(/saved, not launched/.test(text(r)), 'says it was not launched')
})

await test('the saved profile is exactly what the card said', async () => {
  reset()
  const args = { name: 'Docs', model: 'Qwen3-4B-Q4_K_M.gguf', useCase: 'long_documents', kvCache: 'aggressive' }
  const summary = ledger.approvalSummary('propose_launch_profile', args)
  const r = await call(args)
  assert(!r.isError, text(r))
  const saved = store.profiles.Docs
  const m = /ctx (\d+).*memory saving (\w+), (\d+) threads, batch (\d+)/.exec(summary)
  assert(m, summary)
  eq([saved.ctxSize, saved.kvCache, saved.threads, saved.batchSize], [Number(m[1]), 'aggressive', Number(m[3]), Number(m[4])], 'saved vs card')
  eq(m[2], 'Maximum', 'preset named as the launcher names it')
})

await test('the same name made in the launcher between card and save is not overwritten', async () => {
  reset()
  const r1 = await call({ ...ARGS, name: 'Race' })
  assert(!r1.isError, text(r1))
  const r2 = await call({ ...ARGS, name: 'race' })
  assert(r2.isError && /already exists/.test(text(r2)), text(r2))
})

console.log('\n-- the numbers come from the fit calculator --')

await test('the context is capped to what the model was trained for', () => {
  reset()
  const p = tool.computeProposal({ ...ARGS, model: 'Old-4B-Q4_K_M.gguf', contextTarget: 131072 }, readersFor())
  assert(p.ok, p.error)
  eq(p.profile.ctxSize, 40960, 'ctx')
  assert(p.fit.reasons.includes('ctx-capped-to-trained'), p.fit.reasons.join())
  assert(/ctx 40960 \(asked 131072\)/.test(tool.summarize(p)), tool.summarize(p))
})

await test('the context is lowered to stay on the GPU', () => {
  reset()
  const p = tool.computeProposal({ ...ARGS, contextTarget: 262144 }, readersFor())
  assert(p.ok && p.profile.ctxSize < 262144 && p.fit.reasons.includes('ctx-reduced-to-fit'), JSON.stringify(p.fit?.reasons))
})

await test('the MoE offloads on a 3060 and says so', () => {
  reset()
  const p = tool.computeProposal({ ...ARGS, model: 'Qwen3.6-35B-A3B-Q4.gguf', useCase: 'chat' }, readersFor())
  assert(p.ok && p.fit.verdict === 'partial-offload', p.fit?.verdict)
  assert(/part runs on the CPU/.test(tool.summarize(p)), tool.summarize(p))
})

await test('a model that will not fit is refused with the reasons, and nothing is written', async () => {
  reset({ hw: HW_LAPTOP })
  const before = JSON.stringify(store)
  const r = await call({ ...ARGS, model: 'Huge-70B-00001-of-00002.gguf' })
  assert(r.isError, 'saved')
  const t = text(r)
  assert(/will not fit/.test(t) && /weights-exceed-memory/.test(t) && /Estimated memory: /.test(t), t)
  eq(JSON.stringify(store), before, 'store')
  assert(/^Nothing will be saved: /.test(ledger.approvalSummary('propose_launch_profile', { ...ARGS, model: 'Huge-70B-00001-of-00002.gguf' })), 'card')
})

await test('hardware not scanned: the card says nothing will be saved, and the save refuses', async () => {
  reset({ hw: null })
  const s = ledger.approvalSummary('propose_launch_profile', ARGS)
  assert(/^Nothing will be saved: .*not been scanned/.test(s), s)
  const r = await call(ARGS)
  assert(r.isError && /not been scanned/.test(text(r)), text(r))
})

await test('free VRAM does not change the profile (the chat model holds it now)', () => {
  reset()
  const a = tool.computeProposal(ARGS, readersFor())
  hardware = { ...HW_3060, gpu: { ...HW_3060.gpu, devices: [{ ...HW_3060.gpu.devices[0], freeMb: 11000 }] } }
  const b = tool.computeProposal(ARGS, readersFor())
  eq(a.profile, b.profile, 'profile')
})

await test('every summary fits the ledger\'s 200 characters', () => {
  reset()
  const long = 'A-very-long-model-file-name-that-goes-on-and-on-Q4_K_M.gguf'
  model(long, 'qwen3', QWEN3, 2546340960)
  const s = ledger.approvalSummary('propose_launch_profile', { ...ARGS, name: 'n'.repeat(64), model: long })
  assert(s.length <= ledger.MAX_SUMMARY_CHARS, `${s.length}`)
})

console.log('\n-- the card preview route --')

const { handleApprovalRoute, isApprovalRoute } = await import('../daemon/gateway/approval-routes.mjs')
function fakeReq(method, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  req.method = method; req.headers = {}
  return req
}
async function route(method, urlPath, account, body) {
  const res = { status: 0, body: '', writeHead(s) { this.status = s; return this }, setHeader() {}, end(b) { this.body = b ?? '' } }
  const handled = await handleApprovalRoute(fakeReq(method, body), res, urlPath, account)
  return { handled, status: res.status, json: res.body ? JSON.parse(res.body) : null }
}

await test('an administrator gets the same summary the ledger gives the approval', async () => {
  reset()
  assert(isApprovalRoute('/approvals/preview'), 'not our route')
  const r = await route('POST', '/approvals/preview', OWNER, { tool: 'propose_launch_profile', args: ARGS })
  eq(r.status, 200, 'status')
  eq(r.json.summary, ledger.approvalSummary('propose_launch_profile', ARGS), 'summary')
})

await test('the preview scans the hardware first when nothing has', async () => {
  reset({ hw: null })
  const r = await route('POST', '/approvals/preview', OWNER, { tool: 'propose_launch_profile', args: ARGS })
  assert(r.status === 200 && /^Save profile/.test(r.json.summary), JSON.stringify(r.json))
})

await test('anyone else, and a tool with no preview, get 404', async () => {
  reset()
  eq((await route('POST', '/approvals/preview', USER, { tool: 'propose_launch_profile', args: ARGS })).status, 404, 'user')
  eq((await route('POST', '/approvals/preview', null, { tool: 'propose_launch_profile', args: ARGS })).status, 404, 'no account, sign-in on')
  auth.setAuthRequired(false)
  try {
    eq((await route('POST', '/approvals/preview', null, { tool: 'propose_launch_profile', args: ARGS })).status, 200, 'sign-in off')
  } finally {
    auth.setAuthRequired(true)
  }
  eq((await route('POST', '/approvals/preview', OWNER, { tool: 'delete_file', args: { path: 'x' } })).status, 404, 'no summarizer')
  eq((await route('GET', '/approvals/preview', OWNER)).handled, false, 'GET')
})

await test('the preview writes nothing and opens no approval', async () => {
  reset()
  const before = JSON.stringify(store)
  const pending = ledger.pendingCount()
  await route('POST', '/approvals/preview', OWNER, { tool: 'propose_launch_profile', args: ARGS })
  eq(JSON.stringify(store), before, 'store')
  eq(ledger.pendingCount(), pending, 'pending approvals')
})

console.log('\n-- the record --')

await test('a save is in the decision log, without the profile\'s name or model', async () => {
  reset()
  await call({ ...ARGS, name: 'Logged One' })
  const lines = fs.readFileSync(path.join(tmpDir, 'logs', 'policy.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const last = lines.at(-1)
  eq([last.event, last.account, last.tool], ['launch_profile.saved', 'owner', 'propose_launch_profile'], 'line')
  assert(!JSON.stringify(last).includes('Logged One') && !JSON.stringify(last).includes('Qwen3'), 'an argument reached the log')
})

await test('the launch-profiles page names the tool (U9)', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'product-docs', 'launch-profiles.md'), 'utf8')
  assert(page.includes('propose_launch_profile'), 'not named')
})

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
fs.rmSync(tmpDir, { recursive: true, force: true })
if (failed.length) process.exit(1)
