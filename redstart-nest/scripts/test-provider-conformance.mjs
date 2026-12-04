// =============================================================================
// Provider conformance harness — one invariant battery, every MCP provider.
// =============================================================================
// The ecosystem direction (Redstart Core as shared infrastructure) requires
// every capability provider to "expose a common interface regardless of which
// application consumes them." This suite makes that a TESTED guarantee: instead
// of hand-writing the same security checks per provider, it defines them once
// and runs them against every provider over the real MCP boundary. Adding a new
// provider to the registry below gives it these invariants for free.
//
// The invariants, for every provider:
//   1. Disabled  -> none of its tools are advertised in tools/list.
//   2. Disabled  -> every one of its tools is refused on a DIRECT tools/call
//                   (isError result, not executed) — proving tools/list
//                   filtering is not the only gate.
//   3. Enabled   -> it advertises its tools.
//   4. Enabled   -> malformed input yields an isError result, never a crash or
//                   an unhandled JSON-RPC error, and the server stays up.
//
// Drives the real mcp-server.mjs over the shared SSE client. Postgres needs a
// reachable throwaway database for the enabled-phase checks (invariants 3/4);
// without one those are skipped, but its disabled-phase checks (1/2) still run.
//
// Run:  node scripts/test-provider-conformance.mjs
// =============================================================================

import { registerElectronStub } from './electron-stub-hooks.mjs'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { connectMcpClient } from './lib/mcp-test-client.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_FIXTURE = path.join(__dirname, 'fixtures', 'fake-mcp-server.mjs')

const dirs = {
  userData: fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-conformance-userdata-')),
  docs: fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-conformance-docs-')),
  sqlite: fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-conformance-sqlite-')),
  vault: fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-conformance-vault-')),
  git: fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-conformance-git-')),
  fs: fs.mkdtempSync(path.join(os.tmpdir(), 'redstart-conformance-fs-')),
}
process.env.REDSTART_TEST_USERDATA_DIR = dirs.userData

registerElectronStub()

// Explicit, main-thread trigger for the stub's platform-paths.mjs initialization.
// module.register() hooks run in a separate worker thread, so a side effect
// inside auth-test-loader.mjs itself can't reach this thread's copy of
// platform-paths.mjs -- only an ordinary import, resolved here in the main
// thread, can. Needed because production code no longer imports 'electron'
// at all in several modules this suite exercises, so nothing else would
// trigger the stub's initPaths() call.
await import('./electron-stub.mjs')

const { startMcpServer, stopMcpServer, updateMcpConfig } = await import('../daemon/mcp-server.mjs')
const { setAuthRequired } = await import('../daemon/auth.mjs')
const { CAPABILITY_TOOL_NAMES } = await import('../daemon/tools-definitions.mjs')
const fsProvider = await import('../daemon/filesystem-mcp-provider.mjs')
const { addPlugin, updatePlugin, removePlugin } = await import('../daemon/plugin-registry.mjs')

// This suite exercises providers, not the auth gate (which has its own suite).
setAuthRequired(false)

const MCP_PORT = 48092
const PG_URL = process.env.REDSTART_TEST_PG_URL || 'postgresql://postgres:postgres@127.0.0.1:5432/postgres'

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const results = []

async function test(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, pass: true, detail })
    console.log(`  ok  - ${name}${detail ? `  (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, pass: false, detail: err.message })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

