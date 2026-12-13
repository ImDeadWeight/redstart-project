// =============================================================================
// Tests for daemon/eval-speed.mjs — generation speed from llama-server's
// timing lines (the header's tokens/min).
//
// Run:  node scripts/test-eval-speed.mjs
// =============================================================================

const { parseEvalTokensPerSec } = await import('../daemon/eval-speed.mjs')

const results = []
function test(name, fn) {
  try {
    fn()
    results.push({ name, pass: true })
    console.log(`  ok  - ${name}`)
  } catch (err) {
    results.push({ name, pass: false })
    console.log(`FAIL  - ${name}\n        ${err.message}`)
  }
}
function eq(a, b, message) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${message}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`)
}

// As llama-server b13002 printed them at default verbosity (2026-12-13).
const PROMPT = '0.05.732.525 I slot print_timing: id  0 | task 0 | prompt eval time =      65.67 ms /     6 tokens (   10.95 ms per token,    91.36 tokens per second)'
const EVAL = '0.05.732.530 I slot print_timing: id  0 | task 0 |        eval time =    1435.03 ms /    64 tokens (   22.78 ms per token,    43.90 tokens per second)'
const TOTAL = '0.05.732.531 I slot print_timing: id  0 | task 0 |       total time =    1500.70 ms /    70 tokens'

test('the generation line gives its speed', () => {
  eq(parseEvalTokensPerSec(EVAL), 43.9, 'b13002')
  eq(parseEvalTokensPerSec('llama_print_timings:        eval time =  2000.00 ms /   100 runs   (   20.00 ms per token,    50.00 tokens per second)'), 50, 'older builds')
})

test('the prompt-processing line is not generation (the tok/min bug)', () => {
  eq(parseEvalTokensPerSec(PROMPT), null, 'b13002')
  eq(parseEvalTokensPerSec('llama_print_timings: prompt eval time =   300.00 ms /  1200 tokens (    0.25 ms per token,  4000.00 tokens per second)'), null, 'older builds')
})

test('other lines and non-strings give nothing', () => {
  for (const x of [TOTAL, '', 'eval time = soon', null, undefined, 42]) eq(parseEvalTokensPerSec(x), null, String(x))
})

const passed = results.filter((r) => r.pass).length
console.log(`\n${passed}/${results.length} passed`)
if (passed !== results.length) process.exit(1)
