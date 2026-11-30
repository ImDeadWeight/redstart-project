'use strict'

// =============================================================================
// Redstart Nest — will this GGUF run as a chat model here?
// =============================================================================
// GGUF holds weights. The code that runs a model (its layers, attention and
// tokenizer) is written into llama.cpp by hand, one architecture at a time, so
// a model runs only when:
//
//   1. the bundled llama.cpp knows its architecture (llama-archs.json, the
//      LLM_ARCH_NAMES table at the pinned tag; scripts/gen-llama-archs.mjs);
//   2. it is a model you chat with, not a helper: a speculative-decoding draft
//      head (dflash, eagle3, gemma4-assistant: llama.cpp runs them only
//      beside a target model) or a vision projector (clip);
//   3. the file was converted the way this build reads it. Nothing short of
//      loading it can tell, so explainLoadFailure() turns llama-server's own
//      error into a sentence afterwards.
//
// Found on a Mac (2026-11-30): "dspark-Inkling-2-Mini-BF16.gguf", 318M, was a
// DFlash draft head named like the model. llama-server failed with a tensor
// shape error the launcher showed only as "Process exited with code 1".
//
// classifyArchitecture() serves both checks that come before a load: the Hub's
// gguf.architecture before a download (hf-catalog.mjs getModelDetail) and the
// local header before a launch (ipc/server.mjs, ipc/models.mjs). "Not in the
// list" is a warning, never a block: a custom llama-server binary (Settings)
// may be newer than the bundled one.
// =============================================================================

import * as fs from 'fs'
import * as path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))

/** The architectures the bundled llama.cpp knows: { tag, architectures: string[] }. */
export const LLAMA_ARCHS = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(here, 'llama-archs.json'), 'utf8'))
    if (typeof raw?.tag === 'string' && Array.isArray(raw.architectures)) {
      return { tag: raw.tag, architectures: raw.architectures.filter(a => typeof a === 'string') }
    }
  } catch { /* missing or malformed: every check answers "unknown" */ }
  return { tag: null, architectures: [] }
})()

// Architectures that load but are not a chat model on their own. Each from
// llama.cpp's own source at the pin, not from the name alone:
//   draft      llama_model_has_encoder() lists eagle3 and dflash as encoders
//              for a target model; gemma4-assistant reads the target's memory
//              through cparams.ctx_other.
//   projector  "clip": a dummy entry "only used by llama-quantize"; vision
//              projectors carry it.
//   embedding  encoder-only / embedding families: they load, but return
//              vectors, not text (Nest's own search model runs separately).
const ROLES = {
  draft: ['dflash', 'eagle3', 'gemma4-assistant'],
  projector: ['clip'],
  embedding: [
    'bert', 'modern-bert', 'nomic-bert', 'nomic-bert-moe', 'neo-bert', 'jina-bert-v2', 'jina-bert-v3',
    'eurobert', 'gemma-embedding', 'gemma-embedding2', 'llama-embed', 't5encoder',
  ],
}
const ROLE_OF = new Map(Object.entries(ROLES).flatMap(([role, archs]) => archs.map(a => [a, role])))

const ROLE_MESSAGE = {
  draft: 'This is a speed-up helper (a draft head) for another model, not a model you can chat with on its own.',
  projector: 'This is a vision projector: it is loaded alongside its model, not on its own.',
  embedding: 'This is an embedding model: it turns text into numbers for search and cannot hold a conversation.',
}

/**
 * What an architecture means for this Nest.
 *
 * @param {string|null|undefined} architecture general.architecture
 * @param {{ archs?: { tag: string|null, architectures: string[] } }} [opts]
 * @returns {{ architecture: string|null, role: 'chat'|'draft'|'projector'|'embedding',
 *   support: 'supported'|'unsupported'|'unknown', usable: boolean, tag: string|null, message: string|null }}
 *   `usable` false means do not offer it as the chat model (helpers); an
 *   unsupported architecture stays usable, with a warning.
 */
