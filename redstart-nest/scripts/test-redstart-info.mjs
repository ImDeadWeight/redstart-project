// =============================================================================
// redstart_info (redstart-info plan, piece 1) — Redstart's own documentation
// =============================================================================
// Pinned here:
//   - every product page has its frontmatter (title, summary, audience)
//   - real questions find the page that answers them in the top 3, over the
//     real pages, by words only (no embedding sidecar), so it is deterministic
//   - the corpus is the product pages plus docs/configuration.md and nothing
//     else from docs/
//   - nothing matching says so; weak hits are dropped, not padded in
//   - the header names the build and the platform
//   - always offered: no capability, so never deferred; class read; and the
//     system prompt's line appears exactly when the tool is in the list
//   - a missing pages folder is an error that says so
//
// Piece 2, this installation (installation-state.mjs), over fixture readers:
//   - a short summary in every result; full sections only by the query's words
//   - a secret planted in every field a reader hands over appears in no
//     role's output
//   - profiles and the network for administrators, and anyone with sign-in
//     off; anyone else told they exist
//   - a slow hardware scan or a failing reader costs its own part only
//   - one hardware scan is shared by every reader
//
// Run:  node scripts/test-redstart-info.mjs
// =============================================================================

import { register } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-info-test-'))
process.env.REDSTART_TEST_USERDATA_DIR = tmpDir
register('./auth-test-loader.mjs', import.meta.url)
await import('./electron-stub.mjs')

const idx = await import('../daemon/document-index.mjs')
const tool = await import('../daemon/redstart-info-tool.mjs')
const auth = await import('../daemon/auth.mjs')
const { classifyTool, capabilityForTool } = await import('../daemon/tools-definitions.mjs')
const { isDeferredTool } = await import('../daemon/tool-deferral.mjs')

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

const indexDir = fs.mkdtempSync(path.join(tmpDir, 'index-'))
tool._setTestSeams({ dir: indexDir, embed: null })
const ask = async (query, extra = {}) => tool.callTool('redstart_info', { query, ...extra }, {}, {})
const textOf = (r) => r.content.map((c) => c.text ?? '').join('\n')

/**
 * The pages of the first three passages the tool itself would return (its
 * default limit, then the weak-hit floor), in order, as file names.
 */
async function pagesFor(query) {
  const hits = await idx.searchSources({
    dir: indexDir,
    sources: [{ scope: tool.PRODUCT_SCOPE, grantId: 'pages' }, { scope: tool.PRODUCT_SCOPE, grantId: 'configuration' }],
    query, limit: tool.DEFAULT_LIMIT * 3,
  })
  return tool.selectPassages(hits, tool.DEFAULT_LIMIT).slice(0, 3).map((h) => h.chunk.path)
}

console.log('\n-- the pages --')

const PAGES = fs.readdirSync(tool.PAGES_DIR).filter((f) => f.endsWith('.md'))

await test('🔍 every product page has a title, a summary and an audience of user or admin', () => {
  assert(PAGES.length >= 8, `expected at least 8 pages, found ${PAGES.length}`)
  const bad = []
  for (const f of PAGES) {
    const { meta, body } = tool.parsePage(fs.readFileSync(path.join(tool.PAGES_DIR, f), 'utf8'))
    if (!meta.title) bad.push(`${f}: no title`)
    if (!meta.summary) bad.push(`${f}: no summary`)
    if (!['user', 'admin'].includes(meta.audience)) bad.push(`${f}: audience "${meta.audience}"`)
    if (!body.trim()) bad.push(`${f}: no body`)
  }
  assert(bad.length === 0, bad.join('; '))
  return `${PAGES.length} pages`
})

