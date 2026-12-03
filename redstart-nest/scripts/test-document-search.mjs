// =============================================================================
// search_documents (chat-tooling Phase 5a) — private RAG over a user's own files
// =============================================================================
// Pinned here:
//   - chunking: fixed windows with overlap, cut at a boundary, nothing lost
//   - ranking: BM25 finds an exact term; vectors, when given, lift paraphrase;
//     with no embedder (or one that dies) search still works on words
//   - sync is mtime-on-access: new, changed and deleted files; the trash,
//     links, oversized and unreadable files are skipped; a time budget leaves
//     the rest pending and says so
//   - ISOLATION: one account's search never returns another account's passage
//   - a conversation's workspace (chats/<id>/) is searched from that
//     conversation only (Phase 1 uploads; other chats' since 2026-11-30)
//   - the result numbers passages, names files, links each source (Phase 2)
//   - the store keeps grant_id (5b needs no schema change), persists across a
//     reopen, and a corrupt index is rebuilt rather than fatal
//   - the manual rebuild clears only the caller's scope
//
// Run:  node scripts/test-document-search.mjs
// =============================================================================

import { register } from 'node:module'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-docsearch-test-'))
process.env.REDSTART_TEST_USERDATA_DIR = tmpDir
register('./auth-test-loader.mjs', import.meta.url)
await import('./electron-stub.mjs')

const idx = await import('../daemon/document-index.mjs')
const tool = await import('../daemon/document-search-tool.mjs')
const { resolveUserRoot } = await import('../daemon/user-scope.mjs')
const { classifyTool } = await import('../daemon/tools-definitions.mjs')
const { narrowConfig } = await import('../daemon/permissions.mjs')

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
const docs = fs.mkdtempSync(path.join(tmpDir, 'docs-'))
const ALICE = { id: 'alice-0001', username: 'alice' }
const BOB = { id: 'bob-00002', username: 'bob' }
const aliceRoot = resolveUserRoot(docs, ALICE, { create: true })
const bobRoot = resolveUserRoot(docs, BOB, { create: true })
const CFG = { documentSearch: { enabled: true, documentsRoot: docs } }
const readText = async (f) => fs.readFileSync(f, 'utf8')

// A deterministic stand-in for the embedding model: a vector per concept, so
// a paraphrase with no shared word still lands near its passage.
const CONCEPTS = [/notice|terminat|quit|resign|leav/i, /holiday|vacation|annual leave|time off/i, /salary|pay|wage|compensat/i, /encrypt|tls|https/i]
const fakeEmbed = async (texts) => texts.map((t) => Float32Array.from(CONCEPTS.map((re) => (re.test(t) ? 1 : 0)).concat([0.05])))

await test('chunkText: windows overlap, cut on a boundary, and keep every word', () => {
  const words = Array.from({ length: 900 }, (_, i) => `w${i}`).join(' ')
  const chunks = idx.chunkText(words, { size: 1200, overlap: 200 })
  assert(chunks.length > 3, `${chunks.length} chunks`)
  assert(chunks.every((c) => c.length <= 1200), 'a chunk is over size')
  assert(chunks.every((c) => /^w\d+/.test(c) && /w\d+$/.test(c)), 'a chunk was cut mid-word')
  const joined = new Set(chunks.join(' ').split(' '))
  for (let i = 0; i < 900; i++) assert(joined.has(`w${i}`), `w${i} lost`)
  assert(idx.chunkText('   \n\n  ').length === 0, 'blank text produced a chunk')
})

await test('chunkText: an overlapping window starts on a word, not inside one', () => {
  // Long words, so a start 200 characters back almost always lands mid-word.
  const words = Array.from({ length: 400 }, (_, i) => `encryption${i}`).join(' ')
  const chunks = idx.chunkText(words, { size: 1200, overlap: 200 })
  assert(chunks.length > 3, `${chunks.length} chunks`)
  assert(chunks.every((c) => /^encryption\d+/.test(c)), `a window starts mid-word: ${chunks.map((c) => c.slice(0, 14)).join(' | ')}`)
  const joined = new Set(chunks.join(' ').split(' '))
  for (let i = 0; i < 400; i++) assert(joined.has(`encryption${i}`), `encryption${i} lost`)
})

