// =============================================================================
// Generate daemon/llama-archs.json: the model architectures the pinned
// llama.cpp build knows.
// =============================================================================
// llama.cpp runs a model only if its architecture is implemented in C++, one
// family at a time, and the names are the table LLM_ARCH_NAMES in
// src/llama-arch.cpp. That table, read at the exact tag release.yml bundles
// (LLAMA_TAG), is what "this Nest can run it" means: model-compat.mjs checks
// a GGUF's general.architecture against it, before download and before launch.
//
// The JSON is committed, so dev runs and the suites need no network. Moving
// the llama.cpp pin means running this again; test-model-compat.mjs fails
// while the JSON's tag and release.yml's LLAMA_TAG differ.
//
// Run:  node scripts/gen-llama-archs.mjs            (the tag from release.yml)
//       node scripts/gen-llama-archs.mjs b12700     (another tag)
// =============================================================================

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(here, '..', '..')
const out = path.join(here, '..', 'daemon', 'llama-archs.json')

/** release.yml's LLAMA_TAG. Exported for the suite. */
export function releaseLlamaTag(yml = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8')) {
  const m = /^\s*LLAMA_TAG:\s*([A-Za-z0-9._-]+)\s*$/m.exec(yml)
  if (!m) throw new Error('LLAMA_TAG not found in release.yml')
  return m[1]
}

/**
 * The architecture names in llama-arch.cpp's LLM_ARCH_NAMES table, sorted,
 * without the "(unknown)" placeholder. Throws when the table is not found or
 * looks wrong, so a moved table fails loudly instead of shipping an empty list.
 */
export function parseArchNames(source) {
  const start = source.indexOf('LLM_ARCH_NAMES')
  if (start < 0) throw new Error('LLM_ARCH_NAMES not found')
  const end = source.indexOf('};', start)
  if (end < 0) throw new Error('LLM_ARCH_NAMES has no end')
  const names = []
  for (const m of source.slice(start, end).matchAll(/\{\s*LLM_ARCH_[A-Z0-9_]+\s*,\s*"([^"]+)"\s*\}/g)) {
    if (m[1] !== '(unknown)') names.push(m[1])
  }
  if (names.length < 50 || !names.includes('llama')) throw new Error(`LLM_ARCH_NAMES looks wrong (${names.length} names)`)
  return [...new Set(names)].sort()
}

async function main() {
  const tag = process.argv[2] || releaseLlamaTag()
  if (!/^[A-Za-z0-9._-]+$/.test(tag)) throw new Error(`bad tag ${tag}`)
  const url = `https://raw.githubusercontent.com/ggml-org/llama.cpp/${tag}/src/llama-arch.cpp`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  const architectures = parseArchNames(await res.text())
  const json = { tag, source: `ggml-org/llama.cpp ${tag} src/llama-arch.cpp LLM_ARCH_NAMES`, architectures }
  fs.writeFileSync(out, JSON.stringify(json, null, 2) + '\n', 'utf8')
  console.log(`${path.relative(process.cwd(), out)}: ${architectures.length} architectures at ${tag}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exit(1) })
}