await test('every admin page says an administrator does it, so a non-admin is not told to click what they cannot', () => {
  const missing = PAGES.filter((f) => {
    const { meta, body } = tool.parsePage(fs.readFileSync(path.join(tool.PAGES_DIR, f), 'utf8'))
    return meta.audience === 'admin' && !/an administrator does this|done by an administrator/i.test(body)
  })
  assert(missing.length === 0, `admin pages without the marker: ${missing.join(', ')}`)
})

await test('parsePage reads frontmatter and leaves a page without it whole', () => {
  const p = tool.parsePage('---\r\ntitle: A\r\naudience: user\r\n---\r\n# Body\r\ntext')
  assert(p.meta.title === 'A' && p.meta.audience === 'user' && p.body === '# Body\ntext', JSON.stringify(p))
  const q = tool.parsePage('# Just a heading\nbody')
  assert(Object.keys(q.meta).length === 0 && q.body.startsWith('# Just'), JSON.stringify(q))
  assert(tool.pageTitle('# Configuration\nx', 'configuration.md') === 'Configuration', 'title from the first heading')
  assert(tool.pageTitle('no heading', 'notes.md') === 'notes', 'title from the file name')
})

console.log('\n-- the corpus --')

await test('the first call indexes the pages plus docs/configuration.md, and nothing else from docs/', async () => {
  const r = await ask('connect a phone')
  assert(!r.isError, textOf(r))
  const pages = await idx.scopeStats({ dir: indexDir, scope: tool.PRODUCT_SCOPE, grantId: 'pages' })
  const conf = await idx.scopeStats({ dir: indexDir, scope: tool.PRODUCT_SCOPE, grantId: 'configuration' })
  assert(pages.files === PAGES.length, `pages indexed: ${pages.files}, on disk: ${PAGES.length}`)
  assert(conf.files === 1, `configuration source indexed ${conf.files} files; only configuration.md belongs`)
  assert(fs.readdirSync(tool.REPO_DOCS_DIR).filter((f) => f.endsWith('.md')).length > 1, 'the docs/ folder has other pages, so the filter is what kept them out')
  return `${pages.files} pages, ${pages.chunks} passages; configuration.md ${conf.chunks} passages`
})

await test('listIndexable\'s include filter keeps only what it accepts', () => {
  const all = idx.listIndexable(tool.REPO_DOCS_DIR)
  const one = idx.listIndexable(tool.REPO_DOCS_DIR, { include: (rel) => rel === 'configuration.md' })
  assert(all.length > 1 && one.length === 1 && one[0].path === 'configuration.md', `${all.length} → ${one.map((f) => f.path)}`)
})

console.log('\n-- real questions find their page (words only) --')

// Each question with the pages that answer it; one of them must be in the
// top 3. Worded as a person would ask, not copied from the pages.
const CASES = [
  ['How do I connect my phone to Nest?', ['connecting-devices.md']],
  ['Twig cannot find my server when it scans the network', ['troubleshooting.md', 'connecting-devices.md']],
  ['What does the Memory saving option do?', ['models-and-hardware.md', 'launch-profiles.md']],
  ['How do I set up HTTPS with a DuckDNS name?', ['https-and-admin-names.md']],
  ['What does the automatic name send to Redstart?', ['https-and-admin-names.md', 'where-your-data-lives.md']],
  ['Where are my conversations kept and are they deleted?', ['where-your-data-lives.md']],
  ['How do I add an MCP server that runs on another computer?', ['external-mcp-servers.md']],
  ['What is the difference between Nest and Twig?', ['overview.md']],
  ['My graphics card only shows 4 GB of memory', ['troubleshooting.md']],
  ['The model will not load, it says out of memory', ['troubleshooting.md']],
  ['What does the threads setting do in a profile?', ['launch-profiles.md']],
  ['How do I download a model from Hugging Face?', ['models-and-hardware.md']],
  ['Where is the bootstrap token file?', ['configuration.md']],
  ['How can the assistant read and write files in a folder on my own PC?', ['connecting-devices.md']],
  ['What address is the admin panel on with HTTPS?', ['https-and-admin-names.md']],
  ['Can the model read images? What is a projector file?', ['models-and-hardware.md', 'configuration.md']],
  ['What goes in tools.json?', ['configuration.md']],
]

