// =============================================================================
// The placement rule — client-tool placement plan, Phase 2
// =============================================================================
// One rule (daemon/tool-placement.mjs) decides which of Nest's tools the model
// sees when a Redstart app brings its own, from what the app and Nest's tools
// declare (tools-definitions CLIENT_APPS, TOOL_JOBS). What this suite holds:
//
//  1. Yellowscript replaces: each Nest tool whose job a present ys_* tool
//     does is hidden, and nothing else. Twig adds: nothing is hidden. A
//     client Nest does not know: nothing at all.
//  2. A place exists only when the app's file tools are in the request (D6).
//  3. Which app: the credential's surface, then `redstart_client`, then the
//     payload; an id the registry does not know is ignored.
//  4. Identity only narrows (D5): whatever id a client claims, the result
//     only ever takes Nest tools out; it never adds a name.
//  5. search_tools and call_tool follow the same decision for an MCP session:
//     a hidden tool is never offered, and call_tool answers it with the
//     app's tool for that job.
//  6. The prompt: the locality text and the catalog example never name a
//     hidden tool, and the project's files are spelled the app's way.
//
// The completion half (the forwarded list and the catalog line) is asserted
// at the call site, in test-gateway-routes.mjs.
//
// No server. The composer reads the plugin registry, so the Electron stub is
// registered first, as in test-system-prompt.mjs.
//
// Run:  node scripts/test-tool-placement.mjs
// =============================================================================

import { registerElectronStub } from './electron-stub-hooks.mjs'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

process.env.REDSTART_TEST_USERDATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-tool-placement-test-'))
registerElectronStub()
await import('./electron-stub.mjs')

const { CLIENT_CAPABILITY, appForTools, detectClientApp, hiddenToolText, placementFor, sessionPlacement } = await import('../daemon/tool-placement.mjs')
const { TOOL_JOBS } = await import('../daemon/tools-definitions.mjs')
const { composePrompt } = await import('../daemon/system-prompt.mjs')
const searchProvider = await import('../daemon/search-tools-provider.mjs')
const { setEmbedPortForTests } = await import('../daemon/tool-filter.mjs')