await test('chunkMarkdown: one passage per section, led by the headings above it, never the page title alone', () => {
  const md = '# Page\n\n## Setup\nInstall it.\n\n### On Windows\nRun the installer.\n\n## Use\nOpen it.\n```sh\n# not a heading\n```\n'
  const c = idx.chunkMarkdown(md)
  assert(c.length === 3, `${c.length} passages: ${JSON.stringify(c)}`)
  assert(c[0] === '## Setup\nInstall it.', JSON.stringify(c[0]))
  assert(c[1] === '## Setup\n### On Windows\nRun the installer.', JSON.stringify(c[1]))
  assert(c[2].startsWith('## Use\nOpen it.') && c[2].includes('# not a heading'), 'a # line inside a fence was taken for a heading')
  assert(!c.some((p) => p.startsWith('# Page')), 'the page title became a passage of its own')
})

await test('chunkMarkdown: a long section is windowed, each window keeping its heading; text without headings is one section', () => {
  const body = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ')
  const c = idx.chunkMarkdown(`## Long\n${body}`)
  assert(c.length > 2 && c.every((p) => p.startsWith('## Long\n')), c.map((p) => p.slice(0, 20)).join(' | '))
  const joined = new Set(c.join(' ').split(/\s+/))
  for (let i = 0; i < 400; i++) assert(joined.has(`word${i}`), `word${i} lost`)
  assert(idx.chunkMarkdown('plain text, no headings').length === 1, 'plain text')
  assert(idx.chunkerFor('notes/a.MD') === idx.chunkMarkdown && idx.chunkerFor('a.txt') === idx.chunkText, 'chunkerFor')
})

await test('an index from before heading-aware chunking forgets its Markdown once, and re-indexes it', async () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'index-v1-'))
  const root = fs.mkdtempSync(path.join(tmpDir, 'v1-docs-'))
  fs.writeFileSync(path.join(root, 'a.md'), '## One\nalpha\n\n## Two\nbeta')
  fs.writeFileSync(path.join(root, 'b.txt'), 'gamma')
  await idx.syncScope({ dir, scope: 's', root, extract: readText })
  idx.closeAll()
  // Make it look like a v1 index: user_version 0, and a.md as the old chunker left it.
  const initSqlJs = (await import('sql.js')).default
  const SQL = await initSqlJs()
  const file = path.join(dir, idx.INDEX_FILE)
  const db = new SQL.Database(fs.readFileSync(file))
  db.run("DELETE FROM chunks WHERE path = 'a.md'")
  db.run("INSERT INTO chunks (scope, grant_id, path, ord, text, vector) VALUES ('s', NULL, 'a.md', 0, 'old window', NULL)")
  db.run('PRAGMA user_version = 0')
  fs.writeFileSync(file, Buffer.from(db.export()))
  db.close()
  const r = await idx.syncScope({ dir, scope: 's', root, extract: readText })
  assert(r.indexed === 1, `re-indexed ${r.indexed} files; only a.md should be`)
  const hits = await idx.searchScope({ dir, scope: 's', query: 'beta', limit: 5 })
  assert(hits.length === 1 && hits[0].chunk.text === '## Two\nbeta', JSON.stringify(hits.map((h) => h.chunk.text)))
  assert((await idx.searchScope({ dir, scope: 's', query: 'old window' })).length === 0, 'the old chunk survived')
  idx.closeAll()
})

