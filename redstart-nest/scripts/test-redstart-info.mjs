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
  const everything = { deferredCapabilities: ['file_system', 'git', 'sqlite', 'postgres', 'vault', 'scholar', 'assignments', 'documents', 'memory'] }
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

idx.closeAll()
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
process.exit(failed.length ? 1 : 0)