for (const [q, want] of CASES) {
  await test(`"${q}" → ${want.join(' or ')}`, async () => {
    const got = await pagesFor(q)
    assert(got.some((f) => want.includes(f)), `top 3: ${got.join(', ') || '(nothing)'}`)
    return got[0]
  })
}

console.log('\n-- the result --')

await test('the result numbers passages, names each page by title, and starts with the build and platform', async () => {
  const t = textOf(await ask('How do I connect my phone to Nest?'))
  assert(t.startsWith(tool.headerLine()), t.slice(0, 120))
  assert(/Redstart Nest \S+, running on (Windows|macOS|Linux|\S+)\./.test(tool.headerLine()), tool.headerLine())
  assert(t.includes('[1] Connecting a phone, laptop or Twig'), t.slice(0, 400))
  assert(!t.includes('---\ntitle:'), 'frontmatter leaked into a passage')
  assert(t.includes('name the page you used'), 'the citing instruction is missing')
})

await test('headerLine names the platform in words', () => {
  assert(tool.headerLine({ version: '1.2.3', platform: 'win32' }) === 'Redstart Nest 1.2.3, running on Windows.', tool.headerLine({ version: '1.2.3', platform: 'win32' }))
  assert(tool.headerLine({ version: '1', platform: 'darwin' }).endsWith('macOS.'), 'darwin')
})

await test('nothing matching says so plainly, and tells the model not to invent', async () => {
  const r = await ask('zebrafish photosynthesis quaternion')
  const t = textOf(r)
  assert(!r.isError && t.includes('has nothing that matches') && t.includes('do not describe a feature'), t)
  assert(!/\[1\]/.test(t), 'a passage was returned for a query that matches nothing')
})

await test('weak hits are dropped rather than padded in', () => {
  const hit = (score) => ({ score, chunk: { path: 'x.md', text: 't', grantId: 'pages' } })
  const kept = tool.strongHits([hit(1), hit(0.8), hit(tool.RELATIVE_FLOOR - 0.01), hit(0.05)])
  assert(kept.length === 2, `kept ${kept.length}`)
  assert(tool.strongHits([]).length === 0, 'empty')
})

await test('limit is clamped, and a missing query is refused', async () => {
  const many = textOf(await ask('model', { limit: 99 }))
  assert(((many.match(/^\[\d+\] /gm)) ?? []).length <= 6, 'more than the maximum')
  const none = await tool.callTool('redstart_info', {}, {}, {})
  assert(none.isError && textOf(none).includes('query'), textOf(none))
  assert(await tool.callTool('search_documents', { query: 'x' }, {}, {}) === null, 'answered another tool\'s name')
})

await test('a missing pages folder is an error that says the documentation is missing', async () => {
  tool._setTestSeams({ roots: { pages: path.join(tmpDir, 'no-such-folder') } })
  try {
    const r = await ask('connect a phone')
    assert(r.isError && textOf(r).includes('documentation is missing'), textOf(r))
  } finally {
    tool._setTestSeams({ roots: null })
  }
})

console.log('\n-- always offered --')

await test('🔍 offered whatever the config, belongs to no capability, so never deferred; class read', () => {
  for (const cfg of [undefined, {}, { tools: { enabled: false } }]) {
    const defs = tool.toolDefs(cfg)
    assert(defs.length === 1 && defs[0].name === 'redstart_info', `config ${JSON.stringify(cfg)}`)
  }
  assert(capabilityForTool('redstart_info') === null, `belongs to ${capabilityForTool('redstart_info')}`)
  const everything = { deferredCapabilities: ['file_system', 'git', 'sqlite', 'postgres', 'scholar', 'assignments', 'documents', 'memory'] }
  assert(isDeferredTool('redstart_info', everything, capabilityForTool) === false, 'deferred')
  assert(classifyTool('redstart_info') === 'read', classifyTool('redstart_info'))
})

