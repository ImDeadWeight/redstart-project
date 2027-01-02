import { useEffect, useRef, useState } from 'react'
import { api, getAPI } from '../api/redstart'
import { applySetup, takeSetup } from '../autoSetup'
import type { HardwareSpecs, LlamaConfig, SetupSuggestion } from '../types'

// Hardware scan, llama-server binary resolution/override, and model picking.
//
// applyBinaryPath / applyModelPath are the onPick callbacks for
// FolderPicker.tsx — the picking itself (native dialog or the
// remote browser) lives in the component now, not here. This hook only
// applies whatever path comes back.
export function useHardwareAndBinary(
  setConfig: React.Dispatch<React.SetStateAction<LlamaConfig>>,
) {
  const [hardware, setHardware] = useState<HardwareSpecs | null>(null)
  const [binaryPath, setBinaryPath] = useState<string | null>(null)
  // What Nest worked out for the model last chosen here; null while it is working it out.
  const [setup, setSetup] = useState<{ modelPath: string; suggestion: SetupSuggestion | null } | null>(null)
  const asked = useRef(0)

  useEffect(() => {
    getAPI()?.settings.getResolvedBinary().then(setBinaryPath)
  }, [])

  async function scanHardware() {
    const specs = await api().hardware.scan()
    setHardware(specs)
    setConfig(prev => ({
      ...prev,
      // Physical cores, or the performance cores on Apple Silicon: the
      // daemon's rule (inferenceThreads in ipc/profiles.mjs).
      threads: specs.cpu.recommendedThreads,
      // gpuLayers left unset — llama-server's own --fit picks the real value
      // live against actual free VRAM and the model's tensor sizes, which a
      // flat guess here can't match.
      gpuLayers: undefined,
    }))
  }

  // Read the hardware without touching the config, for screens that only show
  // it (the Hugging Face browsers' memory bars). scanHardware() also resets
  // threads and GPU layers, which would mark the profile as changed.
  async function ensureHardware() {
    if (hardware) return
    try { setHardware(await api().hardware.scan()) } catch { /* the bars just stay hidden */ }
  }

  async function applyBinaryPath(p: string) {
    await api().settings.setBinaryPath(p)
    setBinaryPath(p)
  }

  async function clearBinaryOverride() {
    await api().settings.setBinaryPath(null)
    const resolved = await api().settings.getResolvedBinary()
    setBinaryPath(resolved)
  }

  // Choosing a model also sets its context and threads for this computer, where
  // nobody set them (autoSetup.ts). Start waits for it: about a second.
  async function applyModelPath(p: string, { inProfile, kvCache }: { inProfile: boolean; kvCache?: string }) {
    const turn = ++asked.current
    setConfig(prev => ({ ...prev, modelPath: p }))
    setSetup({ modelPath: p, suggestion: null })
    void ensureHardware()
    const s = await api().llama.suggestSetup({ modelPath: p, kvCache })
      .catch((): SetupSuggestion => ({ ok: false, reason: 'unknown' }))
    if (turn !== asked.current) return
    setSetup({ modelPath: p, suggestion: s })
    // Another profile may have been loaded meanwhile: its model is not this one.
    if (s.ok) setConfig(prev => prev.modelPath === p ? applySetup(prev, s, inProfile) : prev)
  }

  function takeSuggestedSetup() {
    const s = setup?.suggestion
    if (s?.ok) setConfig(prev => prev.modelPath === setup?.modelPath ? takeSetup(prev, s) : prev)
  }

  return { hardware, binaryPath, scanHardware, ensureHardware, applyBinaryPath, clearBinaryOverride, applyModelPath, setup, settingUp: !!setup && !setup.suggestion, takeSuggestedSetup }
}
