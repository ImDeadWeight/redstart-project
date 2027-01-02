// =============================================================================
// Hugging Face browser — the body of the Model page's "Find models" popup.
// =============================================================================
// The explorer layout (components/HubBrowser.tsx): recommended publishers on
// the left, results in the middle, the opened model on the right. A search
// term searches inside the chosen publisher; picking another keeps the term.
//
// Nothing here reaches the network until Connect is pressed (useModelCatalog's
// rule). Shows FACTS first: each download is drawn against the machine's GPU
// memory and RAM. A size alone is not a verdict (part of a file may stay on
// disk), so the bar never marks a file "too big". "Check fit" on a row reads
// that quant's GGUF headers from Hugging Face (hub-fit.mjs, a few MB, on the
// click only) and gives a verdict: what goes on the GPU, in RAM, and what is
// read from disk, at a 64K context with Balanced memory saving.
//
// "Models that see images" and "Hide gated models" filter the results that
// came back (the Hub has no such query), so they narrow the 50 shown rather
// than search further.
// =============================================================================

import { useEffect, useRef, useState } from 'react'
import { api } from '../api/redstart'
import type { ModelCatalogHook } from '../hooks/useModelCatalog'
import type { FitCheck, HardwareSpecs, LocalModelFile, ModelArtifact, ModelDetail, ModelPick } from '../types'
import { btnCls } from '../components/ui'
import {
  DownloadTray, FactChips, HubLayout, HubSearchBar, MemoryBar, MemoryScale, PaneMessage, ResultHeader, ResultRow,
  ScopeSelect, SidebarHeading, SidebarItem, SidebarSwitch, fmtSize, quantRange, useDebouncedEffect,
} from '../components/HubBrowser'

type FitState = { state: 'checking' } | { state: 'done'; fit: FitCheck } | { state: 'error'; error: string }

