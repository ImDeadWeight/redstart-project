// =============================================================================
// Model — which model answers, and how much it can hold in mind at once.
// =============================================================================
// Brings together what used to be split across the Models tab (hardware, the
// model list, storage, Hugging Face) and the Configuration tab (the launch
// settings). Two settings stay up front in plain words; the llama.cpp flags
// sit behind "Advanced settings", one click away.
//
// Model sizes in the list are shown as FACTS beside the machine's VRAM/RAM,
// never as a "fits / doesn't fit" verdict: a file's size does not say. The one
// verdict is FitNote's, for the chosen model at the chosen settings, and it is
// llama.cpp's own planner's; without that (or without one NVIDIA GPU) it says
// nothing.
// =============================================================================

import { useEffect, useState } from 'react'
import type { LlamaConfig, LocalModelFile } from '../types'
import type { useHardwareAndBinary } from '../hooks/useHardwareAndBinary'
import type { ModelCatalogHook } from '../hooks/useModelCatalog'
import { Card, Modal, PageHeader, SectionTitle, btnCls, inputCls } from '../components/ui'
import { FolderPicker } from '../components/FolderPicker'
import { FitNote } from '../components/FitNote'
import { setupLine } from '../autoSetup'
import { ModelPickList } from '../components/ModelPickList'
import { VisionControl } from '../components/VisionControl'
import { HuggingFaceBrowser } from './HuggingFaceBrowser'
import { HardwareFacts } from '../components/HubBrowser'

const gb = (n: number | null | undefined) => typeof n === 'number' ? `${(n / 1024 ** 3).toFixed(1)} GB` : '—'
const samePath = (a: string, b: string) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
const baseName = (p: string) => p.split(/[\\/]/).pop() || p

const CONTEXT_PRESETS: { value: number; label: string }[] = [
  { value: 4096, label: 'Very short (4K tokens)' },
  { value: 8192, label: 'Short (8K tokens)' },
  { value: 16384, label: 'Standard (16K tokens)' },
  { value: 32768, label: 'Long (32K tokens)' },
  { value: 65536, label: 'Very long (64K tokens)' },
  { value: 131072, label: 'Longest (128K tokens)' },
]

// Ratios are for the whole cache (K and V) against full precision, with the
// bundled llama.cpp; a TurboQuant+ binary chosen in System saves a little more
// (kv-cache.mjs maps each preset to the types the binary accepts).
const KV_HELP: Record<NonNullable<LlamaConfig['kvCache']>, string> = {
  off: 'Full-precision cache. Uses the most GPU memory, so it holds the least conversation.',
  conservative: 'Holds about twice as much conversation, nearly identical to full precision.',
  balanced: 'Holds about twice as much conversation, nearly identical to full precision. With the bundled llama.cpp it is the same as Light; a TurboQuant+ binary saves more.',
  aggressive: 'Holds about 3.5 times more. Check the answers on your model.',
}

function Field({ label, children, hint, className = '' }: { label: string; children: React.ReactNode; hint?: string; className?: string }) {
  return (
    <label className={`flex flex-col gap-1.5 text-[13px] text-zinc-400 ${className}`}>
      {label}
      {children}
      {hint && <span className="text-zinc-500">{hint}</span>}
    </label>
  )
}

