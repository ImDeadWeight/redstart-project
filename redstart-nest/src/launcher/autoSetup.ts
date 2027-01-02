// =============================================================================
// What to do with the settings Nest works out for a model just chosen
// =============================================================================
// Applied only where nobody set anything: no profile in use, and the value is
// still the starting one or the one Nest put there itself (config.autoSetup).
// Everything else is offered beside the model, one press away. Pure, so
// scripts/test-auto-setup.mjs can run it.
// =============================================================================

import type { LlamaConfig, SetupSuggestion } from './types'

type Values = { ctxSize: number; threads: number }

/** A fresh Nest's values (DEFAULT_CONFIG in types.ts). */
export const STARTING: Values = { ctxSize: 4096, threads: 4 }

/** The settings with what may be changed changed, or the same object when nothing may. */
export function applySetup(config: LlamaConfig, s: Values, inProfile: boolean): LlamaConfig {
  // GPU layers or experts placed by hand: the sizes were worked out without them.
  if (inProfile || config.gpuLayers != null || config.nCpuMoe != null) return config
  const own = config.autoSetup ?? STARTING
  const ctx = config.ctxSize === own.ctxSize
  const threads = config.threads === own.threads
  if (!ctx && !threads) return config
  return {
    ...config,
    ...(ctx ? { ctxSize: s.ctxSize } : {}),
    ...(threads ? { threads: s.threads } : {}),
    // Only what Nest chose is remembered as its own, so a value set by hand stays that.
    autoSetup: { ctxSize: ctx ? s.ctxSize : own.ctxSize, threads: threads ? s.threads : own.threads },
  }
}

/** Taking the offer: both values, and Nest's own from here on. */
export function takeSetup(config: LlamaConfig, s: Values): LlamaConfig {
  return { ...config, ctxSize: s.ctxSize, threads: s.threads, autoSetup: { ctxSize: s.ctxSize, threads: s.threads } }
}

const HOW: Record<string, string> = {
  comfortable: 'The whole model fits your GPU.',
  tight: 'The whole model fits your GPU.',
  'experts-offload': 'It is shared between your GPU and memory.',
  'partial-offload': 'It is too big for your GPU, so part of it runs on the processor, which is slower.',
  cpu: 'The processor runs it, which is slower than a GPU.',
}

const tokens = (n: number) => `${Math.round(n / 1024)}K tokens`

/** The line beside the model, and whether there is something to press. */
export function setupLine(config: LlamaConfig, s: SetupSuggestion): { text: string; offer: boolean } | null {
  if (!s.ok) {
    return s.reason === 'wont-fit' ? { text: 'This model is too big for this computer. A smaller size of it, or a smaller model, would run.', offer: false } : null
  }
  const how = HOW[s.verdict] ?? ''
  if (config.ctxSize === s.ctxSize && config.threads === s.threads) return { text: `Set up for this computer: ${tokens(s.ctxSize)} of memory for each conversation. ${how}`, offer: false }
  return { text: `Suggested for this computer: ${tokens(s.ctxSize)} of memory for each conversation and ${s.threads} threads. ${how} Your own settings were left alone.`, offer: true }
}
