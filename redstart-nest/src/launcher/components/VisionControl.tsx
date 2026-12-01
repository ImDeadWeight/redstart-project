// =============================================================================
// VisionControl — "sees images" / "text only · Look for vision" on a model row
// =============================================================================
// A model reads images only with its vision projector (mmproj) beside it. One
// downloaded before Nest fetched projectors, or copied in by hand, has none,
// and nothing used to say one existed (found 2026-11-30: both of the owner's
// models had one published). This control finds it (vision-finder.mjs) and
// fetches only the projector.
//
// "Look for vision" sends the model's file name to Hugging Face, so it is a
// click, never automatic. Progress rides the shared download channel, tagged
// `vision:<file>`.
// =============================================================================

import { useState } from 'react'
import { api } from '../api/redstart'
import type { DownloadProgress, LocalModelFile, VisionLookup } from '../types'
import { btnCls } from './ui'

const gb = (n: number | null | undefined) => (typeof n === 'number' ? `${(n / 1024 ** 3).toFixed(1)} GB` : 'size unknown')

type Phase =
  | { kind: 'idle' }
  | { kind: 'looking' }
  | { kind: 'result'; lookup: VisionLookup }
  | { kind: 'adding' }
  | { kind: 'added' }
  | { kind: 'error'; message: string }

export function VisionControl({ file, projectorFiles, progress, isActiveRunning, onChanged }: {
  file: LocalModelFile
  /** Projector files already in the models folder, for pairing by hand. */
  projectorFiles: string[]
  progress: DownloadProgress | null
  /** This is the model the server is running now: a change needs a restart. */
  isActiveRunning: boolean
  onChanged: () => Promise<void> | void
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })

  if (file.visionProjector) {
    return (
      <span data-tip={`Loads with ${file.visionProjector}, so it can see images`}>
        {' · '}<span className="text-emerald-300">sees images</span>
        {phase.kind === 'added' && isActiveRunning && <span className="text-amber-300"> · restart the model to use it</span>}
      </span>
    )
  }

  const look = async () => {
    setPhase({ kind: 'looking' })
    const r = await api().models.findVision(file.name)
    setPhase(r.ok ? { kind: 'result', lookup: r } : { kind: 'error', message: r.error })
  }
  const add = async () => {
    setPhase({ kind: 'adding' })
    const r = await api().models.addVision(file.name)
    if (r.ok) { setPhase({ kind: 'added' }); await onChanged(); return }
    setPhase(r.cancelled ? { kind: 'idle' } : { kind: 'error', message: r.error || 'Could not add vision' })
  }
  const pair = async (projector: string) => {
    const r = await api().models.pairProjector({ model: file.name, projector })
    if (r.ok) { setPhase({ kind: 'added' }); await onChanged() }
    else setPhase({ kind: 'error', message: r.error || 'Could not pair it' })
  }

  const fromFolder = projectorFiles.length > 0 && (
    <select defaultValue="" onChange={e => { if (e.target.value) void pair(e.target.value) }}
      className="ml-2 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[12px] text-zinc-300"
      aria-label={`Use a vision projector from the models folder for ${file.name}`}>
      <option value="">Use a projector from the folder…</option>
      {projectorFiles.map(p => <option key={p} value={p}>{p}</option>)}
    </select>
  )

  const mine = progress && progress.artifactId === `vision:${file.name}` ? progress : null
  const pct = mine && mine.totalBytes ? Math.round(((mine.receivedBytes ?? 0) / mine.totalBytes) * 100) : null

  return (
    <span className="inline">
      {' · '}<span>text only</span>
      {phase.kind === 'idle' && <>
        {' '}<button type="button" onClick={look} className={btnCls.subtle}
          data-tip="Ask Hugging Face where this file came from and whether a vision projector (the part that lets a model see images) is published for it. Sends the file's name.">
          Look for vision
        </button>
        {fromFolder}
      </>}
      {phase.kind === 'looking' && <span className="text-zinc-400"> · looking on Hugging Face…</span>}
      {phase.kind === 'result' && phase.lookup.ok && (
        phase.lookup.found
          ? phase.lookup.projector
            ? <span className="block text-zinc-300">
                {phase.lookup.repoId} publishes a vision projector for it ({gb(phase.lookup.projector.size)}).{' '}
                <button type="button" onClick={add} className={btnCls.chip}>Add vision</button>
              </span>
            : <span className="block text-zinc-400">{phase.lookup.repoId} publishes no vision projector for it: this model reads text only.{fromFolder}</span>
          : <span className="block text-zinc-400">Not found on Hugging Face (no repo has this exact file). If you have its projector, put it in the models folder.{fromFolder}</span>
      )}
      {phase.kind === 'adding' && <span className="block text-zinc-300">
        Downloading the vision projector{pct !== null ? `… ${pct}%` : '…'}{' '}
        <button type="button" onClick={() => { void api().models.cancelDownload() }} className={btnCls.subtle}>Cancel</button>
      </span>}
      {phase.kind === 'error' && <span className="block text-amber-300">{phase.message}{' '}
        <button type="button" onClick={() => setPhase({ kind: 'idle' })} className={btnCls.subtle}>OK</button></span>}
    </span>
  )
}
