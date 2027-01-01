// =============================================================================
// Invariant tests for daemon/llama-args.mjs — llama-server is
// localhost-only.
// =============================================================================
// The headline Priority-9 architecture invariant: the raw, unauthenticated
// llama.cpp inference server must NEVER be bound to a network-reachable address.
// LAN exposure is owned solely by the gateway (tools-gateway.mjs), which sits
// behind the auth gate and proxies to llama-server on a private +1 port. If a
// future change ever wires --host to a config field (e.g. a "network mode"
// toggle), these tests fail loudly.
//
// buildArgs() was extracted out of the old Electron main process (electron/main/index.mjs) specifically so this
// invariant can be exercised without booting Electron. Phase 8A.5 finished that
// job: the packaged-build check that picks the chat-ui path reads
// platform-paths.mjs's isPackaged() now instead of app.isPackaged, so there is
// no 'electron' anywhere in this module's graph and the auth-test-loader stub
// this suite used to register is no longer reached — or needed.
//
// What replaced it is initPaths(), called directly below. The paths module is
// fail-closed (reading before init throws, deliberately), and buildArgs() only
// wants the isPackaged flag that travels alongside the two directories; nothing
// here reads or writes either one.
//
// Run:  node scripts/test-llama-args.mjs
// =============================================================================

import { initPaths } from '../daemon/platform-paths.mjs'

// Two DISTINCT placeholders, not one string twice: Phase 8B.1 made initPaths()
// refuse a config directory that overlaps the capability base, and passing the
// same value for both turned that refusal into a hard throw at import time here
// — which halted the whole `npm run test:security` run at this file. Nothing in
// this suite reads either path; only the isPackaged flag travelling alongside
// them is wanted.
initPaths({ config: 'unused-by-buildArgs/config', capabilityBase: 'unused-by-buildArgs/data', isPackaged: false })

const { buildArgs, buildEmbedArgs, DEFAULT_MAX_REPLY_TOKENS } = await import('../daemon/llama-args.mjs')
const { EMBED_PORT } = await import('../daemon/ports.mjs')

// ---------------------------------------------------------------------------
// Harness (mirrors scripts/test-path-scope.mjs)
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

// Value that follows a given flag in an argv array (e.g. flagValue(args, '--host')).
function flagValue(args, flag) {
  const i = args.indexOf(flag)
  return i === -1 ? undefined : args[i + 1]
}

function count(args, flag) {
  return args.filter(a => a === flag).length
}