await test('the description stays short (plan: about 60-80 tokens)', () => {
  const d = tool.toolDefs()[0].description
  const words = d.split(/\s+/).length
  assert(words <= 75, `${words} words`)
  return `${words} words`
})

await test('🔍 the system prompt tells the model to look Redstart up, exactly when the tool is offered', async () => {
  const { composePrompt } = await import('../daemon/system-prompt.mjs')
  const LINE = 'look it up with redstart_info first'
  const withTool = composePrompt({ config: {}, hasTools: true, toolNames: ['redstart_info'] }).prompt
  const without = composePrompt({ config: {}, hasTools: true, toolNames: ['search_documents'] }).prompt
  assert(withTool.includes(LINE), 'the line is missing with the tool offered')
  assert(!without.includes(LINE), 'the line names a tool the request does not carry')
})

// ---------------------------------------------------------------------------
// Piece 2: this installation
// ---------------------------------------------------------------------------

console.log('\n-- this installation (piece 2) --')

const live = await import('../daemon/installation-state.mjs')
const hw = await import('../daemon/ipc/hardware.mjs')

const OWNER = { id: 'acct-owner', username: 'owner', tier: 'owner', roleIds: [] }
const MEMBER = { id: 'acct-member', username: 'member', tier: 'member', roleIds: [] }
const asWho = async (query, account) => textOf(await tool.callTool('redstart_info', { query }, {}, { account }))