async function isPostgresReachable(connectionString) {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1500 })
  try {
    await client.connect()
    await client.query('SELECT 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// Baseline: every capability present but DISABLED. Enabling one provider is
// this baseline plus that provider's override, so no test leaks state into the
// next.
// ---------------------------------------------------------------------------

function disabledBase() {
  return {
    webFetch: { enabled: false, whitelistEnabled: true, allowedBaseUrls: [], activeTools: [], maxFetchTokens: 2000 },
    postgres: { enabled: false, connectionString: null, maxRows: 200 },
    documents: { enabled: false, outputDir: dirs.docs },
    sqlite: { enabled: false, rootDir: dirs.sqlite, maxRows: 200 },
    vault: { enabled: false, rootDir: dirs.vault },
    git: { enabled: false, rootDir: dirs.git },
    fileSystem: { enabled: false, rootDir: dirs.fs },
    scholar: { enabled: false, venueFilter: null, saveDir: dirs.docs },
  }
}

// ---------------------------------------------------------------------------
// Provider registry. Each entry: the tool names it owns, how to enable it, the
// tools it should advertise once enabled, and a deliberately-malformed call for
// the bad-input invariant. An entry may also define async setup/teardown hooks
// (awaited around the enabled phase) — file-system needs them to spawn/stop its
// external server-filesystem child process, which the in-process providers
// don't require.
// ---------------------------------------------------------------------------

const PLUGIN_ID = 'conformanceplugin'

// Registered once, up front, always as `enabled: false` — an INSTALLED plugin
// is present in every phase of this suite (including the disabled-phase
// invariants below), exactly as a real admin install would leave it until
// switched on. The install-level flag alone is not enough to activate it
// (plan decision D-a); each provider's own `setup`/`teardown` hooks flip it.
{
  const add = addPlugin({
    id: PLUGIN_ID,
    displayName: 'Conformance Fixture Plugin',
    source: { kind: 'command', command: process.execPath, args: [PLUGIN_FIXTURE, 'normal'] },
    resolvedCommand: process.execPath,
    resolvedArgs: [PLUGIN_FIXTURE, 'normal'],
    env: {},
    timeoutMs: 15000,
    enabled: false,
    allowWrite: false,
    allowDestructive: false,
    tools: [
      { name: 'echo', description: 'Echo the supplied text back.', inputSchema: {}, class: 'read' },
      { name: 'write_thing', description: 'Pretends to write something.', inputSchema: {}, class: 'write' },
    ],
  })
  if (!add.ok) throw new Error(`could not register the conformance fixture plugin: ${add.error}`)
}

const PROVIDERS = [
  {
    name: 'web-fetch',
    tools: ['web_fetch', 'web_search'],
    enable: () => ({ webFetch: { enabled: true, whitelistEnabled: false, allowedBaseUrls: [], activeTools: [], maxFetchTokens: 2000 } }),
    advertised: ['web_fetch', 'web_search'],
    badCall: { name: 'web_fetch', arguments: {} }, // missing required url
  },
  {
    name: 'documents',
    tools: CAPABILITY_TOOL_NAMES.documents,
    enable: () => ({ documents: { enabled: true, outputDir: dirs.docs } }),
    advertised: CAPABILITY_TOOL_NAMES.documents,
    badCall: { name: 'create_document', arguments: {} }, // missing title/content
  },
  {
    name: 'sqlite',
    tools: CAPABILITY_TOOL_NAMES.sqlite,
    enable: () => ({ sqlite: { enabled: true, rootDir: dirs.sqlite, maxRows: 200 } }),
    advertised: CAPABILITY_TOOL_NAMES.sqlite,
    badCall: { name: 'sqlite_query', arguments: {} }, // missing database/sql
  },
  {
    name: 'vault',
    tools: CAPABILITY_TOOL_NAMES.vault,
    enable: () => ({ vault: { enabled: true, rootDir: dirs.vault } }),
    advertised: CAPABILITY_TOOL_NAMES.vault,
    badCall: { name: 'vault_get', arguments: { path: '../../etc/passwd' } }, // traversal
  },
  {
    name: 'git',
    tools: CAPABILITY_TOOL_NAMES.git,
    enable: () => ({ git: { enabled: true, rootDir: dirs.git } }),
    advertised: CAPABILITY_TOOL_NAMES.git,
    badCall: { name: 'git_status', arguments: { repo: '../../etc' } }, // traversal
  },
  {
    name: 'file-system',
    tools: CAPABILITY_TOOL_NAMES.file_system,
    enable: () => ({ fileSystem: { enabled: true, rootDir: dirs.fs } }),
    // delete_file belongs to the capability but is destructive-class, and this
    // config leaves allowDestructive at its secure default (false) — so it is
    // correctly absent from tools/list even with the capability fully enabled.
    // That gap between "in the capability" and "advertised" is the permission
    // gate doing its job; test-mcp-capabilities.mjs drives both sides of it.
    advertised: CAPABILITY_TOOL_NAMES.file_system.filter((t) => t !== 'delete_file'),
    badCall: { name: 'edit_file', arguments: { path: '../../../etc/passwd', edits: [{ oldText: 'root', newText: 'x' }] } }, // traversal (containment gate)
    // Served by a spawned server-filesystem child — spawn + handshake before the
    // enabled-phase checks, tear the process down after.
    setup: async (cfg) => { await fsProvider.syncFilesystemProvider(cfg.fileSystem) },
    teardown: () => { fsProvider.stopFilesystemProvider() },
  },
  {
    name: 'scholar',
    tools: CAPABILITY_TOOL_NAMES.scholar,
    enable: () => ({ scholar: { enabled: true, venueFilter: null, saveDir: dirs.docs } }),
    advertised: CAPABILITY_TOOL_NAMES.scholar,
    badCall: { name: 'scholar_get', arguments: {} }, // missing id
  },
  {
    // Retrieval's own tool. Its "enabled" switch is the retrieval setting
    // rather than a capability folder, and its disabled phase is the one that
    // matters most: with retrieval off it must be neither advertised nor
    // callable, or a model on an unfiltered server wastes turns searching a
    // list it can already read in full.
    name: 'search-tools',
    tools: ['search_tools'],
    enable: () => ({ toolRetrieval: { enabled: true } }),
    advertised: ['search_tools'],
    badCall: { name: 'search_tools', arguments: {} }, // missing required query
  },
  {
    // Host-resolved tools (interaction-tools.mjs). "Enabled" is not a config
    // switch but the CLIENT's declaration at initialize, so its enabled phase
    // runs on a second connection that declares it; the disabled phase runs on
    // the shared client, which declares nothing — the position every client
    // other than chat-ui and the bench is in. A direct call is an error either
    // way: nothing on the server can answer a question.
    name: 'interaction',
    tools: ['ask_user', 'update_plan'],
    enable: () => ({}),
    clientCapabilities: { experimental: { 'redstart/hostTools': { names: ['ask_user', 'update_plan'] } } },
    advertised: ['ask_user', 'update_plan'],
    badCall: { name: 'ask_user', arguments: {} },
  },
  {
    // Artifacts (artifacts plan §6): the six the server answers.
    name: 'artifacts',
    tools: CAPABILITY_TOOL_NAMES.artifacts.filter((t) => t !== 'artifact_check'),
    enable: () => ({ artifacts: { enabled: true } }),
    advertised: CAPABILITY_TOOL_NAMES.artifacts.filter((t) => t !== 'artifact_check'),
    badCall: { name: 'artifact_edit', arguments: { id: '../../etc', path: '../x', old_string: 1 } }, // malformed id, traversal, wrong type
  },
  {
    // artifact_check is host-resolved (D11): advertised only to a client that
    // declares it, like ask_user, and only while artifacts is on.
    name: 'artifacts-check',
    tools: ['artifact_check'],
    enable: () => ({ artifacts: { enabled: true } }),
    clientCapabilities: { experimental: { 'redstart/hostTools': { names: ['artifact_check'] } } },
    advertised: ['artifact_check'],
    badCall: { name: 'artifact_check', arguments: {} },
  },
  {
    name: 'postgres',
    tools: CAPABILITY_TOOL_NAMES.postgres,
    enable: () => ({ postgres: { enabled: true, connectionString: PG_URL, maxRows: 200 } }),
    advertised: CAPABILITY_TOOL_NAMES.postgres,
    badCall: { name: 'postgres_query', arguments: {} }, // missing sql
    needsDb: true,
  },
  {
    // A third-party stdio MCP plugin — the one provider whose child is a
    // real, separately-installed process rather than a Redstart module. Both
    // switches (registry `enabled` + this cfg entry, plan decision D-a) must
    // be on for the provider to answer at all; `setup` flips the registry
    // half, `enable()` (folded into the shared enabledConfig) flips the other.
    name: 'plugin',
    tools: [`${PLUGIN_ID}__echo`, `${PLUGIN_ID}__write_thing`],
    enable: () => ({ [PLUGIN_ID]: { enabled: true } }),
    advertised: [`${PLUGIN_ID}__echo`, `${PLUGIN_ID}__write_thing`],
    // "sabotage" is not among the fixture's two tools — the client's
    // tools/call rejects with -32601, plugin-provider.mjs catches it and
    // returns an isError result rather than letting the exception escape.
    badCall: { name: `${PLUGIN_ID}__sabotage`, arguments: {} },
    setup: async () => { updatePlugin(PLUGIN_ID, { enabled: true }) },
    teardown: () => { updatePlugin(PLUGIN_ID, { enabled: false }) },
  },
]

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  await startMcpServer(MCP_PORT, disabledBase())
  const client = await connectMcpClient(`http://127.0.0.1:${MCP_PORT}`)

  const listNames = async () => (await client.call('tools/list')).result.tools.map(t => t.name)

  // -- Phase 0: the provider interface itself --------------------------------
  //
  // Every provider takes callTool(name, args, cfg, ctx) — ctx carries the
  // authenticated account so a provider can scope what it touches to whoever
  // asked. Most providers ignore it (shared read-only reference material is the
  // same for everyone); the write capabilities use it for per-account roots.
  //
  // Asserted here because JS silently tolerates a missing parameter: a provider
  // written against the old 3-argument signature would keep working, keep
  // passing every other test, and quietly serve every account from one folder.
  console.log('\n-- provider interface --')

  const providerModules = {
    'web-fetch': await import('../daemon/web-fetch-tool.mjs'),
    documents: await import('../daemon/documents-tool.mjs'),
    sqlite: await import('../daemon/sqlite-tool.mjs'),
    vault: await import('../daemon/vault-tool.mjs'),
    git: await import('../daemon/git-tool.mjs'),
    'file-system': await import('../daemon/filesystem-mcp-provider.mjs'),
    scholar: await import('../daemon/scholar-tool.mjs'),
    postgres: await import('../daemon/postgres-tool.mjs'),
    interaction: await import('../daemon/interaction-tools.mjs'),
  }

  await test('🔍 every provider declares the 4-argument callTool(name, args, cfg, ctx)', async () => {
    for (const [name, mod] of Object.entries(providerModules)) {
      assert(typeof mod.callTool === 'function', `${name} exports no callTool`)
      assert(
        mod.callTool.length === 4,
        `${name}.callTool takes ${mod.callTool.length} arguments — it would silently ignore the caller's identity`,
      )
      assert(typeof mod.toolDefs === 'function', `${name} exports no toolDefs`)
    }
    return `${Object.keys(providerModules).length} providers`
  })

  await test('a provider behaves identically with and without a ctx (identity is inert so far)', async () => {
    // Phase 3 only threads identity through; nothing consumes it yet. This pins
    // that, so the phase that starts consuming it has a clear before-picture.
    const cfg = { ...disabledBase(), vault: { enabled: true, rootDir: dirs.vault } }
    const withoutCtx = await providerModules.vault.callTool('vault_tags', {}, cfg)
    const withCtx = await providerModules.vault.callTool('vault_tags', {}, cfg, {
      account: { id: 'abc', username: 'someone' },
    })
    assert(
      JSON.stringify(withoutCtx) === JSON.stringify(withCtx),
      'a shared read-only capability changed behaviour based on who asked',
    )
  })

  // -- Phase 1: disabled-provider invariants (all providers, all off) --------
  console.log('\n-- disabled: not advertised, not directly callable --')
  updateMcpConfig(disabledBase())

  for (const p of PROVIDERS) {
    await test(`[${p.name}] disabled: none of its tools are advertised`, async () => {
      const names = await listNames()
      const leaked = p.tools.filter(t => names.includes(t))
      assert(leaked.length === 0, `advertised while disabled: ${leaked.join(', ')}`)
    })

    await test(`🔍 [${p.name}] disabled: every tool is refused on a direct call`, async () => {
      for (const tool of p.tools) {
        const res = await client.call('tools/call', { name: tool, arguments: {} })
        assert(res.result?.isError === true, `${tool} was not refused when disabled: ${JSON.stringify(res.result ?? res.error)}`)
      }
    })
  }

  // -- Phase 2: enabled-provider invariants (one provider on at a time) ------
  console.log('\n-- enabled: advertised + malformed input is handled, not fatal --')
  const pgReachable = await isPostgresReachable(PG_URL)

  for (const p of PROVIDERS) {
    if (p.needsDb && !pgReachable) {
      console.log(`  skip - [${p.name}] enabled-phase (no database reachable at ${PG_URL.replace(/:[^:@]*@/, ':***@')})`)
      continue
    }

    const enabledConfig = { ...disabledBase(), ...p.enable() }
    updateMcpConfig(enabledConfig)
    if (p.setup) await p.setup(enabledConfig)

    // A provider enabled by the client's declaration gets its own connection.
    const enabledClient = p.clientCapabilities
      ? await connectMcpClient(`http://127.0.0.1:${MCP_PORT}`, { capabilities: p.clientCapabilities })
      : client
    const enabledNames = async () => (await enabledClient.call('tools/list')).result.tools.map(t => t.name)

    await test(`[${p.name}] enabled: advertises its tools`, async () => {
      const names = await enabledNames()
      const missing = p.advertised.filter(t => !names.includes(t))
      assert(missing.length === 0, `enabled but not advertised: ${missing.join(', ')}`)
    })

    if (p.clientCapabilities) {
      await test(`🔒 [${p.name}] a client that declared nothing still does not see it`, async () => {
        const names = await listNames()
        const leaked = p.tools.filter(t => names.includes(t))
        assert(leaked.length === 0, `offered to a client that cannot answer it: ${leaked.join(', ')}`)
      })
    }

    await test(`🔍 [${p.name}] enabled: malformed input -> isError, not a crash`, async () => {
      const res = await enabledClient.call('tools/call', p.badCall)
      assert(res.result?.isError === true, `expected isError for ${p.badCall.name}, got ${JSON.stringify(res.result ?? res.error)}`)
    })

    if (enabledClient !== client) enabledClient.close()
    if (p.teardown) await p.teardown()
    updateMcpConfig(disabledBase())
  }

  // -- Phase 3: the server survived the whole battery ------------------------
  await test('the MCP server is still alive and answering after the full battery', async () => {
    const names = await listNames()
    assert(Array.isArray(names), 'tools/list did not return a tool array')
  })

  client.close()
  stopMcpServer()

  // ---------------------------------------------------------------------------
  // Cleanup + summary
  // ---------------------------------------------------------------------------
  removePlugin(PLUGIN_ID)
  for (const d of Object.values(dirs)) fs.rmSync(d, { recursive: true, force: true })

  const failed = results.filter(r => !r.pass)
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  if (failed.length) {
    console.log(`\n${failed.length} FAILED:`)
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
    process.exit(1)
  }
  process.exit(0)
}

main().catch(err => { console.error(err); process.exit(1) })