await test('BM25 ranks the exact term first; vectors lift a paraphrase; no vector → words only', () => {
  const chunks = [
    { text: 'Policy HR-2041: employees must give four weeks notice before resigning.', vector: Float32Array.from([1, 0, 0, 0, 0.05]) },
    { text: 'The office kitchen is cleaned on Fridays.', vector: Float32Array.from([0, 0, 0, 0, 0.05]) },
    { text: 'Annual leave is 25 days plus public holidays.', vector: Float32Array.from([0, 1, 0, 0, 0.05]) },
  ]
  assert(idx.rankChunks(chunks, 'HR-2041', null)[0].chunk === chunks[0], 'exact term not first')
  const para = idx.rankChunks(chunks, 'how much vacation do I get', Float32Array.from([0, 1, 0, 0, 0.05]))
  assert(para[0]?.chunk === chunks[2], 'paraphrase not lifted by the vector')
  assert(idx.rankChunks(chunks, 'how much vacation do I get', null).length === 0, 'words-only matched nothing-in-common text')
})

// Alice's files: a policy, a CSV, a file in a conversation workspace, plus
// things that must NOT be indexed.
fs.writeFileSync(path.join(aliceRoot, 'handbook.md'), '# Handbook\n\nPolicy HR-2041: employees must give four weeks notice before resigning.\n\nAnnual leave is 25 days plus public holidays.')
fs.writeFileSync(path.join(aliceRoot, 'salaries.csv'), 'role,pay\nengineer,90000\ndesigner,80000')
fs.mkdirSync(path.join(aliceRoot, 'chats', 'conv-9'), { recursive: true })
fs.writeFileSync(path.join(aliceRoot, 'chats', 'conv-9', 'notes.txt'), 'The Q3 launch codename is BLUEFINCH.')
fs.mkdirSync(path.join(aliceRoot, '.trash', 'old'), { recursive: true })
fs.writeFileSync(path.join(aliceRoot, '.trash', 'old', 'deleted.md'), 'TRASHEDSECRET should never be found')
fs.writeFileSync(path.join(aliceRoot, 'program.exe'), 'MZ binary EXESECRET')
const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-'))
fs.writeFileSync(path.join(outside, 'leak.md'), 'LINKEDSECRET outside the root')
try { fs.symlinkSync(outside, path.join(aliceRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir') } catch {}
// Bob's file with a term only he has.
fs.writeFileSync(path.join(bobRoot, 'bob.md'), 'Bob private plan: the codename is OSPREY. Four weeks notice applies to Bob too.')

tool._setTestSeams({ dir: indexDir, embed: null })

await test('syncScope indexes what is there and skips trash, links and non-text files', async () => {
  const s = await idx.syncScope({ dir: indexDir, scope: 'alice-scope', root: aliceRoot, extract: readText })
  assert(s.files === 3 && s.indexed === 3 && s.pending === 0, JSON.stringify(s))
  for (const secret of ['TRASHEDSECRET', 'EXESECRET', 'LINKEDSECRET']) {
    const hits = await idx.searchScope({ dir: indexDir, scope: 'alice-scope', query: secret })
    assert(hits.length === 0, `${secret} was indexed`)
  }
})

await test('mtime-on-access: a changed file is re-indexed, a deleted one dropped, an unchanged one left', async () => {
  const p = path.join(aliceRoot, 'salaries.csv')
  fs.writeFileSync(p, 'role,pay\nengineer,95000\nmanager,120000')
  const future = new Date(Date.now() + 5000); fs.utimesSync(p, future, future)
  let s = await idx.syncScope({ dir: indexDir, scope: 'alice-scope', root: aliceRoot, extract: readText })
  assert(s.indexed === 1 && s.removed === 0, JSON.stringify(s))
  assert((await idx.searchScope({ dir: indexDir, scope: 'alice-scope', query: 'manager' })).length === 1, 'new content not found')
  assert((await idx.searchScope({ dir: indexDir, scope: 'alice-scope', query: 'designer' })).length === 0, 'old content still found')
  fs.writeFileSync(path.join(aliceRoot, 'gone.md'), 'EPHEMERAL text')
  await idx.syncScope({ dir: indexDir, scope: 'alice-scope', root: aliceRoot, extract: readText })
  fs.rmSync(path.join(aliceRoot, 'gone.md'))
  s = await idx.syncScope({ dir: indexDir, scope: 'alice-scope', root: aliceRoot, extract: readText })
  assert(s.removed === 1 && s.indexed === 0, JSON.stringify(s))
  assert((await idx.searchScope({ dir: indexDir, scope: 'alice-scope', query: 'EPHEMERAL' })).length === 0, 'a deleted file is still searchable')
})

await test('a time budget leaves files pending and the result says so', async () => {
  const root = fs.mkdtempSync(path.join(tmpDir, 'budget-'))
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, `f${i}.md`), `file ${i}`)
  let t = 0
  const s = await idx.syncScope({ dir: indexDir, scope: 'budget', root, extract: readText, budgetMs: 1, now: () => (t += 2) })
  assert(s.pending > 0 && s.indexed < 5, JSON.stringify(s))
  const text = tool.formatHits([], { query: 'x', status: { ...s, semantic: false } })
  assert(/still being indexed/.test(text) && /words only/.test(text), text)
})

await test('an unreadable file is reported, not fatal', async () => {
  const root = fs.mkdtempSync(path.join(tmpDir, 'bad-'))
  fs.writeFileSync(path.join(root, 'ok.md'), 'readable words here')
  fs.writeFileSync(path.join(root, 'broken.pdf'), 'not a pdf')
  const s = await idx.syncScope({ dir: indexDir, scope: 'bad', root, extract: async (f) => { if (f.endsWith('.pdf')) throw new Error('bad xref'); return readText(f) } })
  assert(s.indexed === 2 && s.errors.length === 1 && /broken\.pdf/.test(s.errors[0]), JSON.stringify(s))
})

await test('🔍 ISOLATION: Alice\'s search never returns Bob\'s passage, and the reverse', async () => {
  // Checked by the PASSAGE and the FILE, not the query term: the no-match
  // message echoes the query back.
  const a = await tool.callTool('search_documents', { query: 'OSPREY codename' }, CFG, { account: ALICE })
  assert(!a.content[0].text.includes('Bob private plan') && !a.content[0].text.includes('bob.md'), `alice saw bob's passage: ${a.content[0].text}`)
  assert(!a.content.some((c) => c.type === 'resource_link' && c.uri.includes('bob')), 'alice got a link to a file of bob')
  const b = await tool.callTool('search_documents', { query: 'BLUEFINCH' }, CFG, { account: BOB })
  assert(!b.content[0].text.includes('launch codename') && !b.content[0].text.includes('notes.txt'), `bob saw alice's passage: ${b.content[0].text}`)
  const both = await tool.callTool('search_documents', { query: 'four weeks notice' }, CFG, { account: BOB })
  assert(both.content[0].text.includes('bob.md') && !both.content[0].text.includes('handbook.md'), both.content[0].text)
})

await test("a conversation's workspace is searched from that conversation, and results cite, link and say words-only", async () => {
  const r = await tool.callTool('search_documents', { query: 'BLUEFINCH launch' }, CFG, { account: ALICE, conversationId: 'conv-9' })
  const text = r.content[0].text
  assert(/^\[1\] chats\/conv-9\/notes\.txt \(part 1\)/m.test(text), text)
  assert(/Cite each claim/.test(text) && /words only/.test(text), text)
  const link = r.content.find((c) => c.type === 'resource_link')
  assert(link && link.uri === '/files/download?path=' + encodeURIComponent('chats/conv-9/notes.txt'), JSON.stringify(r.content))
})

await test("🔍 another chat's workspace is not searched, nor any from a call with no chat (2026-11-30)", async () => {
  // A repo one chat unzipped into its workspace had topped every other
  // chat's searches. Your own documents outside chats/ are still searched.
  for (const ctx of [{ account: ALICE, conversationId: 'conv-other' }, { account: ALICE }]) {
    const r = await tool.callTool('search_documents', { query: 'BLUEFINCH launch codename' }, CFG, ctx)
    assert(!r.content[0].text.includes('notes.txt') && !r.content[0].text.includes('codename is BLUEFINCH'), `${JSON.stringify(ctx)}: ${r.content[0].text}`)
    assert(!r.content.some((c) => c.type === 'resource_link' && c.uri.includes('chats')), 'a link into another chat')
    const own = await tool.callTool('search_documents', { query: 'four weeks notice' }, CFG, ctx)
    assert(/handbook\.md/.test(own.content[0].text), own.content[0].text)
  }
  // A folder merely named like a chat id prefix is not a workspace of it.
  fs.mkdirSync(path.join(aliceRoot, 'chats', 'conv-90'), { recursive: true })
  fs.writeFileSync(path.join(aliceRoot, 'chats', 'conv-90', 'x.txt'), 'KINGFISHER lives in conv-90.')
  const near = await tool.callTool('search_documents', { query: 'KINGFISHER' }, CFG, { account: ALICE, conversationId: 'conv-9' })
  assert(!near.content[0].text.includes('lives in conv-90') && !near.content[0].text.includes('x.txt'), near.content[0].text)
  fs.rmSync(path.join(aliceRoot, 'chats', 'conv-90'), { recursive: true, force: true })
})

await test('with an embedder: vectors are stored and a paraphrase finds the passage', async () => {
  tool._setTestSeams({ embed: fakeEmbed })
  const r = await tool.callTool('search_documents', { query: 'how much vacation time do I get' }, CFG, { account: ALICE })
  assert(/handbook\.md/.test(r.content[0].text) && !/words only/.test(r.content[0].text), r.content[0].text)
  tool._setTestSeams({ embed: async () => null })   // sidecar died mid-session
  const dead = await tool.callTool('search_documents', { query: 'HR-2041' }, CFG, { account: ALICE })
  assert(/handbook\.md/.test(dead.content[0].text), 'a dead embedder broke search')
  tool._setTestSeams({ embed: null })
})

await test('the schema carries grant_id (5b), and the index persists across a reopen', async () => {
  idx.closeAll()
  const initSqlJs = (await import('sql.js')).default
  const SQL = await initSqlJs()
  const d = new SQL.Database(fs.readFileSync(path.join(indexDir, idx.INDEX_FILE)))
  const cols = d.exec('PRAGMA table_info(chunks)')[0].values.map((v) => v[1])
  assert(cols.includes('grant_id') && cols.includes('scope'), cols.join(','))
  const nonNull = d.exec('SELECT COUNT(*) FROM chunks WHERE grant_id IS NOT NULL')[0].values[0][0]
  assert(nonNull === 0, '5a wrote a grant id')
  d.close()
  const hits = await idx.searchScope({ dir: indexDir, scope: 'alice-scope', query: 'HR-2041' })
  assert(hits.length > 0, 'nothing survived the reopen')
})

await test('a corrupt index file is moved aside and rebuilt', async () => {
  idx.closeAll()
  const dir = fs.mkdtempSync(path.join(tmpDir, 'corrupt-'))
  fs.writeFileSync(path.join(dir, idx.INDEX_FILE), 'this is not sqlite')
  const root = fs.mkdtempSync(path.join(tmpDir, 'croot-'))
  fs.writeFileSync(path.join(root, 'a.md'), 'recoverable text')
  const s = await idx.syncScope({ dir, scope: 'c', root, extract: readText })
  assert(s.indexed === 1, JSON.stringify(s))
  assert(fs.readdirSync(dir).some((f) => f.includes('.corrupt-')), 'the bad file was not kept')
})

await test('the manual rebuild clears only the caller\'s scope', async () => {
  await tool.rebuildIndexFor(ALICE)
  const stats = await idx.scopeStats({ dir: indexDir, scope: tool.scopeFor(ALICE) })
  assert(stats.files === 0, JSON.stringify(stats))
  const bob = await idx.scopeStats({ dir: indexDir, scope: tool.scopeFor(BOB) })
  assert(bob.files === 1, `bob's index was touched: ${JSON.stringify(bob)}`)
  const again = await tool.callTool('search_documents', { query: 'HR-2041' }, CFG, { account: ALICE })
  assert(/handbook\.md/.test(again.content[0].text), 'the next search did not rebuild')
})

await test('class read; a role withholds it; off serves nothing', async () => {
  assert(classifyTool('search_documents') === 'read', 'class')
  const narrowed = narrowConfig({ ...CFG, disabledTools: [] }, { capabilities: [] })
  assert(narrowed.documentSearch.enabled === false && narrowed.disabledTools.includes('search_documents'), 'survived the role')
  assert(tool.toolDefs({ documentSearch: { enabled: false } }).length === 0, 'advertised while off')
  const r = await tool.callTool('search_documents', { query: 'x' }, { documentSearch: { enabled: false } }, { account: ALICE })
  assert(r.isError, 'ran while off')
})

console.log('\n-- Shared Documents (5b, master plan 6.2) --')

const sharedRoot = fs.mkdtempSync(path.join(tmpDir, 'shared-'))
fs.mkdirSync(path.join(sharedRoot, 'finance'), { recursive: true })
fs.mkdirSync(path.join(sharedRoot, 'hr'), { recursive: true })
fs.writeFileSync(path.join(sharedRoot, 'finance', 'budget.md'), 'The 2027 travel budget is KESTREL-77 thousand.')
fs.writeFileSync(path.join(sharedRoot, 'hr', 'pay.md'), 'Pay bands are set in table HERON-12.')
const withShared = (sharedGrants) => ({ documentSearch: { enabled: true, documentsRoot: docs, sharedRootDir: sharedRoot, ...(sharedGrants === undefined ? {} : { sharedGrants }) } })

await test('🔒 shared documents: the whole folder, a role\'s granted folders only, or none; cited as "Shared:", with no download link', async () => {
  const all = await tool.callTool('search_documents', { query: 'KESTREL-77 travel budget' }, withShared(), { account: BOB })
  assert(/\[1\] Shared: finance\/budget\.md/.test(all.content[0].text), all.content[0].text)
  assert(/come from the organization's shared documents folder/.test(all.content[0].text), 'not said where it came from')
  assert(!all.content.some((c) => c.type === 'resource_link' && c.uri.includes('budget')), 'a shared file got a download link')
  // Narrowed to finance: the hr folder's passage is never returned.
  const fin = await tool.callTool('search_documents', { query: 'HERON-12 pay bands' }, withShared(['finance']), { account: BOB })
  assert(!fin.content[0].text.includes('pay.md') && !fin.content[0].text.includes('Pay bands'), `an un-granted folder leaked: ${fin.content[0].text}`)
  const fin2 = await tool.callTool('search_documents', { query: 'KESTREL-77' }, withShared(['finance']), { account: BOB })
  assert(/Shared: finance\/budget\.md/.test(fin2.content[0].text), fin2.content[0].text)
  // [] is nothing, not everything.
  const none = await tool.callTool('search_documents', { query: 'KESTREL-77' }, withShared([]), { account: BOB })
  assert(!none.content[0].text.includes('budget.md'), `[] returned a shared passage: ${none.content[0].text}`)
  // A prefix is a folder: "fin" does not grant "finance".
  const prefix = await tool.callTool('search_documents', { query: 'KESTREL-77' }, withShared(['fin']), { account: BOB })
  assert(!prefix.content[0].text.includes('budget.md'), `"fin" matched "finance": ${prefix.content[0].text}`)
  // The user's own files are still searched beside it, and stay theirs.
  const mixed = await tool.callTool('search_documents', { query: 'four weeks notice' }, withShared(), { account: BOB })
  assert(mixed.content[0].text.includes('bob.md') && !mixed.content[0].text.includes('handbook.md'), mixed.content[0].text)
})

await test('no shared folder set, or one that is gone, searches the user\'s own files as before', async () => {
  const gone = { documentSearch: { enabled: true, documentsRoot: docs, sharedRootDir: path.join(tmpDir, 'no-such-folder') } }
  const r = await tool.callTool('search_documents', { query: 'four weeks notice' }, gone, { account: BOB })
  assert(!r.isError && r.content[0].text.includes('bob.md'), r.content[0].text)
})

idx.closeAll()
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
process.exit(failed.length ? 1 : 0)
