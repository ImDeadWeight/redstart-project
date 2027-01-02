// =============================================================================
// How the chosen model fits this computer, beside the settings that change it
// =============================================================================
// The daemon asks llama.cpp's own planner (daemon/launch-tuning.mjs describeFit)
// and sorts the answer into a few kinds; this puts each in plain words. It only
// ever suggests: a shorter context is one press away, never applied by itself.
// Nothing is shown when the fit is not known (no NVIDIA GPU, or several).
// =============================================================================

import { useEffect, useRef, useState } from 'react'
import { api } from '../api/redstart'
import type { LaunchFit, LlamaConfig } from '../types'
import { btnCls } from './ui'

/** Typing in a number field should not start a measurement per digit. */
const SETTLE_MS = 500

const gb = (mib: number | undefined) => `${((mib ?? 0) / 1024).toFixed(1)} GB`

const TONE = {
  good: 'border-emerald-900 bg-emerald-950/40 text-emerald-200',
  note: 'border-amber-900 bg-amber-950/40 text-amber-200',
  plain: 'border-zinc-800 bg-zinc-950 text-zinc-200',
}

function describe(fit: LaunchFit): { tone: keyof typeof TONE; title: string; detail: string } | null {
  const gpu = `It needs ${gb(fit.gpuNeedMiB)} of GPU memory, and ${gb(fit.gpuFreeMiB)} is ${fit.running ? 'usable on this card' : 'free'}.`
  // Sharing the experts out is the tuning's own work, so without it this is only a big model.
  const kind = !fit.tuned && (fit.kind === 'experts' || fit.kind === 'experts-short') ? 'big' : fit.kind
  switch (kind) {
    case 'fits':
      return { tone: 'good', title: 'Fits your GPU', detail: gpu }
    case 'spills':
      return { tone: 'note', title: 'A little too big for your GPU at this length', detail: `${gpu} The rest runs on the processor, which is slower.` }
    case 'experts':
      return {
        tone: 'good', title: 'Shared between your GPU and memory',
        detail: fit.ramNeedMiB
          ? `The busiest parts stay on the GPU. This takes ${gb(fit.ramNeedMiB)} of free memory, and ${gb(fit.ramFreeMiB)} is free.`
          : 'The busiest parts stay on the GPU, when enough memory is free at the start.',
      }
    case 'experts-short':
      return {
        tone: 'note', title: 'Would run faster with more free memory',
        detail: `The faster way needs ${gb(fit.ramNeedMiB)} of free memory, and ${gb(fit.ramFreeMiB)} is free. Closing programs that use about ${gb(Math.max(103, (fit.ramNeedMiB ?? 0) - (fit.ramFreeMiB ?? 0)))} would be enough.`,
      }
    case 'big':
      return { tone: 'note', title: 'Too big for your GPU', detail: `${gpu} The rest runs on the processor, which is slower.` }
    case 'placed':
      return { tone: 'plain', title: 'Placed by this profile', detail: 'The advanced settings say what goes on the GPU, so Nest leaves that alone.' }
    default:
      return null
  }
}

export function FitNote({ config, isRunning, onUseContext }: {
  config: LlamaConfig
  isRunning: boolean
  onUseContext: (tokens: number) => void
}) {
  const [fit, setFit] = useState<LaunchFit | null>(null)
  const [checking, setChecking] = useState(false)
  const [again, setAgain] = useState(0)
  // Tools, ports and the rest do not change what fits.
  const { tools: _tools, port: _port, host: _host, networkMode: _networkMode, ...matters } = config
  const key = JSON.stringify(matters)
  const latest = useRef(config)
  latest.current = config
  const lastModel = useRef('')

  useEffect(() => {
    const asked = latest.current
    let stale = false
    // Another model's answer is wrong here; the same model's is only out of date.
    if (lastModel.current !== asked.modelPath) setFit(null)
    lastModel.current = asked.modelPath
    if (!asked.modelPath || !(asked.ctxSize > 0)) { setFit(null); setChecking(false); return }
    setChecking(true)
    const timer = setTimeout(() => {
      api().llama.fit(asked)
        .then(f => { if (!stale) setFit(f) }, () => { if (!stale) setFit(null) })
        .finally(() => { if (!stale) setChecking(false) })
    }, SETTLE_MS)
    return () => { stale = true; clearTimeout(timer) }
  }, [key, isRunning, again])

  const said = fit && describe(fit)
  if (!said) return checking ? <p className="mt-4 text-[13px] text-zinc-500" role="status">Checking how this fits your computer…</p> : null
  const suggest = (fit.kind === 'spills' || fit.kind === 'big') && fit.wholeCtx && fit.wholeCtx < config.ctxSize ? fit.wholeCtx : null

  return (
    <div className={`mt-4 max-w-3xl rounded-lg border px-3 py-2.5 text-[13px] ${TONE[said.tone]} ${checking ? 'opacity-60' : ''}`} role="status">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <span className="text-sm font-medium">{said.title}</span>
        <button type="button" onClick={() => setAgain(n => n + 1)} disabled={checking} className={btnCls.subtle}>{checking ? 'Checking…' : 'Check again'}</button>
      </div>
      <p className="mt-0.5 text-zinc-300">{said.detail}</p>
      {suggest && (
        <div className="mt-2 flex flex-wrap items-center gap-3 text-zinc-300">
          <span>Up to about {suggest.toLocaleString()} tokens, all of it fits and it runs faster.</span>
          <button type="button" onClick={() => onUseContext(suggest)} className={btnCls.chip}>Use {suggest.toLocaleString()}</button>
        </div>
      )}
      {!fit.tuned && fit.kind !== 'placed' && <p className="mt-1 text-zinc-400">“Tune speed for this model” is off, under Advanced settings.</p>}
    </div>
  )
}
