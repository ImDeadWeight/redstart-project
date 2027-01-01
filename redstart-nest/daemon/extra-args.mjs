'use strict'

// =============================================================================
// Redstart Nest — splitting the "Extra llama-server flags" field
// =============================================================================
// The field is one line of text; llama-server takes a list of arguments. This
// is the one place that turns the first into the second, so the launch
// (llama-args.mjs) and the draft-model check (model-compat.mjs) agree.
//
// Quotes group a value that has spaces: -md "D:\My Models\mtp.gguf". It is not
// a shell, and deliberately reads less as syntax than one would, because every
// field saved before quotes meant anything must still split as it did:
//   - a quote opens a group only at the start of an argument or right after the
//     = of --flag=, so {"enable_thinking":false} and /home/o'brien/m.gguf are
//     untouched;
//   - it closes only before a space or the end, and one that never closes is an
//     ordinary character;
//   - a backslash is an ordinary character, since Windows paths are full of them.
// =============================================================================

// One argument: an optional --flag= and a quoted value, or a run of non-spaces.
const ARG = /(?:(-[^\s"'=]*=)?(?:"([^"]*)"|'([^']*)')(?=\s|$))|\S+/g

/**
 * @param {unknown} text the field as typed
 * @returns {string[]} the arguments, quotes removed
 */
export function splitExtraArgs(text) {
  if (typeof text !== 'string') return []
  return [...text.matchAll(ARG)].map((m) => {
    const quoted = m[2] ?? m[3]
    return quoted === undefined ? m[0] : (m[1] ?? '') + quoted
  })
}

/** An argument as the command preview shows it: quoted when it has to be. */
export function quoteForPreview(arg) {
  if (arg !== '' && !/\s/.test(arg)) return arg
  return arg.includes('"') ? `'${arg}'` : `"${arg}"`
}