export function ModelSection({
  config, setConfig, inProfile, networkMode, hw, catalog, isRunning,
  generatedCommand, onGenerateCommand,
}: {
  config: LlamaConfig
  setConfig: React.Dispatch<React.SetStateAction<LlamaConfig>>
  /** A saved profile is in use, so nothing in it is changed without asking. */
  inProfile: boolean
  networkMode: boolean
  hw: ReturnType<typeof useHardwareAndBinary>
  catalog: ModelCatalogHook
  isRunning: boolean
  generatedCommand: string
  onGenerateCommand: () => void
}) {
  const { hardware, scanHardware, ensureHardware, applyModelPath, setup, takeSuggestedSetup } = hw
  const choose = (p: string) => void applyModelPath(p, { inProfile, kvCache: config.kvCache })
  const { modelsDir, localFiles, disk, changeFolder, deleteLocal, progress, refreshLocal } = catalog
  const [hfOpen, setHfOpen] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<LocalModelFile | null>(null)

  // Local disk only: a readdir and a statfs. Hugging Face is not contacted
  // until someone presses Connect inside the popup.
  const { openTab } = catalog
  useEffect(() => { openTab() }, [openTab])

  const modelPath = config.modelPath
  const usable = localFiles.filter(f => !f.partial && !f.embedding && !f.extraShard && !f.projector && !f.mtpHead).sort((a, b) => a.name.localeCompare(b.name))
  const others = localFiles.filter(f => f.partial || f.embedding || f.extraShard || f.projector || f.mtpHead)
  const inUse = usable.find(f => modelPath && samePath(f.path, modelPath))
  const projectorFiles = localFiles.filter(f => f.projector && !f.partial).map(f => f.name)
  const set = <K extends keyof LlamaConfig>(k: K, v: LlamaConfig[K]) => setConfig(prev => ({ ...prev, [k]: v }))
  const settingUp = !!setup && setup.modelPath === modelPath && !setup.suggestion
  const setupNote = setup?.suggestion && setup.modelPath === modelPath ? setupLine(config, setup.suggestion) : null
  const ctxIsPreset = CONTEXT_PRESETS.some(p => p.value === config.ctxSize)

  const hwLine = hardware
    ? [
        hardware.gpu.unifiedMemory
          ? `${hardware.gpu.name}, up to ${(hardware.gpu.vram / 1024).toFixed(0)} GB of ${hardware.memory.total.toFixed(0)} GB unified memory`
          : hardware.gpu.name ? `${hardware.gpu.name}, ${(hardware.gpu.vram / 1024).toFixed(0)} GB` : null,
        hardware.gpu.unifiedMemory ? null : `${hardware.memory.total.toFixed(0)} GB memory`,
        disk.freeBytes !== undefined ? `${gb(disk.freeBytes)} free on the models drive` : null,
      ].filter(Boolean).join(' · ')
    : null

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Model">Which model answers, and how much it can hold in mind at once.</PageHeader>

      {/* ── In use ── */}
      <Card>
        <div className="flex flex-wrap items-center gap-4">
          <div className="min-w-[16rem] flex-1">
            <div className="mb-1 text-[13px] text-zinc-400">In use</div>
            {modelPath ? (<>
              <div className="break-all text-lg font-semibold text-zinc-50">{baseName(modelPath)}</div>
              <code className="mt-1 block break-all text-[13px] text-zinc-500">{inUse ? `${gb(inUse.size)} · in the models folder` : modelPath}</code>
            </>) : (
              <div className="text-lg font-semibold text-zinc-300">No model chosen yet</div>
            )}
          </div>
          {isRunning && modelPath && <span className="text-[13px] text-zinc-500">Changes here apply the next time the model starts.</span>}
        </div>
        {(settingUp || setupNote) && (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-zinc-300" role="status">
            <span>{settingUp ? 'Working out the best settings for this computer…' : setupNote?.text}</span>
            {setupNote?.offer && <button type="button" onClick={takeSuggestedSetup} className={btnCls.chip}>Use these</button>}
          </div>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-zinc-800 pt-4 text-[13px] text-zinc-400">
          <span>This computer: {hwLine ? <span className="text-zinc-200">{hwLine}</span> : 'not checked yet'}</span>
          <button type="button" onClick={scanHardware} className={btnCls.subtle}
            data-tip="Look for the GPU, memory and processor again">
            {hardware ? 'Check again' : 'Check hardware'}
          </button>
        </div>
      </Card>

      {/* ── Your models ── */}
      <Card>
        <SectionTitle className="mb-1">Your models</SectionTitle>
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm text-zinc-400">
          <span>Kept in</span>
          <code className="break-all text-[13px] text-zinc-300">{modelsDir || '—'}</code>
          <FolderPicker mode="directory" allowCreate title="Choose the models folder" startPath={modelsDir || undefined}
            onPick={changeFolder} className={btnCls.subtle}>Change</FolderPicker>
        </div>

        <ModelPickList label="Models in the models folder"
          empty="No models in this folder yet. Find one on Hugging Face, or use a .gguf file from somewhere else."
          rows={usable.map(f => ({
            key: f.path,
            title: f.name,
            detail: <>{gb(f.size)}<VisionControl file={f} projectorFiles={projectorFiles} progress={progress}
                isActiveRunning={isRunning && !!modelPath && samePath(f.path, modelPath)} onChanged={refreshLocal} />
              {f.archWarning && <span className="block text-amber-300">{f.archWarning}</span>}</>,
            active: !!modelPath && samePath(f.path, modelPath),
            onUse: () => choose(f.path),
            onDelete: () => setConfirmDelete(f),
          }))} />

        {others.length > 0 && (
          <details className="mt-3">
            <summary className="flex items-center gap-2 text-[13px] text-zinc-400"><span className="chev">›</span>{others.length} other file{others.length === 1 ? '' : 's'} (incomplete downloads, extra parts, vision projectors, speed-up helpers, the search model)</summary>
            <ul className="mt-2 space-y-1">
              {others.map(f => (
                <li key={f.name} className="flex items-center gap-3 text-[13px]">
                  <span className={`min-w-0 flex-1 break-all ${f.partial ? 'text-amber-300' : 'text-zinc-400'}`}>
                    {f.name}{f.partial ? ' — incomplete download' : f.embedding ? ' — used by document and tool search' : f.projector ? ' — vision projector, loaded with its model' : f.mtpHead ? ' — speed-up helper for another model, not a model on its own' : ' — part of a split model'}
                  </span>
                  <span className="text-zinc-500">{gb(f.size)}</span>
                  {f.partial && <button type="button" onClick={() => deleteLocal(f.name)} className={btnCls.subtle}>Delete</button>}
                </li>
              ))}
            </ul>
          </details>
        )}

        <div className="mt-4 flex flex-wrap gap-2 border-t border-zinc-800 pt-4">
          <button type="button" onClick={() => { setHfOpen(true); void ensureHardware() }} className={btnCls.secondary}>Find models on Hugging Face</button>
          <FolderPicker mode="file" extensions={['gguf']} extensionLabel="GGUF models" title="Choose a .gguf file"
            startPath={modelPath || (modelsDir ? `${modelsDir}${modelsDir.includes('\\') ? '\\' : '/'}` : undefined)} onPick={choose} className={btnCls.secondary}>
            Use a file from another folder…
          </FolderPicker>
        </div>
      </Card>

      {/* ── How it runs ── */}
      <Card>
        <SectionTitle className="mb-4">How it runs</SectionTitle>
        <div className="grid max-w-3xl gap-4 md:grid-cols-2">
          <Field label="Memory for each conversation" hint="Longer lets it read bigger documents and use more tools, and uses more GPU memory.">
            <select value={config.ctxSize} onChange={e => set('ctxSize', parseInt(e.target.value) || config.ctxSize)} className={inputCls.sm}>
              {!ctxIsPreset && <option value={config.ctxSize}>Custom ({config.ctxSize.toLocaleString()} tokens)</option>}
              {CONTEXT_PRESETS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
          </Field>
          <Field label="Memory saving" hint={KV_HELP[config.kvCache ?? 'off']}>
            <select value={config.kvCache ?? 'off'} onChange={e => set('kvCache', e.target.value as LlamaConfig['kvCache'])} className={inputCls.sm}>
              <option value="off">Off — best quality, uses the most memory</option>
              <option value="conservative">Light</option>
              <option value="balanced">Balanced — recommended</option>
              <option value="aggressive">Maximum</option>
            </select>
          </Field>
        </div>
        <FitNote config={config} isRunning={isRunning} onUseContext={tokens => set('ctxSize', tokens)} />
        {config.ctxSize < 8192 && (
          <p className="mt-3 rounded-lg bg-amber-950/50 px-3 py-2 text-[13px] text-amber-200">
            With less than 8K tokens, a single web page or document can fill the whole conversation. Tools work better with 16K or more.
          </p>
        )}

        <div className="mt-5 border-t border-zinc-800 pt-4">
          <button type="button" onClick={() => setAdvanced(v => !v)} aria-expanded={advanced}
            className="flex items-center gap-2 text-left text-sm font-medium text-zinc-100">
            <span className={`inline-block text-lg leading-none transition-transform ${advanced ? 'rotate-90' : ''}`}>›</span>
            Advanced settings
            <span className="font-normal text-zinc-500">— for people who know llama.cpp</span>
          </button>
          {advanced && (
            <div className="mt-4 flex flex-wrap items-start gap-x-5 gap-y-4">
              <Field label="Context size (tokens)" className="w-36">
                <input type="number" value={config.ctxSize} onChange={e => set('ctxSize', parseInt(e.target.value) || 0)} className={`${inputCls.sm} font-mono`} />
              </Field>
              <Field label="Batch size" className="w-28">
                <input type="number" value={config.batchSize} onChange={e => set('batchSize', parseInt(e.target.value) || 0)} className={`${inputCls.sm} font-mono`} />
              </Field>
              <Field label="Reply limit (tokens)" hint="Longest one reply may run. Blank is 16384; 0 is no limit." className="w-52">
                <input type="number" value={config.maxReplyTokens ?? ''} placeholder="16384"
                  onChange={e => { const v = parseInt(e.target.value); set('maxReplyTokens', isNaN(v) ? undefined : Math.max(0, v)) }}
                  className={`${inputCls.sm} font-mono`} />
              </Field>
              <Field label="Threads" className="w-24">
                <input type="number" value={config.threads} onChange={e => set('threads', parseInt(e.target.value) || 0)} className={`${inputCls.sm} font-mono`} />
              </Field>
              <Field label="GPU layers" hint="Blank lets llama-server decide." className="w-44">
                <input type="number" value={config.gpuLayers ?? ''} placeholder="Automatic"
                  onChange={e => { const v = parseInt(e.target.value); set('gpuLayers', isNaN(v) || v < 0 ? undefined : v) }}
                  className={`${inputCls.sm} font-mono`} />
              </Field>
              <Field label="Experts on the CPU (N-CPU-MoE)" hint="MoE models only. Blank is automatic." className="w-60">
                <input type="number" value={config.nCpuMoe ?? ''} placeholder="Automatic"
                  onChange={e => { const v = parseInt(e.target.value); set('nCpuMoe', isNaN(v) || v < 0 ? undefined : v) }}
                  className={`${inputCls.sm} font-mono`} />
              </Field>
              <Field label="Process priority" className="w-36">
                <select value={config.priority ?? 'normal'} onChange={e => set('priority', e.target.value === 'high' ? 'high' : undefined)} className={inputCls.sm}>
                  <option value="normal">Normal</option>
                  <option value="high">High</option>
                </select>
              </Field>
              <Field label="Port" hint="The next two are used internally." className="w-56">
                <input type="number" value={config.port} onChange={e => set('port', parseInt(e.target.value) || 0)} className={`${inputCls.sm} font-mono`} />
              </Field>
              <Field label="Host" hint={networkMode ? 'Set by "Everyone on my network".' : undefined} className="w-56">
                <input type="text" value={networkMode ? '0.0.0.0' : config.host} readOnly={networkMode}
                  onChange={e => set('host', e.target.value)} className={`${inputCls.sm} font-mono read-only:opacity-60`} />
              </Field>
              <label className="flex items-center gap-2.5 self-center pt-5 text-sm text-zinc-200">
                <input type="checkbox" checked={!!config.noMmap} onChange={e => set('noMmap', e.target.checked)} className="h-4 w-4" />
                Disable memory-mapping
              </label>
              <label className="flex items-center gap-2.5 self-center pt-5 text-sm text-zinc-200"
                title="Adds the flags that measured faster for the way this model fits your GPU and RAM. Anything you set here yourself wins.">
                <input type="checkbox" checked={config.tuning !== false} onChange={e => set('tuning', e.target.checked ? undefined : false)} className="h-4 w-4" />
                Tune speed for this model
              </label>
              <div className="w-full max-w-2xl">
                <Field label="Extra llama-server flags" hint="Put quotes around a path with spaces.">
                  <input type="text" value={config.additionalArgs ?? ''} placeholder="e.g. --flash-attn on"
                    onChange={e => set('additionalArgs', e.target.value)} className={`${inputCls.sm} font-mono`} />
                </Field>
              </div>
              <div className="w-full">
                <div className="mb-1.5 flex items-center justify-between gap-3">
                  <span className="text-[13px] text-zinc-400">The command Nest will run</span>
                  <button type="button" onClick={onGenerateCommand} className={btnCls.chip}>{generatedCommand ? 'Refresh' : 'Show'}</button>
                </div>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs text-zinc-300">
                  {generatedCommand || 'Press Show to see the launch command for these settings.'}
                </pre>
              </div>
            </div>
          )}
        </div>
      </Card>

      <Modal open={hfOpen} title="Find models on Hugging Face" onClose={() => setHfOpen(false)} size="full" flush
        subtitle={<HardwareFacts hardware={hardware} diskFreeBytes={disk.freeBytes} />}>
        <HuggingFaceBrowser catalog={catalog} hardware={hardware} onDone={() => setHfOpen(false)}
          inUse={modelPath} onUse={p => { setHfOpen(false); choose(p) }} />
      </Modal>

      <Modal open={!!confirmDelete} title="Delete this model file?" onClose={() => setConfirmDelete(null)} size="sm"
        footer={<>
          <button type="button" onClick={() => setConfirmDelete(null)} className={btnCls.secondary}>Cancel</button>
          <button type="button" className={btnCls.danger}
            onClick={() => { if (confirmDelete) deleteLocal(confirmDelete.name); setConfirmDelete(null) }}>Delete</button>
        </>}>
        <p className="text-sm text-zinc-300">
          <span className="break-all font-medium text-zinc-100">{confirmDelete?.name}</span> ({gb(confirmDelete?.size)}) leaves the models folder.
          On a desktop install it goes to the Recycle Bin; on a headless install it is deleted outright.
        </p>
      </Modal>
    </div>
  )
}