const results = []
async function test(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}${detail ? `  (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, pass: false, detail: err.message })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}
function assert(cond, message) { if (!cond) throw new Error(message) }
const sorted = (xs) => [...xs].sort().join(',')

// Nest's file tools, plus a few that have no job.
// The file and image tools; run_python (code.run) is its own case below.
const NEST_FILE_TOOLS = Object.keys(TOOL_JOBS).filter((n) => TOOL_JOBS[n].job !== 'code.run')
const NEST_OTHER = ['git_log', 'web_fetch', 'memory_search', 'search_tools', 'call_tool']
const YS_TOOLS = ['ys_read_file', 'ys_list_directory', 'ys_glob', 'ys_grep', 'ys_write_file', 'ys_replace', 'ys_delete_file', 'ys_run_command']
const TWIG_TOOLS = ['fs_read_file', 'fs_write_file', 'fs_list_directory', 'fs_get_file_info', 'fs_delete_file']
const NEST = [...NEST_FILE_TOOLS, ...NEST_OTHER]

// The three payloads every view is checked over (plan Phase 2).
const CLIENTS = {
  yellowscript: { clientApp: 'yellowscript', toolNames: [...YS_TOOLS, ...NEST] },
  twig: { clientApp: 'twig', toolNames: [...TWIG_TOOLS, ...NEST] },
  unknown: { clientApp: detectClientApp({ declared: 'acme-editor', toolNames: ['acme_read', ...NEST] }), toolNames: ['acme_read', ...NEST] },
}

console.log('\n-- the rule --')

await test('🔍 Yellowscript replaces: every Nest file tool but view_image is hidden, each with the ys_ tool for its job', async () => {
  const p = placementFor(CLIENTS.yellowscript)
  assert(p.app === 'yellowscript', `app ${p.app}`)
  assert(sorted(p.hidden) === sorted(NEST_FILE_TOOLS.filter((n) => n !== 'view_image')), `hidden: ${sorted(p.hidden)}`)
  assert(sorted(p.insteadOf.search_files) === 'ys_glob,ys_grep', `search_files -> ${p.insteadOf.search_files}`)
  assert(p.insteadOf.create_directory?.[0] === 'ys_write_file', 'create_directory is not ys_write_file\'s job')
  assert(p.places.length === 1 && p.places[0].mode === 'replace' && p.places[0].tools.includes('ys_run_command'), JSON.stringify(p.places))
  assert(p.nestPathPrefix === 'nest:', `prefix ${p.nestPathPrefix}`)
  for (const n of NEST_OTHER) assert(!p.hidden.has(n), `${n} has no job and was hidden`)
  return `${p.hidden.size} hidden`
})

await test('🔍 with ys_view_image in the request (Phase 4), view_image is hidden too; without it, it stays (D6)', async () => {
  const p = placementFor({ clientApp: 'yellowscript', toolNames: [...YS_TOOLS, 'ys_view_image', ...NEST] })
  assert(sorted(p.hidden) === sorted(NEST_FILE_TOOLS), `hidden: ${sorted(p.hidden)}`)
  assert(p.insteadOf.view_image?.[0] === 'ys_view_image', `view_image -> ${p.insteadOf.view_image}`)
  assert(!placementFor(CLIENTS.yellowscript).hidden.has('view_image'), 'view_image hidden with no ys_view_image present')
})

await test('🔍 run_python is hidden only when ys_run_script is in the request, and its notice gives no nest: advice', async () => {
  // Phase 2 of the yellowscript-tools plan: Nest's sandbox cannot see the
  // workspace, so an app that runs code there replaces it.
  assert(!placementFor(CLIENTS.yellowscript).hidden.has('run_python'), 'run_python hidden with no ys_run_script present')
  const p = placementFor({ clientApp: 'yellowscript', toolNames: [...YS_TOOLS, 'ys_run_script', ...NEST, 'run_python'] })
  assert(p.hidden.has('run_python') && p.insteadOf.run_python?.[0] === 'ys_run_script', `run_python -> ${p.insteadOf.run_python}`)
  const text = hiddenToolText('run_python', p)
  assert(text.includes('ys_run_script does that job') && !text.includes('nest:'), text)
  assert(hiddenToolText('read_file', p).includes('"nest:"'), 'a file tool lost its nest: advice')
  const twig = placementFor({ clientApp: 'twig', toolNames: [...TWIG_TOOLS, 'run_python'] })
  assert(!twig.hidden.has('run_python'), 'Twig lost run_python')
})

await test('🔍 Twig adds: nothing hidden, one place with every fs_* tool present, no Nest path prefix', async () => {
  const p = placementFor(CLIENTS.twig)
  assert(p.hidden.size === 0, `Twig hid ${sorted(p.hidden)}`)
  assert(p.places[0]?.mode === 'add' && sorted(p.places[0].tools) === sorted(TWIG_TOOLS), JSON.stringify(p.places))
  assert(p.nestPathPrefix === null, 'Twig spells Nest paths with a prefix')
})

await test('🔒 a client Nest does not know: nothing hidden, no place, no prefix', async () => {
  assert(CLIENTS.unknown.clientApp === null, `"acme-editor" resolved to ${CLIENTS.unknown.clientApp}`)
  const p = placementFor(CLIENTS.unknown)
  assert(p.app === null && p.hidden.size === 0 && p.places.length === 0 && p.nestPathPrefix === null, JSON.stringify(p))
})

await test('🔍 a place exists only when the app\'s file tools are in the request (D6)', async () => {
  // Yellowscript with no workspace open sends no ys_* file tools; a command
  // tool alone does no Nest job and makes no place.
  for (const toolNames of [NEST, [...NEST, 'ys_run_command'], []]) {
    const p = placementFor({ clientApp: 'yellowscript', toolNames })
    assert(p.hidden.size === 0 && p.places.length === 0, `${toolNames.join(',')}: hid ${sorted(p.hidden)}`)
  }
  // Only the jobs the present tools do: ys_read_file alone hides read_file alone.
  assert(sorted(placementFor({ clientApp: 'yellowscript', toolNames: ['ys_read_file', ...NEST] }).hidden) === 'read_file', 'hid a job no present tool does')
  assert(placementFor({ clientApp: 'twig', toolNames: NEST }).places.length === 0, 'Twig with no folder granted made a second place')
})

await test('which app: the surface, then redstart_client, then the payload; an unknown id is ignored', async () => {
  assert(detectClientApp({ surface: 'yellowscript', declared: 'twig', toolNames: TWIG_TOOLS }) === 'yellowscript', 'the surface did not win')
  assert(detectClientApp({ surface: 'nest-chat', declared: 'twig', toolNames: YS_TOOLS }) === 'twig', 'redstart_client did not beat the payload')
  assert(detectClientApp({ surface: 'nest-chat', declared: 'evil', toolNames: YS_TOOLS }) === 'yellowscript', 'an unknown id was not ignored')
  assert(detectClientApp({ surface: 'blueprints', toolNames: NEST }) === null, 'a surface with no app entry became one')
  assert(detectClientApp({ declared: { id: 'twig' } }) === null, 'a non-string id was taken')
  assert(appForTools(['fs_read_file']) === 'twig' && appForTools(['git_log']) === null, 'payload detection')
})

await test('🔒 identity only narrows: whatever app a client claims, nothing is added and only Nest tools leave', async () => {
  // A forged redstart_client (or one that does not match the tools sent) can
  // hide tools from its own request and nothing else (D5).
  const sent = [...YS_TOOLS, ...TWIG_TOOLS, ...NEST, 'acme_read']
  for (const claim of [null, 'twig', 'yellowscript', 'acme-editor', 'admin', '../etc', 42]) {
    const p = placementFor({ clientApp: detectClientApp({ declared: claim, toolNames: sent }), toolNames: sent })
    for (const n of p.hidden) assert(Object.hasOwn(TOOL_JOBS, n), `${String(claim)}: hid "${n}", which is not a Nest tool with a job`)
    for (const place of p.places) for (const n of place.tools) assert(sent.includes(n), `${String(claim)}: named "${n}", which the request does not carry`)
  }
})

console.log('\n-- search_tools and call_tool follow the session --')

setEmbedPortForTests(1) // nothing listens there: keyword search, no embedder
const schema = { type: 'object', properties: { path: { type: 'string' } } }
const catalog = [
  { name: 'write_file', description: 'Write a text file to the user\'s files', inputSchema: schema },
  { name: 'edit_file', description: 'Edit a text file by replacing text', inputSchema: schema },
  { name: 'search_files', description: 'Find files by name pattern', inputSchema: schema },
  { name: 'delete_file', description: 'Delete a file', inputSchema: schema },
  { name: 'view_image', description: 'Look at an image file', inputSchema: schema },
  { name: 'git_log', description: 'Show recent commits of a git repository', inputSchema: schema },
]
searchProvider.setToolCatalogProvider(() => catalog)
const called = []
searchProvider.setToolCaller(async (_account, name) => { called.push(name); return { content: [{ type: 'text', text: `ran ${name}` }] } })
const CFG = { toolRetrieval: { enabled: true } }
const sessionFor = (id, surface = null) => ({ placement: sessionPlacement(id ? { capabilities: { experimental: { [CLIENT_CAPABILITY]: { id } } } } : {}, surface) })

await test('🔍 the session\'s app: the surface or the initialize declaration; all its tools unless it says which', async () => {
  assert(sessionFor(null, 'yellowscript').placement.hidden.has('read_file'), 'a yellowscript key hid nothing')
  assert(sessionFor('yellowscript').placement.hidden.has('read_file'), 'a declared yellowscript hid nothing')
  assert(sessionFor('acme-editor').placement.hidden.size === 0, 'an unknown declaration hid tools')
  assert(sessionFor(null, 'nest-chat').placement.hidden.size === 0, 'a chat session hid tools')
  const some = sessionPlacement({ capabilities: { experimental: { [CLIENT_CAPABILITY]: { id: 'yellowscript', tools: ['ys_read_file'] } } } }, null)
  assert(sorted(some.hidden) === 'read_file', `a declared subset hid ${sorted(some.hidden)}`)
})

for (const [who, session] of Object.entries({ yellowscript: sessionFor('yellowscript'), twig: sessionFor('twig'), unknown: sessionFor('acme-editor') })) {
  await test(`🔍 ${who}: search never offers a hidden tool, call_tool refuses exactly the hidden ones`, async () => {
    const hidden = session.placement.hidden
    const ctx = { account: null, session }
    for (const query of ['write a file', 'find files by name', 'delete a file', 'look at an image', 'show commits']) {
      const text = (await searchProvider.callTool('search_tools', { query }, CFG, ctx)).content[0].text
      for (const n of hidden) assert(!new RegExp(`"name":"${n}"`).test(text), `"${query}" offered ${n}: ${text}`)
    }
    for (const t of catalog) {
      called.length = 0
      const r = await searchProvider.callTool('call_tool', { name: t.name, arguments: {} }, CFG, ctx)
      if (hidden.has(t.name)) {
        assert(r.isError && called.length === 0, `${t.name} ran though hidden`)
        assert(new RegExp(`Not run: ${t.name}`).test(r.content[0].text), r.content[0].text)
      } else {
        assert(!r.isError && called[0] === t.name, `${t.name} did not run: ${JSON.stringify(r)}`)
      }
    }
    return `${hidden.size} hidden`
  })
}

await test('an exact search for a hidden tool, and its call_tool refusal, name the app\'s tool and the nest: spelling', async () => {
  const ctx = { account: null, session: sessionFor('yellowscript') }
  const exact = (await searchProvider.callTool('search_tools', { query: 'delete_file' }, CFG, ctx)).content[0].text
  assert(/ys_delete_file does that job, in the workspace open in VS Code/.test(exact), exact)
  const refused = (await searchProvider.callTool('call_tool', { name: 'search_files', arguments: {} }, CFG, ctx)).content[0].text
  assert(/ys_glob or ys_grep/.test(refused) && /"nest:"/.test(refused), refused)
  assert(hiddenToolText('read_file', placementFor(CLIENTS.unknown)).includes('this app\'s own tools'), 'the no-app wording')
})

console.log('\n-- the prompt --')

const PROMPT_BASE = { config: {}, hasTools: true, toolsFiltered: true, now: new Date('2026-12-07T12:00:00Z') }
const promptFor = (who, extra = {}) => {
  const placement = placementFor(CLIENTS[who])
  const toolNames = CLIENTS[who].toolNames.filter((n) => !placement.hidden.has(n))
  // The catalog line: the request's deferred file tools that placement left.
  const groups = [{ label: 'File System', tools: ['write_file', 'search_files', 'delete_file'].filter((n) => !placement.hidden.has(n)), more: 0 }].filter((g) => g.tools.length)
  return { placement, ...composePrompt({ ...PROMPT_BASE, toolNames, placement, catalog: { groups, plugins: null }, ...extra }) }
}

await test('🔍 the locality text and the catalog example never name a hidden tool', async () => {
  for (const who of Object.keys(CLIENTS)) {
    const { placement, prompt, blocks } = promptFor(who)
    for (const n of placement.hidden) assert(!new RegExp(`\\b${n}\\b`).test(prompt), `${who}: the prompt names hidden ${n}`)
    const example = prompt.match(/call_tool\(\{"name": "([^"]+)"/)?.[1]
    assert(example && !placement.hidden.has(example), `${who}: the example calls ${example}`)
    assert(blocks.includes('locality') === (who !== 'unknown'), `${who}: locality ${blocks.includes('locality')}`)
  }
})

await test('Twig\'s locality text is what it was before the registry wrote it', async () => {
  const { prompt } = promptFor('twig')
  assert(prompt.includes(`Two different computers are involved here, and file tools are split between them. These act on the USER'S OWN computer, in a folder they granted to the Redstart desktop app: ${TWIG_TOOLS.join(', ')}. Every other file, data and repository tool acts on the Redstart server`), prompt.match(/Two different[^\n]*/)?.[0] ?? '(none)')
  // A caller that passes only clientToolNames (the prompt preview) gets the same block.
  const legacy = composePrompt({ ...PROMPT_BASE, clientToolNames: TWIG_TOOLS }).prompt
  assert(legacy.includes(`in a folder they granted to the Redstart desktop app: ${TWIG_TOOLS.join(', ')}.`), 'clientToolNames alone lost the block')
})