const VERDICT: Record<FitCheck['verdict'], { text: string; cls: string }> = {
  comfortable: { text: 'Fits in GPU memory', cls: 'text-green-400' },
  tight: { text: 'Fits in GPU memory, with little to spare', cls: 'text-green-400' },
  'experts-offload': { text: 'Runs with some experts in RAM (a little slower)', cls: 'text-green-300' },
  'partial-offload': { text: 'Runs partly on the CPU (slower)', cls: 'text-amber-300' },
  'wont-fit': { text: 'Too big for this computer', cls: 'text-red-400' },
}
const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`
const kctx = (n: number) => `${Math.round(n / 1024)}K`

/** One line under a checked row: the verdict, the context, and where the memory goes. */
function fitLine(fit: FitCheck): string {
  const where = [
    fit.gpuBytes > 0 && `${gb(fit.gpuBytes)} GPU`,
    fit.ramBytes > 0 && `${gb(fit.ramBytes)} RAM`,
    fit.diskBytes > 0 && `${gb(fit.diskBytes)} read from disk`,
  ].filter(Boolean).join(', ')
  if (fit.verdict === 'wont-fit' || fit.ctx === null) return where ? `Needs ${where}` : ''
  const ctx = fit.ctx < fit.targetCtx ? `at ${kctx(fit.ctx)} context (not ${kctx(fit.targetCtx)})` : `at ${kctx(fit.ctx)} context`
  return [ctx, where].filter(Boolean).join(' · ')
}

const params = (n: number | null) => !n ? null : n >= 1e9 ? `${(n / 1e9).toFixed(1)}B parameters` : `${(n / 1e6).toFixed(0)}M parameters`

export function HuggingFaceBrowser({ catalog, hardware, onDone, inUse, onUse }: {
  catalog: ModelCatalogHook
  hardware: HardwareSpecs | null
  onDone: () => void
  /** The chosen model's path, '' when none. */
  inUse: string
  /** Choose a downloaded model and close. */
  onUse: (path: string) => void
}) {
  const {
    catalogEnabled, connectCatalog,
    publishers, publisher, setPublisher, query, setQuery, sort, setSort,
    models, searching, searchError, runSearch,
    detail, detailLoading, detailError, description, openModel, closeModel,
    localNames, localFiles, picks, picking,
    progress, downloading, downloadError, downloadLabel, download, cancelDownload,
  } = catalog
  const [seesImages, setSeesImages] = useState(false)
  const [hideGated, setHideGated] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  // Fit checks, by repo revision and quant: a revision's files never change.
  const [fits, setFits] = useState<Record<string, FitState>>({})
  const checkFit = async (a: ModelArtifact) => {
    if (!detail?.revision) return
    const key = `${detail.repoId}@${detail.revision}:${a.id}`
    setFits(f => ({ ...f, [key]: { state: 'checking' } }))
    try {
      const r = await api().models.checkFit({ repoId: detail.repoId, revision: detail.revision, artifact: a })
      setFits(f => ({ ...f, [key]: r.ok && r.fit ? { state: 'done', fit: r.fit } : { state: 'error', error: r.error || 'The check failed.' } }))
    } catch (err) {
      setFits(f => ({ ...f, [key]: { state: 'error', error: err instanceof Error ? err.message : 'The check failed.' } }))
    }
  }

  // Typing searches by itself once the term settles; Enter searches now.
  useDebouncedEffect(() => { if (catalogEnabled) runSearch() }, [query])

  if (!catalogEnabled) {
    return (
      <div className="space-y-4 px-5 py-5 text-sm leading-relaxed text-zinc-300">
        <p>
          Redstart doesn&rsquo;t contact Hugging Face until you ask it to. Connecting fetches model listings
          over the internet. Nothing about your conversations is sent.
        </p>
        <button type="button" onClick={connectCatalog} className={btnCls.primary}>Connect to Hugging Face</button>
      </div>
    )
  }

  const pickSource = (id: string) => { setPublisher(id); void runSearch({ publisher: id }) }
  const scopeLabel = publishers.find(p => p.id === publisher)?.label ?? publisher
  const rows = models.filter(m => (!seesImages || m.vision) && (!hideGated || !m.gated))
  const where = publisher ? `from ${scopeLabel}` : 'on Hugging Face'
  const summary = searching ? 'Searching…'
    : `${rows.length}${rows.length < models.length ? ` of ${models.length}` : ''} model${rows.length === 1 ? '' : 's'} ${where}${query.trim() ? ` matching “${query.trim()}”` : ''}`
  const open = (repoId: string) => { setOpenId(repoId); setMore(false); void openModel(repoId) }
  const back = () => { setOpenId(null); closeModel() }

  const sidebar = (<>
    <SidebarHeading>Publishers</SidebarHeading>
    {publishers.map(p => <SidebarItem key={p.id} label={p.label} note={p.note} active={publisher === p.id} onClick={() => pickSource(p.id)} />)}
    <SidebarHeading>Everywhere</SidebarHeading>
    <SidebarItem label="All of Hugging Face" active={!publisher} onClick={() => pickSource('')} />
    <SidebarHeading>Show only</SidebarHeading>
    <SidebarSwitch label="Models that see images" checked={seesImages} onChange={setSeesImages} />
    <SidebarSwitch label="Hide gated models" checked={hideGated} onChange={setHideGated} />
    <p className="mt-auto px-2.5 pt-3 text-[11.5px] leading-snug text-zinc-400">
      These publishers convert models carefully. A search of all of Hugging Face also finds abandoned and mislabeled repos.
    </p>
  </>)

  const results = (<>
    <HubSearchBar
      scopes={publisher ? [{ label: scopeLabel, onClear: () => pickSource('') }] : []}
      query={query} onQuery={setQuery} onSubmit={() => void runSearch()}
      placeholder={publisher ? `Search ${scopeLabel}’s models…` : 'Search all of Hugging Face for GGUF models…'}
      sort={sort} onSort={s => { setSort(s); void runSearch({ sort: s }) }}>
      <ScopeSelect value={publisher} onChange={pickSource}
        options={[...publishers.map(p => ({ id: p.id, label: p.label })), { id: '', label: 'All of Hugging Face' }]} />
    </HubSearchBar>
    {!query.trim() && (picking || picks) && (
      <Recommended picks={picks} picking={picking} localFiles={localFiles} inUse={inUse} onUse={onUse} onOpen={open}
        downloading={downloading} activeRepo={downloading ? progress?.repoId ?? null : null} error={openId ? null : downloadError}
        onDownload={p => download(p.artifact, { repoId: p.repoId, revision: p.revision })} />
    )}
    <div className="px-4 pb-2 text-[12.5px] text-zinc-400">{summary}</div>
    <ResultHeader second="Sizes offered" />
    <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
      {searchError && <p className="px-2 py-3 text-sm text-red-400">{searchError}</p>}
      {rows.map(m => (
        <ResultRow key={m.repoId} active={openId === m.repoId} onClick={() => open(m.repoId)}
          title={m.repoId.split('/').slice(1).join('/')}
          tags={<>
            <span>{m.author}</span>
            {m.vision && <span className="text-blue-300">· sees images</span>}
            {m.gated && <span className="text-amber-300">· gated</span>}
          </>}
          second={quantRange(m.quants)} downloads={m.downloads} updated={m.lastModified} />
      ))}
      {!searching && !searchError && rows.length === 0 && (
        <div className="px-4 py-10 text-center text-[13.5px] text-zinc-400">
          No GGUF models match here.
          {publisher && <> <button type="button" onClick={() => pickSource('')} className={btnCls.subtle}>Search all of Hugging Face</button></>}
        </div>
      )}
    </div>
  </>)

  const detailPane = detailLoading ? <PaneMessage>Loading model details…</PaneMessage>
    : detailError ? <PaneMessage><span className="text-red-400">{detailError}</span></PaneMessage>
    : !detail ? <PaneMessage>Choose a model to see the sizes it comes in.</PaneMessage>
    : (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="border-b border-zinc-800 px-4 pb-3 pt-4">
          <div className="text-xs text-zinc-400">{detail.repoId.split('/')[0]}</div>
          <h3 className="mt-0.5 break-all text-[15px] font-semibold text-zinc-100">{detail.repoId.split('/').slice(1).join('/')}</h3>
          <FactChips facts={[
            params(detail.paramCount),
            detail.experts && `${detail.experts.total} experts, ${detail.experts.active} active`,
            detail.contextLength && `${(detail.contextLength / 1024).toFixed(0)}K context`,
            detail.architecture,
            detail.license,
          ]} />
          {description && (
            <div className="mt-2.5 text-[12.5px]">
              <p className={`whitespace-pre-line text-zinc-300 ${more ? '' : 'line-clamp-3'}`}>{description.text}</p>
              {more && (
                <p className="mt-1 text-zinc-400">
                  {description.source === 'base_model'
                    ? `From the model card of ${description.repoId}, which this build was quantized from.`
                    : 'From this repository’s own model card, which may describe the conversion rather than the model.'}
                </p>
              )}
              <button type="button" onClick={() => setMore(v => !v)} className="mt-0.5 text-[12.5px] text-orange-400 hover:text-orange-300">{more ? 'Less' : 'More'}</button>
            </div>
          )}
          {detail.gated && (
            <p className="mt-2.5 rounded-lg bg-amber-950/50 px-3 py-2 text-[12.5px] text-amber-200">
              Gated: it needs a Hugging Face account, which Redstart does not use. Download it yourself and put it in the models folder.
            </p>
          )}
          <ModelChecks detail={detail} />
        </div>
        <div className="flex items-baseline gap-2 px-4 pb-1.5 pt-3">
          <h4 className="flex-1 text-[13px] font-semibold text-zinc-100">Choose a size</h4>
          {hardware && <span className="text-[11px] text-zinc-400" data-tip="Check fit reads the file's header from Hugging Face (a few MB) to work out what goes on the GPU, in RAM, and what stays on disk" data-tip-end="">bar: the file against your GPU and RAM</span>}
        </div>
        {downloadError && <p className="px-4 pb-1 text-[12.5px] text-red-400">{downloadError}</p>}
        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
          {detail.artifacts.map(a => (
            <ArtifactRow key={a.id} artifact={a} hardware={hardware}
              suggested={!!picks?.some(p => p.repoId === detail.repoId && p.artifact.id === a.id)}
              already={a.files.some(f => localNames.has((f.rfilename.split('/').pop() || '').toLowerCase()))}
              blocked={downloading || detail.gated || !a.complete || !!a.flagged || detail.compat?.usable === false}
              blockedTip={detail.gated ? 'Gated models need a Hugging Face account'
                : a.flagged ? 'Hugging Face’s security scan flagged a file in this download'
                : detail.compat?.usable === false ? 'Not a model you can chat with on its own'
                : !a.complete ? 'Part of this file set is missing on Hugging Face'
                : downloading ? 'One download at a time' : undefined}
              active={downloading && progress?.repoId === detail.repoId && progress?.artifactId === a.id}
              onDownload={() => download(a)}
              fit={detail.revision ? fits[`${detail.repoId}@${detail.revision}:${a.id}`] : undefined}
              onCheckFit={detail.revision && a.complete && !detail.gated && detail.compat?.usable !== false ? () => void checkFit(a) : undefined} />
          ))}
          <MemoryScale hardware={hardware} />
          <p className="mx-2 mt-3 text-[11.5px] leading-snug text-zinc-400">
            Larger sizes are closer to the original model and need more memory. A model can run partly on the GPU and partly in RAM; llama-server places it when it starts. Check fit reads a size&rsquo;s file header (a few MB, not the model) and says what goes where on this computer, at a 64K context with Balanced memory saving. It is an estimate that errs high.
          </p>
        </div>
      </div>
    )

  const pct = progress?.totalBytes ? Math.min(100, Math.round(((progress.receivedBytes || 0) / progress.totalBytes) * 100)) : 0
  const footer = (<>
    {downloading
      ? <DownloadTray label={`Downloading ${downloadLabel || progress?.repoId || ''}`} pct={pct} onCancel={cancelDownload}
          detail={[progress?.totalBytes ? `${fmtSize(progress.receivedBytes ?? 0)} of ${fmtSize(progress.totalBytes)}` : '', progress?.bytesPerSec ? `${(progress.bytesPerSec / 1024 ** 2).toFixed(1)} MB/s` : ''].filter(Boolean).join(' · ')} />
      : <span className="flex-1 text-[12.5px] text-zinc-400">Downloads go to the models folder, one at a time. Each file is checked against its published sha256 when it has one.</span>}
    <button type="button" onClick={onDone} className={btnCls.primary}>Done</button>
  </>)

  return <HubLayout sidebar={sidebar} results={results} detail={detailPane} detailOpen={!!openId} onBack={back} footer={footer} />
}

/**
 * The first thing in the browser: one model for someone who does not want to
 * choose, from Download to Use this without opening anything. The others that
 * suit the computer are a line below it.
 */
function Recommended({ picks, picking, localFiles, inUse, onUse, onOpen, downloading, activeRepo, error, onDownload }: {
  picks: ModelPick[] | null
  picking: boolean
  localFiles: LocalModelFile[]
  inUse: string
  onUse: (path: string) => void
  onOpen: (repoId: string) => void
  downloading: boolean
  activeRepo: string | null
  /** The last download's failure, while no opened model shows it. */
  error: string | null
  onDownload: (pick: ModelPick) => void
}) {
  const box = 'mx-4 mb-3 rounded-xl border border-orange-900/70 bg-orange-950/30 px-4 py-3'
  if (picking) return <div className={`${box} text-[13px] text-zinc-300`} role="status">Finding the best model for this computer…</div>
  if (!picks) return null
  const [first, ...others] = picks
  if (!first) return <div className={`${box} text-[13px] text-zinc-300`}>None of the models Redstart has been tested with runs well on this computer. A small one (4B or less) is the best place to start.</div>
  const names = new Set(first.artifact.files.map(f => (f.rfilename.split('/').pop() || '').toLowerCase()))
  const here = localFiles.find(f => !f.partial && !f.extraShard && names.has(f.name.toLowerCase()))
  const same = !!here && here.path.replace(/\\/g, '/').toLowerCase() === inUse.replace(/\\/g, '/').toLowerCase()
  const size = first.artifact.totalBytes === null ? null : first.artifact.totalBytes + (first.artifact.projector?.size ?? 0)
  return (
    <section aria-label="Recommended for this PC" className={box}>
      <div className="text-[11px] font-semibold uppercase tracking-wide text-orange-300">{first.slow ? 'Runs on this PC, slowly' : 'Recommended for this PC'}</div>
      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-[14rem] flex-1">
          <div className="text-[15px] font-semibold text-zinc-50">{first.label} <span className="ml-1 text-[12.5px] font-normal text-zinc-400">{first.artifact.quantLabel} · {fmtSize(size)}</span></div>
          <p className="mt-0.5 text-[13px] leading-snug text-zinc-300">{first.why} <span className={VERDICT[first.fit.verdict].cls}>{VERDICT[first.fit.verdict].text}.</span></p>
        </div>
        <button type="button" onClick={() => onOpen(first.repoId)} className={btnCls.subtle}>Other sizes</button>
        {same ? <span className="text-[13px] font-medium text-green-400">In use</span>
          : here ? <button type="button" onClick={() => onUse(here.path)} className={btnCls.primary}>Use this</button>
          : <button type="button" onClick={() => onDownload(first)} disabled={downloading} className={btnCls.primary}>{activeRepo === first.repoId ? 'Downloading…' : 'Download'}</button>}
      </div>
      {error && <p role="alert" className="mt-2 text-[12.5px] text-red-400">{error}</p>}
      {others.length > 0 && (
        <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-zinc-400">
          Also good here:
          {others.map(p => <button key={p.repoId} type="button" onClick={() => onOpen(p.repoId)} data-tip={p.why} className="text-orange-400 hover:text-orange-300">{p.label}</button>)}
        </p>
      )}
    </section>
  )
}

function ArtifactRow({ artifact, hardware, suggested, already, blocked, blockedTip, active, onDownload, fit, onCheckFit }: {
  artifact: ModelArtifact
  hardware: HardwareSpecs | null
  /** The size recommended for this computer. */
  suggested: boolean
  already: boolean
  blocked: boolean
  blockedTip?: string
  active: boolean
  onDownload: () => void
  fit?: FitState
  onCheckFit?: () => void
}) {
  // The sizes run from small to large, so the suggested one is often out of sight.
  const row = useRef<HTMLDivElement>(null)
  useEffect(() => { if (suggested) row.current?.scrollIntoView({ block: 'center' }) }, [suggested])
  const checked = fit?.state === 'done' ? fit.fit : null
  const total = artifact.totalBytes === null ? null : artifact.totalBytes + (artifact.projector?.size ?? 0)
  const notes = [
    artifact.shardTotal > 1 && `${artifact.shardTotal} files`,
    // A published checksum is the difference between a verified download and
    // a hopeful one, so its absence is stated rather than hidden.
    !artifact.verifiable && 'no checksum',
    artifact.projector && `+ vision ${fmtSize(artifact.projector.size)}`,
  ].filter(Boolean).join(' · ')
  return (
    <div ref={row} className={`rounded-lg px-2 py-2 ${active || suggested ? 'bg-orange-500/[0.08]' : ''}`}>
      {suggested && <div className="pb-1 text-[11.5px] font-medium text-orange-300">Best size for this PC</div>}
      <div className="flex items-center gap-2.5">
        <span className={`w-[5.5rem] shrink-0 truncate font-mono text-[13px] font-medium ${artifact.quantRecognized ? 'text-zinc-100' : 'text-zinc-400'}`}>{artifact.quantLabel}</span>
        <span className="w-16 shrink-0 text-[12.5px] text-zinc-300">{fmtSize(total)}</span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-zinc-400" data-tip={artifact.projector ? `${artifact.projector.rfilename} is downloaded with it and loaded with --mmproj` : undefined}>
          {notes}
          {!artifact.complete && <span className="text-amber-300">{notes ? ' · ' : ''}incomplete on Hugging Face</span>}
        </span>
        {onCheckFit && hardware && !checked && (
          <button type="button" onClick={onCheckFit} disabled={fit?.state === 'checking'} className={btnCls.chip}
            data-tip="Reads this size's file header from Hugging Face (a few MB) to see what runs where on this computer" data-tip-end="">
            {fit?.state === 'checking' ? 'Checking…' : 'Check fit'}
          </button>
        )}
        {already ? (
          <span className="flex shrink-0 items-center gap-1 text-[12.5px] font-medium text-green-400">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 8.5l3 3 7-7" /></svg>
            Downloaded
          </span>
        ) : active ? (
          <span className="shrink-0 text-[12.5px] text-orange-300">Downloading</span>
        ) : (
          <button type="button" onClick={onDownload} disabled={blocked} className={btnCls.chip} data-tip={blocked ? blockedTip : undefined} data-tip-end="">Download</button>
        )}
      </div>
      <MemoryBar bytes={total} hardware={hardware} fit={checked} />
      {checked && (
        <p className="mt-1 text-[11.5px] leading-snug text-zinc-400"
          data-tip={`From the file headers (${Math.round(checked.headerBytes / 1024 ** 2)} MB read), with Balanced memory saving. An estimate that errs high.`}>
          <span className={VERDICT[checked.verdict].cls}>{VERDICT[checked.verdict].text}</span>
          {fitLine(checked) && <> · {fitLine(checked)}</>}
        </p>
      )}
      {fit?.state === 'error' && <p className="mt-1 text-[11.5px] text-red-400">{fit.error}</p>}
    </div>
  )
}

// What Redstart can tell before a download: whether the bundled llama.cpp
// runs this architecture (model-compat.mjs, from the Hub's own GGUF parse),
// whether a recommended publisher made it, and what Hugging Face's security
// scan says. Warnings, not verdicts: an "unknown" is shown as such.
function ModelChecks({ detail }: { detail: ModelDetail }) {
  const compat = detail.compat
  const scan = detail.scan
  const notes: { tone: 'ok' | 'warn' | 'bad'; text: string }[] = []

  if (compat && !compat.usable) notes.push({ tone: 'bad', text: compat.message ?? 'Not a model you can chat with on its own.' })
  else if (compat?.support === 'unsupported') notes.push({ tone: 'warn', text: compat.message ?? 'The llama.cpp bundled with Nest does not support this architecture yet.' })
  else if (compat?.message) notes.push({ tone: 'warn', text: compat.message })
  else if (compat?.support === 'supported') notes.push({ tone: 'ok', text: `Runs on this Nest: llama.cpp ${compat.tag} supports the “${compat.architecture}” architecture.` })
  else if (compat && !compat.architecture) notes.push({ tone: 'warn', text: 'Hugging Face has not read this model’s architecture, so Redstart cannot tell whether it runs here until it is loaded.' })

  if (detail.recommendedPublisher === false) {
    const age = detail.createdAt ? ageOf(detail.createdAt) : null
    notes.push({
      tone: 'warn',
      text: `Not from a recommended publisher. Anyone can upload to Hugging Face: check who made it first. `
        + `${detail.downloads.toLocaleString()} downloads${age ? `, first published ${age}` : ''}.`,
    })
  }

  if (scan === null) notes.push({ tone: 'warn', text: 'Hugging Face’s security scan could not be checked.' })
  else if (scan) {
    if (scan.flagged.length) notes.push({ tone: 'bad', text: `Hugging Face’s security scan flagged ${scan.flagged.length === 1 ? 'a file' : `${scan.flagged.length} files`} in this repository. Flagged files cannot be downloaded.` })
    else if (scan.unattributed) notes.push({ tone: 'warn', text: 'Hugging Face’s security scan reported an issue in this repository without naming the file. Be careful with it.' })
    else if (!scan.done) notes.push({ tone: 'warn', text: 'Hugging Face is still scanning this repository for security issues.' })
    else notes.push({ tone: 'ok', text: 'Hugging Face’s security scan found no issues.' })
  }

  if (!notes.length) return null
  const cls = { ok: 'text-emerald-300', warn: 'bg-amber-950/50 text-amber-200', bad: 'bg-red-950/60 text-red-200' }
  return (
    <ul className="mt-2.5 space-y-1.5 text-[12.5px]">
      {notes.map(n => (
        <li key={n.text} className={`rounded-lg ${n.tone === 'ok' ? 'px-0.5' : 'px-3 py-2'} ${cls[n.tone]}`}>{n.tone === 'ok' ? '✓ ' : ''}{n.text}</li>
      ))}
    </ul>
  )
}

function ageOf(iso: string): string | null {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  const days = Math.floor((Date.now() - t) / 86_400_000)
  if (days < 1) return 'today'
  if (days < 60) return `${days} day${days === 1 ? '' : 's'} ago`
  const months = Math.floor(days / 30)
  if (months < 24) return `${months} months ago`
  return `${Math.floor(months / 12)} years ago`
}