// Every field a reader hands over gets a secret, including the ones that are
// shown (names): those carry it only in the part that must never be said
// (a folder, a credential beside it).
const S = (what) => `SEKRET-${what}`
const MODELS_DIR = `/home/${S('user')}/Models`
const fixtureHardware = {
  cpu: { name: 'AMD Ryzen 7 5800X', cores: 8, threads: 16, architecture: 'x64', supportsAVX: true, serial: S('cpu-serial') },
  gpu: {
    name: 'NVIDIA GeForce RTX 3060', vram: 12288, vramFree: 11000, cudaAvailable: true, unifiedMemory: false, source: 'llama-server',
    devices: [{ id: 'CUDA0', backend: 'CUDA', name: 'NVIDIA GeForce RTX 3060', totalMb: 12288, freeMb: 11000, uuid: S('gpu-uuid') }],
  },
  memory: { total: 32, available: 20 },
  os: { platform: 'linux', arch: 'x64', hostname: S('hostname') },
}
const secretProfile = (model) => ({
  name: 'Chat 8B', modelPath: `${MODELS_DIR}/${model}`, ctxSize: 16384, batchSize: 512, threads: 8, port: 19080,
  host: '0.0.0.0', networkMode: true, kvCache: 'balanced', additionalArgs: `--api-key ${S('args')}`,
  mmprojPath: `/opt/${S('mmproj')}/proj.gguf`, chatTemplateFile: `/opt/${S('template-dir')}/t.jinja`,
  chatTemplate: S('inline-template'), apiKey: S('api-key'), token: S('token'), password: S('password'),
})
const fixtureSources = (over = {}) => ({
  hardware: async () => fixtureHardware,
  models: async () => ({
    ok: true, dir: MODELS_DIR, files: [
      { name: 'Qwen3-8B-Q4_K_M.gguf', path: `${MODELS_DIR}/Qwen3-8B-Q4_K_M.gguf`, size: 5.03 * 1024 ** 3, modified: 1, partial: false, embedding: false, extraShard: false, projector: false, mtpHead: false, architecture: 'qwen3', archWarning: null, visionProjector: null, sourceRepo: S('repo') },
      { name: 'gemma-3-4b.gguf', path: `${MODELS_DIR}/gemma-3-4b.gguf`, size: 2.5 * 1024 ** 3, modified: 2, partial: false, embedding: false, extraShard: false, projector: false, mtpHead: false, architecture: 'gemma3', archWarning: null, visionProjector: 'mmproj-gemma.gguf', sourceRepo: null },
      { name: 'big.gguf.part', path: `${MODELS_DIR}/big.gguf.part`, size: 1, modified: 3, partial: true, embedding: false, extraShard: false, projector: false, mtpHead: false, architecture: null },
      { name: 'mmproj-gemma.gguf', path: `${MODELS_DIR}/mmproj-gemma.gguf`, size: 1, modified: 4, partial: false, embedding: false, extraShard: false, projector: true, mtpHead: false, architecture: 'clip' },
    ],
  }),
  server: async () => ({ running: true, health: 'ok', config: { ...secretProfile('Qwen3-8B-Q4_K_M.gguf'), ctxSize: 8192 } }),
  profiles: () => ({
    profiles: {
      'Chat 8B': secretProfile('Qwen3-8B-Q4_K_M.gguf'),
      Elsewhere: { ...secretProfile('x.gguf'), modelPath: `/mnt/${S('other-dir')}/elsewhere.gguf`, additionalArgs: '' },
    },
    last: { profile: 'Chat 8B', config: { additionalArgs: S('last-args') } },
    bootstrapToken: S('bootstrap'), accounts: [{ username: S('account'), password: S('account-password') }],
  }),
  network: () => ({
    lan: {
      settings: { mode: 'own', provider: 'duckdns', name: 'myhome.duckdns.org', hasToken: true, requireHttps: false, token: S('tls-token'), tokenEnc: S('tls-token-enc'), automatic: { hostname: 'x', credential: S('credential') } },
      state: 'lan-https', lastError: S('last-error'),
      caddy: { state: 'running', reason: S('caddy-reason'), lastAcmeError: S('acme-error'), lastCertificateAt: 1 },
      serving: true, health: { detail: S('health') }, warnings: [S('warning')], address: { ip: S('address'), credential: S('address-credential') },
      switching: null, lastSwitchFailure: S('switch-failure'), egress: [S('egress')],
    },
    discovery: { networkMode: true, gatewayPort: 19080 },
  }),
  modelsDir: () => MODELS_DIR,
  trainedContext: (p) => (p.endsWith('Qwen3-8B-Q4_K_M.gguf') ? 40960 : null),
  ...over,
})

await test('🔍 a question picks its sections by its words; "this server" picks them all', () => {
  const eq = (q, want) => {
    const got = [...live.sectionsFor(q)].sort().join(',')
    assert(got === [...want].sort().join(','), `"${q}": got [${got}], expected [${want}]`)
  }
  eq('why is it so slow', ['hardware', 'diagnostics'])
  eq('why do replies get cut off', ['diagnostics'])
  eq('how much VRAM does my GPU have', ['hardware'])
  eq('which models do I have downloaded', ['models'])
  eq('how much disk space is left', ['models'])
  eq('what does my launch profile do', ['profiles'])
  eq('how do I set up HTTPS with DuckDNS', ['network'])
  eq('what does Memory saving do', [])
  eq('tell me about this server', ['hardware', 'models', 'profiles', 'diagnostics', 'network'])
})

await test('without the daemon\'s readers there is no installation block (the docs half alone)', async () => {
  live._setSources(null)
  const t = await asWho('tell me about this server', OWNER)
  assert(!t.includes('This installation'), 'an installation block with no readers')
})

live._setSources(fixtureSources())

