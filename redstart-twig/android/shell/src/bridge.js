// =============================================================================
// Redstart Twig for Android: window.redstartTwigAPI
// =============================================================================
// Injected by the shell (window.rs) before the page's own scripts on every
// load. The same object desktop Twig injects (redstart-twig/desktop/shell/src/
// bridge.js), with only what a phone has. The chat-ui feature-detects each
// namespace (chat-ui/src/lib/utils/twig.ts), so an absent one is a feature
// that is off here:
//   fs, mcp      no local folder tools or local MCP servers on Android
//   window       no title bar to draw; Android owns the system bars
//   shell        window chrome only, which a phone has none of
//   artifacts    no popout windows; the in-page viewer is used, as in a browser
// `updates` is desktop's shape (Settings → Updates) over Android's own updater
// (update.rs): install hands a downloaded, verified APK to Android's
// installer, which asks the person to confirm, instead of restarting.
// `files` is Android's own: `save({ name, mime, data })` writes a download
// (data is base64) to the phone's Downloads and resolves { name } as saved.
// Android's WebView drops `<a download>` clicks, so the chat-ui's downloads
// all come here (chat-ui/src/lib/utils/save-file.ts).
// `platform` says which Twig this is, beside desktop's `shell.platform`.
//
// `network` is desktop's discovery interface plus Android 17's local network
// permission: `permission()` and `requestPermission()` resolve { state }
// ("granted", "prompt", "prompt-with-rationale", "denied"); `openSettings()`
// opens this app's page in Android Settings. Discovery rejects with an error
// starting "local-network-denied" while the permission is not granted.
//
// Every call goes through the shell's `twig` command, which answers only the
// methods on its allowlist (bridge.rs, PAGE_METHODS). A test there checks that
// every method this file calls is on it, and that it calls every one.
// =============================================================================
;(() => {
  if (window.redstartTwigAPI) return

  const internals = () => window.__TAURI_INTERNALS__
  const invoke = (cmd, args) => internals().invoke(cmd, args)
  const call = (method, params) => invoke('twig', { method, params: params ?? {} })

  // One Tauri listener per event name, fanned out to the page's subscribers
  // (desktop's bridge.js).
  const subscribers = new Map()
  function subscribe(event, fn) {
    let set = subscribers.get(event)
    if (!set) {
      set = new Set()
      subscribers.set(event, set)
      const handler = internals().transformCallback((e) => {
        for (const cb of subscribers.get(event) ?? []) {
          try { cb(e.payload) } catch (err) { console.error(err) }
        }
      })
      invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler }).catch((err) =>
        console.error(`[twig] could not listen for ${event}:`, err))
    }
    set.add(fn)
    return () => set.delete(fn)
  }

  window.redstartTwigAPI = Object.freeze({
    platform: 'android',
    files: {
      save: (file) => call('files:save', file),
    },
    network: {
      getLocalNetworkInfo: () => call('network:get-info'),
      scanForServers: (options) => call('network:scan', options),
      permission: () => call('network:permission'),
      requestPermission: () => call('network:request-permission'),
      openSettings: () => call('network:open-settings'),
    },
    // status: { supported, auto, state, version, error, checkedAt, current }
    updates: {
      status: () => call('updates:status'),
      checkNow: () => call('updates:check'),
      setAuto: (on) => call('updates:set-auto', { value: !!on }),
      install: () => call('updates:install'),
      onStatus: (cb) => subscribe('twig://update-status', cb),
    },
  })
})()