const baseConfig = {
  modelPath: 'C:\\models\\model.gguf',
  ctxSize: 8192,
  batchSize: 512,
  threads: 8,
  port: 1917,
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

console.log('\n-- llama-server localhost-only invariant --')

await test('🔍 --host is 127.0.0.1 for a default config', async () => {
  const args = buildArgs(baseConfig)
  assert(flagValue(args, '--host') === '127.0.0.1', `--host was ${flagValue(args, '--host')}`)
  assert(count(args, '--host') === 1, `expected exactly one --host, got ${count(args, '--host')}`)
})

await test('🔍 --host stays 127.0.0.1 no matter what config fields are set, incl. spoofed host/networkMode', async () => {
  // Throw every field the builder reads, plus fields it must NOT honor for the
  // bind address (host / networkMode / bindHost), across raw and quoted modes.
  const hostileConfigs = [
    { ...baseConfig, networkMode: '0.0.0.0' },
    { ...baseConfig, networkMode: 'network', host: '0.0.0.0' },
    { ...baseConfig, host: '0.0.0.0', bindHost: '0.0.0.0' },
    { ...baseConfig, gpuLayers: 40, nCpuMoe: 12, priority: 'high', noMmap: true, kvCache: 'aggressive' },
    { ...baseConfig, chatTemplateFile: 'C:\\t.jinja', chatTemplate: 'chatml' },
  ]
  for (const cfg of hostileConfigs) {
    for (const raw of [false, true]) {
      const args = buildArgs(cfg, raw)
      assert(flagValue(args, '--host') === '127.0.0.1', `--host was ${flagValue(args, '--host')} for ${JSON.stringify(cfg)} (raw=${raw})`)
      assert(count(args, '--host') === 1, `duplicate --host for ${JSON.stringify(cfg)}`)
    }
  }
})

await test('🔍 no argv token is a wildcard/LAN bind address (0.0.0.0 / ::) — structured config only', async () => {
  const args = buildArgs({ ...baseConfig, gpuLayers: 40, nCpuMoe: 12, priority: 'high', noMmap: true, kvCache: 'balanced' })
  for (const tok of args) {
    assert(tok !== '0.0.0.0' && tok !== '::' && tok !== '[::]', `wildcard bind address leaked into argv: ${tok}`)
  }
})

await test('🔍 llama-server runs on the private +1 port (gateway owns the public port)', async () => {
  const args = buildArgs({ ...baseConfig, port: 1917 })
  assert(flagValue(args, '--port') === '1918', `--port was ${flagValue(args, '--port')}, expected 1918`)
})

await test('base config always includes --jinja (native tool-calling) and the model path', async () => {
  const args = buildArgs(baseConfig)
  assert(args.includes('--jinja'), 'missing --jinja')
  assert(flagValue(args, '-m') === '"C:\\models\\model.gguf"', `unexpected -m value: ${flagValue(args, '-m')}`)
})

// The per-reply limit (-n): every profile gets one unless it says 0, so a model
// stuck inside a tool call stops on its own (2026-11-30: 29 minutes, 35,000 tokens).
await test('a profile with no reply limit gets the default -n; 0 means none; a number is used', async () => {
  assert(flagValue(buildArgs(baseConfig), '-n') === String(DEFAULT_MAX_REPLY_TOKENS), 'no default -n')
  assert(count(buildArgs({ ...baseConfig, maxReplyTokens: 0 }), '-n') === 0, '0 still limited')
  assert(flagValue(buildArgs({ ...baseConfig, maxReplyTokens: 40000 }), '-n') === '40000', 'custom limit ignored')
  assert(flagValue(buildArgs({ ...baseConfig, maxReplyTokens: 'junk' }), '-n') === String(DEFAULT_MAX_REPLY_TOKENS), 'junk not defaulted')
  // A hand-typed -n in the extra flags comes later, so it still wins.
  const args = buildArgs({ ...baseConfig, additionalArgs: '-n 999' })
  assert(args.lastIndexOf('-n') > args.indexOf('-n') && args[args.lastIndexOf('-n') + 1] === '999', 'extra flags cannot override')
})

// additionalArgs (the advanced-user free-text field) passes through, EXCEPT a
// --host override, which is stripped so it cannot defeat the localhost bind.
await test('additionalArgs passes through (non-host flags preserved)', async () => {
  const args = buildArgs({ ...baseConfig, additionalArgs: '--foo bar --baz' })
  const joined = args.join(' ')
  assert(joined.endsWith('--foo bar --baz'), `additionalArgs not appended: ${joined}`)
})

await test('additionalArgs: quotes keep a path with spaces in one argument', async () => {
  const extra = (additionalArgs, raw = true) => buildArgs({ ...baseConfig, additionalArgs }, raw).slice(buildArgs(baseConfig, raw).length)
  const same = (got, want) => assert(JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}`)
  same(extra('-md "D:\\My Models\\mtp.gguf" --foo'), ['-md', 'D:\\My Models\\mtp.gguf', '--foo'])
  same(extra("--lora '/m/a b.gguf'"), ['--lora', '/m/a b.gguf'])
  same(extra('--model-draft="/m/a b.gguf"'), ['--model-draft=/m/a b.gguf'])
  same(extra('-md "C:\\dir\\" --foo'), ['-md', 'C:\\dir\\', '--foo'])
  same(extra('--x ""'), ['--x', ''])
  // The preview shows it the way it has to be typed.
  same(extra('-md "/m/a b.gguf" --foo', false), ['-md', '"/m/a b.gguf"', '--foo'])
})

await test('additionalArgs saved before quotes meant anything split as they did', async () => {
  for (const text of ['--flash-attn on', '  -a   b ', '--chat-template-kwargs {"enable_thinking":false}', "-md /home/o'brien/m.gguf --foo", "--foo 'never closed", '--k={"a":"b"} --z', 'a"b c"d']) {
    const got = buildArgs({ ...baseConfig, additionalArgs: text }, true).slice(buildArgs(baseConfig, true).length)
    assert(JSON.stringify(got) === JSON.stringify(text.trim().split(/\s+/)), `${text} -> ${JSON.stringify(got)}`)
  }
})

await test('🔍 a --host override in additionalArgs is stripped (cannot defeat localhost bind)', async () => {
  for (const inject of ['"--host" 0.0.0.0', '\'--host\' "0.0.0.0"', '"--host=0.0.0.0"', '--host="0.0.0.0"', '--host 0.0.0.0', '--host=0.0.0.0', '-ngl 40 --host 0.0.0.0 --foo bar', '--foo x --host=:: --baz']) {
    const args = buildArgs({ ...baseConfig, additionalArgs: inject })
    assert(flagValue(args, '--host') === '127.0.0.1', `--host became ${flagValue(args, '--host')} via additionalArgs "${inject}"`)
    assert(count(args, '--host') === 1, `duplicate --host from additionalArgs "${inject}": ${args.filter(a => a === '--host').length}`)
    for (const tok of args) {
      assert(tok !== '0.0.0.0' && tok !== '::' && tok !== '[::]', `wildcard bind leaked via additionalArgs "${inject}": ${tok}`)
    }
  }
})

await test('non-host flags survive alongside a stripped --host override', async () => {
  const args = buildArgs({ ...baseConfig, additionalArgs: '-ngl 40 --host 0.0.0.0 --foo bar' })
  const joined = args.join(' ')
  assert(joined.includes('-ngl 40') && joined.includes('--foo bar'), `legit additionalArgs lost: ${joined}`)
})


console.log('\n-- the embedding server is localhost-only too --')

await test('🔍 buildEmbedArgs binds 127.0.0.1 and nothing else', async () => {
  const args = buildEmbedArgs('/models/embed.gguf')
  assert(flagValue(args, '--host') === '127.0.0.1', `--host was ${flagValue(args, '--host')}`)
  assert(count(args, '--host') === 1, `expected exactly one --host, got ${count(args, '--host')}`)
  for (const tok of args) {
    assert(tok !== '0.0.0.0' && tok !== '::' && tok !== '[::]', `wildcard bind leaked: ${tok}`)
  }
})

await test('🔍 the embedding port is the fixed EMBED_PORT, never derived from config.port', async () => {
  const args = buildEmbedArgs('/models/embed.gguf')
  assert(flagValue(args, '--port') === String(EMBED_PORT), `--port was ${flagValue(args, '--port')}, expected ${EMBED_PORT}`)
  // buildEmbedArgs takes a path, not a config, so there is no config.port for it
  // to read even by accident — this pins that signature.
  assert(buildEmbedArgs.length <= 2, 'buildEmbedArgs grew a config argument — chat settings must not reach this process')
})

await test('🔒 the embedding server serves no UI', async () => {
  const args = buildEmbedArgs('/models/embed.gguf')
  assert(!args.includes('--path'), 'the embedding server was given a static file root')
})

await test('the embedding server stays on the CPU', async () => {
  const args = buildEmbedArgs('/models/embed.gguf')
  assert(flagValue(args, '-ngl') === '0', `-ngl was ${flagValue(args, '-ngl')} — this would take VRAM from the chat model`)
  assert(args.includes('--embeddings'), 'no --embeddings: this would launch a second chat server')
})

await test('the model path is quoted for the preview and raw for the spawn', async () => {
  const spacey = 'C:\\Program Files\\models\\embed.gguf'
  assert(flagValue(buildEmbedArgs(spacey), '-m') === `"${spacey}"`, 'preview form did not quote a path with spaces')
  assert(flagValue(buildEmbedArgs(spacey, true), '-m') === spacey, 'raw form quoted the path — spawn would look for a file whose name includes quotes')
})

await test('no --pooling is guessed before the model is chosen', async () => {
  assert(!buildEmbedArgs('/models/embed.gguf').includes('--pooling'), 'a pooling mode was pinned without reading the GGUF that defines it')
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const failed = results.filter(r => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  console.log(`\n${failed.length} FAILED:`)
  for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`)
  process.exit(1)
}