await test('🔍 every result carries a short summary: GPU, CPU and memory, the chat model and its state', async () => {
  const t = await asWho('what does Memory saving do', MEMBER)
  const block = t.split('\n\n')[1]
  assert(block.startsWith('This installation:'), `the block is not second: ${block.slice(0, 60)}`)
  for (const want of ['NVIDIA GeForce RTX 3060, 12 GB VRAM (CUDA)', '32 GB RAM', 'Qwen3-8B-Q4_K_M.gguf, ready, context 8192 tokens']) {
    assert(block.includes(want), `summary lacks "${want}": ${block}`)
  }
  const words = block.split(/\s+/).length
  assert(words <= 60, `the summary is ${words} words; the plan budgets about 50 tokens`)
  assert(!t.includes('Models on disk') && !t.includes('Launch profiles (') && !t.includes('Network:'), 'full sections for a question not about them')
  return `${words} words`
})

await test('🔍 secrets planted in every field appear in neither role\'s output, with every section asked for', async () => {
  for (const [who, account] of [['owner', OWNER], ['member', MEMBER], ['auth off', null]]) {
    const t = await asWho('tell me about this server', account)
    const leak = /SEKRET-[\w-]+/.exec(t)
    assert(!leak, `${who}: "${leak?.[0]}" is in the output`)
  }
})

