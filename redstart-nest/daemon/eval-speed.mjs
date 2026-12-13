'use strict'

// =============================================================================
// Redstart Nest — generation speed from llama-server's timing lines
// =============================================================================
// After each request llama-server prints two speeds (b13002, default
// verbosity):
//
//   slot print_timing: id  0 | task 0 | prompt eval time =   65.67 ms /  6 tokens (... 91.36 tokens per second)
//   slot print_timing: id  0 | task 0 |        eval time = 1435.03 ms / 64 tokens (... 43.90 tokens per second)
//
// Only the second is generation. The first is prompt processing, often
// thousands of tokens a second on a GPU, and it also contains "eval time =":
// the old pattern matched both, so the header's tokens/min average mixed the
// two (the "tok/min is inaccurate" known issue, found 2026-12-13). Older
// builds print the same pair as "llama_print_timings: prompt eval time" /
// "eval time"; the rule is the same.
// =============================================================================

const EVAL = /(?<!prompt )eval time\s+=.+?(\d+(?:\.\d+)?)\s+tokens per second/

/** Generation tokens per second from one log line, or null (prompt-processing lines included). */
export function parseEvalTokensPerSec(line) {
  if (typeof line !== 'string') return null
  const m = EVAL.exec(line)
  return m ? parseFloat(m[1]) : null
}