export function classifyArchitecture(architecture, { archs = LLAMA_ARCHS } = {}) {
  const arch = typeof architecture === 'string' && architecture ? architecture.trim().toLowerCase() : null
  const tag = archs.tag
  if (!arch) return { architecture: null, role: 'chat', support: 'unknown', usable: true, tag, message: null }
  const role = ROLE_OF.get(arch) ?? 'chat'
  const known = archs.architectures.length ? archs.architectures.includes(arch) : null
  const support = known === null ? 'unknown' : known ? 'supported' : 'unsupported'
  if (role !== 'chat') {
    return { architecture: arch, role, support, usable: role === 'embedding', tag, message: ROLE_MESSAGE[role] }
  }
  return {
    architecture: arch, role, support, usable: true, tag,
    message: support === 'unsupported'
      ? `The llama.cpp bundled with Nest (${tag}) does not support the "${arch}" architecture yet. It will not load until a Nest update brings a newer llama.cpp.`
      : null,
  }
}

// ---------------------------------------------------------------------------
// After a failed load: llama-server's last lines, as a sentence.
// ---------------------------------------------------------------------------
// Ordered: the first rule whose pattern appears anywhere in the tail wins, so
// the specific causes come before the generic "error loading model". Patterns
// are llama.cpp's own wording at the pin (llama-model-loader.cpp,
// llama-vocab.cpp, ggml-backend) plus the older forms still seen in the wild.
const FAILURE_RULES = [
  {
    kind: 'unsupported_architecture',
    re: /unknown model architecture: '([^']+)'/i,
    message: (m, tag) => `This model's architecture ("${m[1]}") is not supported by the llama.cpp ${tagPhrase(tag)}. It needs a newer llama.cpp; a later Nest update may bring one.`,
  },
  {
    kind: 'unsupported_tokenizer',
    re: /unknown pre-tokenizer type: '([^']+)'/i,
    message: (m, tag) => `This model's tokenizer ("${m[1]}") is not supported by the llama.cpp ${tagPhrase(tag)}. It needs a newer llama.cpp; a later Nest update may bring one.`,
  },
  // No rule for "requires ctx_other to be set": llama.cpp prints it as a
  // NORMAL warning while it measures a draft model's memory ("this warning is
  // normal during memory fitting"), so it says nothing about why a launch
  // failed. A draft head as the model is refused at launch instead.
  {
    kind: 'bad_conversion',
    re: /check_tensor_dims|has wrong shape|missing tensor|wrong number of tensors|done_getting_tensors|tensor '[^']+' not found/i,
    message: () => 'This file does not match what llama.cpp expects for its model type: it was converted with a different llama.cpp version, or it is not the model it is named as (a speed-up helper, say). Try the same model from Unsloth, bartowski or LM Studio.',
  },
  {
    kind: 'unsupported_quant',
    re: /invalid ggml type|unknown ggml type|unsupported tensor type|tensor type \d+ is not supported/i,
    message: (_m, tag) => `This file uses a quantization type the llama.cpp ${tagPhrase(tag)} cannot read. Choose a common quant such as Q4_K_M.`,
  },
  {
    kind: 'not_gguf',
    re: /invalid magic|failed to read magic|not a GGUF|gguf_init_from_file[^\n]*failed|tensor data is not within the file bounds|file is corrupted|unexpectedly reached end of file/i,
    message: () => 'This file is incomplete or damaged. Delete it and download it again.',
  },
  {
    kind: 'out_of_memory',
    re: /out of memory|failed to allocate|unable to allocate|cudaMalloc failed|ErrorOutOfDeviceMemory|insufficient memory|kIOGPUCommandBufferCallbackErrorOutOfMemory/i,
    message: () => 'There was not enough memory to load this model. Try a smaller quant, a shorter context, or close other apps.',
  },
  {
    // Got as far as the speed-up helper (-md, from Additional arguments) and
    // then died, with nothing more specific said: found on a Mac, a Gemma 4
    // MTP head left in a profile whose model was changed to Inkling 2
    // segfaulted right after "loading draft model".
    kind: 'draft_failed',
    re: /loading draft model '([^']+)'/i,
    message: (m) => `llama-server stopped while loading the speed-up helper "${m[1].split(/[/\\]/).pop()}" from Additional arguments. It probably belongs to a different model: remove the -md option (and --spec-type) from Additional arguments on the Model page, then start again.`,
  },
  {
    kind: 'load_failed',
    re: /error loading model|failed to load model/i,
    message: () => 'llama.cpp could not load this model. The server log has the details.',
  },
]