await test('🔍 Yellowscript\'s locality text names its tools, its place, and how to spell a Nest path', async () => {
  const { prompt } = promptFor('yellowscript')
  assert(prompt.includes(`File tools act in the workspace open in VS Code, where the user's work is: ${YS_TOOLS.join(', ')}.`), prompt.match(/File tools act[^\n]*/)?.[0] ?? '(none)')
  assert(prompt.includes('"nest:project/<name>/"') && prompt.includes('A path without "nest:" is in the workspace open in VS Code.'), 'the nest: spelling is not explained')
  assert(!prompt.includes('Two different computers'), 'Twig\'s paragraph leaked in')
})

await test('🔍 the project\'s files are spelled the app\'s way, with the app\'s tools', async () => {
  const project = { id: 'p1', name: 'Billing', instructions: '', filesPath: 'project/billing' }
  const ys = promptFor('yellowscript', { project }).prompt
  assert(ys.includes('Its shared files are in "nest:project/billing/": ys_list_directory and ys_read_file open them there.'), ys.match(/This conversation is in[^\n]*/)?.[0] ?? '(none)')
  const twig = promptFor('twig', { project }).prompt
  assert(twig.includes('Its shared files are in "project/billing/": list_files and read_file open them there.'), 'Twig lost Nest\'s spelling')
  const unknown = promptFor('unknown', { project }).prompt
  assert(unknown.includes('"project/billing/"') && !unknown.includes('nest:'), 'a client Nest does not know got the nest: spelling')
})

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  console.log(`\n${failed.length} FAILED:`)
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
  process.exit(1)
}