await test('🔍 an administrator sees profiles and the network; the profile is named fields only', async () => {
  const t = await asWho('tell me about this server', OWNER)
  for (const want of [
    'Launch profiles (2):',
    '"Chat 8B": model Qwen3-8B-Q4_K_M.gguf, context 16384, batch 512, 8 threads, memory saving Balanced, GPU layers automatic',
    'extra llama-server arguments set (not shown)',
    'with a vision projector', 'with a chat template override',
    'elsewhere.gguf (outside the models folder)',
    'last loaded from or saved to "Chat 8B"',
    'Network:', 'through HTTPS (Caddy)', 'own name myhome.duckdns.org through DuckDNS', 'HTTPS serving: yes',
    '1 warning on the launcher', 'discovery beacon on port 8765', 'ready, context 8192 tokens, shared on the network',
  ]) assert(t.includes(want), `missing "${want}"`)
  assert(!/Qwen3-8B-Q4_K_M\.gguf \(outside/.test(t), 'a model in the models folder is called outside it')
})

await test('🔍 with sign-in off, anyone sees profiles and the network (user, 2026-12-03)', async () => {
  auth.setAuthRequired(false)
  try {
    const t = await asWho('tell me about this server', null)
    for (const want of ['Launch profiles (2):', '"Chat 8B"', 'Network:']) assert(t.includes(want), `missing "${want}"`)
    assert(!t.includes('shown to administrators only'), 'told it is admin-only')
  } finally {
    auth.setAuthRequired(true)
  }
})

await test('🔍 anyone else, and no account with sign-in on, get hardware and models but not profiles or the network, and are told why', async () => {
  for (const [who, account] of [['member', MEMBER], ['no account, sign-in on', null]]) {
    const t = await asWho('tell me about this server', account)
    assert(t.includes('Models on disk (2 chat models)'), `${who}: no models section`)
    assert(t.includes('GPU CUDA0: NVIDIA GeForce RTX 3060, 12 GB total'), `${who}: no hardware section`)
    for (const hidden of ['Launch profiles (', '"Chat 8B"', 'Network:', 'myhome.duckdns.org', 'shared on the network']) {
      assert(!t.includes(hidden), `${who}: "${hidden}" is shown`)
    }
    assert(t.includes('shown to administrators only'), `${who}: not told the admin-only parts exist`)
  }
})

await test('models on disk: chat models with size, architecture, trained context, vision; downloads and helpers counted apart', async () => {
  const t = await asWho('which models do I have', MEMBER)
  for (const want of [
    '- Qwen3-8B-Q4_K_M.gguf: 5.0 GB, qwen3, trained context 40960 tokens',
    '- gemma-3-4b.gguf: 2.5 GB, gemma3, can see images',
    '1 unfinished download: big.gguf.part',
    '1 helper file (vision projectors, draft heads)',
  ]) assert(t.includes(want), `missing "${want}"`)
})

await test('a hardware scan nobody has run yet is waited on briefly, then reported as under way', async () => {
  live._setSources(fixtureSources({ hardware: () => new Promise(() => {}) }))
  const state = await live.gatherState({ sections: new Set(['hardware']), admin: false, hardwareWaitMs: 50 })
  const text = live.formatInstallation(state, { sections: new Set(['hardware']), admin: false })
  assert(text.includes('Hardware: being scanned now'), text)
  assert(text.includes('Chat model: Qwen3-8B-Q4_K_M.gguf'), 'the rest of the summary is missing')
})

await test('a reader that fails costs its own part only; the tool still answers', async () => {
  const boom = () => { throw new Error('nope') }
  live._setSources(fixtureSources({ hardware: async () => { throw new Error('nope') }, server: boom, models: boom, profiles: boom, network: boom }))
  const t = await asWho('tell me about this server', OWNER)
  for (const want of ['Hardware: unknown', 'Chat model: unknown', 'the models folder could not be read', 'the profiles file could not be read', 'Network: its state could not be read']) {
    assert(t.includes(want), `missing "${want}"`)
  }
  assert(/\[1\] /.test(t), 'the documentation passages are gone')
})

await test('the server\'s states read as words: stopped, still loading, paused for an image', async () => {
  const say = async (server) => {
    live._setSources(fixtureSources({ server: async () => server }))
    return asWho('what does Memory saving do', MEMBER)
  }
  assert((await say({ running: false, health: null, config: null })).includes('Chat model: none running'), 'stopped')
  assert((await say({ running: true, health: 'loading model', config: { modelPath: '/m/a.gguf', ctxSize: 4096 } })).includes('a.gguf, still loading'), 'loading')
  assert((await say({ running: true, health: 'suspended', suspended: { since: 1 }, config: { modelPath: '/m/a.gguf' } })).includes('paused while an image is generated'), 'suspended')
})

await test('no matching passage, but an installation block: the model is told it may answer from that', async () => {
  live._setSources(fixtureSources())
  const text = tool.formatResult([], { query: 'zzz', header: 'H', titles: new Map(), installation: 'This installation:\n- GPU: x' })
  assert(text.includes('If "This installation" above answers the question, answer from it'), text)
  const bare = tool.formatResult([], { query: 'zzz', header: 'H', titles: new Map() })
  assert(!bare.includes('This installation'), 'the docs-only wording mentions an installation block')
})

await test('🔍 the models folder\'s drive: space and kind for everyone, never its path', async () => {
  const GiB = 1024 ** 3
  live._setSources(fixtureSources({ modelsDisk: async () => ({ freeBytes: 804 * GiB, totalBytes: 1908 * GiB, kind: 'ssd' }) }))
  const t = await asWho('which models do I have downloaded', MEMBER)
  assert(t.includes("Space for models: 804 GB free of 1908 GB on the models folder's drive (SSD)."), t)
  assert(!t.includes(MODELS_DIR), 'the path is shown to a member')
  live._setSources(fixtureSources({ modelsDisk: async () => ({ freeBytes: 50 * GiB, totalBytes: 1000 * GiB, kind: 'hdd' }) }))
  assert((await asWho('which models do I have', OWNER)).includes('a hard disk, not an SSD'), 'hdd not said')
  live._setSources(fixtureSources({ modelsDisk: () => new Promise(() => {}) }))
  const slow = await live.gatherState({ sections: new Set(['models']), admin: false, hardwareWaitMs: 20 })
  assert(slow.modelsDisk === null && Array.isArray(slow.models), 'a slow drive probe held up the answer')
  assert(live.diskPhrase(null) === null, 'nothing known: nothing said')
  live._setSources(fixtureSources())
})

await test('one hardware scan is shared by every reader, and the launcher\'s scan refreshes it', async () => {
  hw._resetHardwareCache()
  let probes = 0
  const deps = { platform: 'linux', arch: 'x64', resolveBinary: () => null, execFileAsync: async () => { probes++; return { stdout: '' } } }
  const [a, b] = await Promise.all([hw.cachedHardwareScan(deps), hw.cachedHardwareScan(deps)])
  assert(a && a === b, 'two readers got different scans')
  const once = probes
  await hw.cachedHardwareScan(deps)
  assert(probes === once, 'a later reader scanned again')
  const fresh = await hw.hardwareHandlers(deps)['hardware:scan']()
  assert(hw.lastHardwareScan() === fresh, 'the launcher\'s scan did not replace the cached one')
  hw._resetHardwareCache()
})

console.log('\n-- diagnostics: what the llama-server log says --')

{
  const dx = await import('../daemon/server-diagnostics.mjs')
  const P = '0.01.234.567 I '
  const d = dx.createRunDiagnostics()
  for (const l of [
    `${P}llama_model_load_from_file_impl: using device CUDA0 (NVIDIA GeForce RTX 3060) (0000:01:00.0) - 11000 MiB free`,
    `${P}load_tensors: offloaded 20/37 layers to GPU`,
    `${P}load_tensors:        CUDA0 model buffer size =  3000.00 MiB`,
    `${P}llama_kv_cache: size =  680.00 MiB ( 16384 cells,  36 layers,  4/1 seqs), K (q8_0):  340.00 MiB, V (q8_0):  340.00 MiB`,
    `${P}slot print_timing: id  0 | task 3 | prompt eval time =    1200.00 ms /   900 tokens (    1.00 ms per token,   750.00 tokens per second)`,
    `${P}slot print_timing: id  0 | task 3 |        eval time =    9000.00 ms /   200 tokens (   50.00 ms per token,     9.50 tokens per second)`,
    `${P}slot      release: id  0 | task 3 | stop processing: n_tokens = 1100, truncated = 0`,
  ]) d.observe(l)
  const snap = d.snapshot()

  await test('🔍 a speed question gets the diagnostics; problems reach the summary of any question', async () => {
    live._setSources(fixtureSources({ server: async () => ({ running: true, health: 'ok', config: { ...secretProfile('Qwen3-8B-Q4_K_M.gguf'), ctxSize: 8192 }, diagnostics: snap }) }))
    const slow = await asWho('why is it so slow', MEMBER)
    for (const want of ['Diagnostics, from llama-server', 'Writing speed: 9.5 tokens/s', 'Layers on the GPU: 20 of 37', 'Problem: 20 of 37 layers are on the GPU']) {
      assert(slow.includes(want), `missing "${want}"`)
    }
    assert(!slow.includes('Recent replies'), 'a member sees the reply-by-reply list')
    const other = await asWho('what does Memory saving do', MEMBER)
    const summary = other.split('\n\n')[1]
    assert(summary.includes('Worth checking: 17 of 37 layers run on the CPU'), summary)
    assert(!other.includes('Diagnostics, from'), 'the full section for a question not about it')
    const admin = await asWho('why is it so slow', OWNER)
    assert(admin.includes('Recent replies, newest last:') && admin.includes('1,100 tokens in the conversation'), 'an administrator sees the reply list')
    const leak = /SEKRET-[\w-]+/.exec(admin)
    assert(!leak, `"${leak?.[0]}" is in the output`)
  })

  await test('no model run yet: the diagnostics say so; no problems, no "Worth checking"', async () => {
    live._setSources(fixtureSources({ server: async () => ({ running: false, health: null, config: null, diagnostics: null }) }))
    const t = await asWho('why is it so slow', MEMBER)
    assert(t.includes('Diagnostics: no model has run since Nest started'), t)
    assert(!t.includes('Worth checking'), 'a problem with nothing measured')
  })
  live._setSources(fixtureSources())
}

live._setSources(null)

idx.closeAll()
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
process.exit(failed.length ? 1 : 0)