function tagPhrase(tag) {
  return tag ? `bundled with Nest (${tag})` : 'bundled with Nest'
}

/**
 * Explain why llama-server exited, from the tail of its output.
 *
 * @param {string[]} lines the last lines llama-server printed
 * @param {{ tag?: string|null }} [opts] the bundled llama.cpp tag, for the wording
 * @returns {{ kind: string, message: string } | null} null when nothing matched
 */
export function explainLoadFailure(lines, { tag = LLAMA_ARCHS.tag } = {}) {
  if (!Array.isArray(lines) || lines.length === 0) return null
  const text = lines.join('\n')
  for (const rule of FAILURE_RULES) {
    const m = rule.re.exec(text)
    if (m) return { kind: rule.kind, message: rule.message(m, tag) }
  }
  return null
}

// ---------------------------------------------------------------------------
// A speed-up helper in Additional arguments that belongs to another model
// ---------------------------------------------------------------------------

/**
 * The draft model path given in a free-text additionalArgs (-md X,
 * --model-draft X, --model-draft=X), split the way llama-args.mjs splits it.
 */
export function draftModelFromArgs(additionalArgs) {
  if (typeof additionalArgs !== 'string' || !additionalArgs.trim()) return null
  const toks = additionalArgs.trim().split(/\s+/)
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]
    if ((t === '-md' || t === '--model-draft') && toks[i + 1]) return toks[i + 1]
    const eq = /^(?:-md|--model-draft)=(.+)$/.exec(t)
    if (eq) return eq[1]
  }
  return null
}

/**
 * Whether a speed-up HEAD can serve this model. Only heads are judged: an
 * MTP/assistant head is built for one family ("gemma4-assistant" serves
 * "gemma4"; an "mtp-" file carries its family's own architecture). An
 * ordinary small model used as the draft is left alone, since llama.cpp
 * accepts another architecture when the vocabularies agree, and so are DFlash
 * and EAGLE heads, whose architecture does not name their family.
 *
 * @param {string|null} mainArch   the model's general.architecture
 * @param {string|null} draftArch  the draft file's general.architecture
 * @param {{ draftIsHead?: boolean, draftName?: string }} [opts] draftIsHead:
 *   the file is a head by name (isDraftHeadFile), whatever its architecture
 * @returns {string|null} why they do not fit, or null when they may
 */
export function draftMismatch(mainArch, draftArch, { draftIsHead = false, draftName = 'the speed-up helper' } = {}) {
  const main = typeof mainArch === 'string' ? mainArch.toLowerCase() : null
  const draft = typeof draftArch === 'string' ? draftArch.toLowerCase() : null
  if (!main || !draft) return null
  let family = null
  if (draft.endsWith('-assistant')) family = draft.slice(0, -'-assistant'.length)
  else if (draftIsHead && ROLE_OF.get(draft) !== 'draft') family = draft
  if (!family || family === main) return null
  return `The speed-up helper in Additional arguments ("${draftName}") is made for ${family} models, but this model is ${main}. `
    + 'Remove the -md option (and --spec-type) from Additional arguments on the Model page, or choose a matching model.'
}
