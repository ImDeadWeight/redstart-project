'use strict'

// =============================================================================
// Redstart Nest — the daemon
// =============================================================================
// Everything that is Nest-the-service, extracted from index.mjs so that a
// plain-Node process can run it. The Electron launcher and bin/nestd.mjs are
// two entrypoints onto this one module; the daemon itself cannot tell them
// apart — "the Electron UI is a client of the daemon, like Twig" reaching
// the code. index.mjs's main() ran everything above the tray; that's here
// now, and everything from the tray down stayed there.
//
// WHAT IS DELIBERATELY NOT HERE:
//   - The window, the tray, the close notice, popup containment, the
//     single-instance lock: client concerns, all Electron-only.
//   - migrateUserDataFromBeaver(): one-time glue tied to Electron's app-name
//     userData scheme, not a "where does data live" question this ever asks.
//   - initPaths() and initSecrets(): the entrypoint decides where state lives
//     and how secrets are encrypted, and those two answers are exactly what
//     differ between a desktop install and an appliance. Passing them in
//     rather than deciding them here is the whole point.
//
// THE EXIT-CODE CONTRACT (a supervisor depends on it):
//   1  the daemon crashed — a supervisor should restart it
//   0  someone deliberately stopped it — a supervisor should leave it down
// These were already chosen correctly (crash-handler's app.exit(1), the
// ordinary quit path). Both entrypoints must preserve them, or the admin UI's
// "Shut down" becomes a button that gets undone a second later.
// =============================================================================

import { execFile } from 'child_process'
import { promisify } from 'util'
import * as path from 'path'
import * as fs from 'fs'
import { fileURLToPath } from 'url'
import { ensureDefaultCapabilityFolders, getCapabilities } from './tools-storage.mjs'
import { stopGateway } from './tools-gateway.mjs'
import { stopMcpServer } from './mcp-server.mjs'
import { startBeaconServer, stopBeaconServer } from './beacon.mjs'
import { startAdminListener, stopAdminListener, DEFAULT_ADMIN_BIND_HOST, bindHostRejection, effectiveAdminBindHost } from './admin-listener.mjs'
import { readTls } from './tls-settings.mjs'
import { lastKnownDiscovery } from './discovery.mjs'
import { initLan, lanOwner, stopLanNow, tlsInputsFrom, beaconInfo, lanStatus } from './lan.mjs'
import { decryptSecret, encryptSecret } from './secrets.mjs'
import { ensureBootstrapToken } from './bootstrap-token.mjs'
import { buildAdminApi } from './admin/api-table.mjs'
import { setAdminApi } from './admin/api-routes.mjs'
import { getPrimaryLanIp, startRouteProbe, stopRouteProbe } from './net-interfaces.mjs'
import { cleanupOldConversations, allConversationIds } from './conversations-storage.mjs'
import { migrateLegacyMemoryKeys, onMemoryWritten, memoriesByKey, scopeKeys } from './memory-storage.mjs'
import { resumeTasks, suspendAllTasks } from './task-runner.mjs'
import { initAssignmentAgent } from './assignment-agent.mjs'
import { sweepOrphanWorkspaces } from './conversation-workspace.mjs'
import { initLogger, closeLogger, logEvent } from './logger.mjs'
import { initProcessLog } from './process-log.mjs'
import { reapStaleProcess, deletePidFile } from './process-supervision.mjs'
import { initGpuLease, recoverGpuLease } from './gpu-lease.mjs'
import { SD_PID_FILE } from './sd-job.mjs'
import { initImageGenTool } from './image-gen-tool.mjs'
import { suspendModel, resumeModel, launchServer, getServerStatus } from './ipc/server.mjs'
import { cachedHardwareScan, lastHardwareScan } from './ipc/hardware.mjs'
import { listLocalModels } from './ipc/models.mjs'
import { initInstallationState } from './installation-state.mjs'
import { initLaunchProfileTool } from './launch-profile-tool.mjs'
import { initAutoSetup } from './auto-setup.mjs'
import { fitReaders } from './fit-probe.mjs'
import { parseEvalTokensPerSec } from './eval-speed.mjs'
import { modelsDiskInfo } from './disk-info.mjs'
import { probeServerHelp } from './server-help.mjs'
import { startEmbedServer, stopEmbedServer, embedServerStatus, embedTexts } from './embed-server.mjs'
import { configureVectorFill, scheduleFill, warmAllScopes } from './memory-vectors.mjs'
import { embedModelPath, hasEmbedModel } from './embed-model.mjs'
import { writeDaemonPid, clearDaemonPid } from './daemon-pidfile.mjs'
import { configDir, capabilityBaseDir, isPackaged, resourcesDir } from './platform-paths.mjs'
import { buildGatewayConfig, createRefreshLiveToolsConfig } from './gateway-config.mjs'
import { buildArgs } from './llama-args.mjs'
import { binaryPathRejection, serverBinaryName } from './ipc/validate.mjs'
import { setPluginCapabilityProvider } from './tools-definitions.mjs'
import { pluginCapabilities, pluginToolRetrievalMetadata } from './plugin-registry.mjs'
import { setPluginMetadataProvider } from './tool-metadata.mjs'
import { sweepPendingDeletions } from './plugin-install.mjs'
import { startArtifactSweep, stopArtifactSweep } from './artifacts-storage.mjs'
import { startContentListener, stopContentListener } from './artifact-content.mjs'
import { describeCrash } from './crash-handler.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const execFileAsync = promisify(execFile)

// ---------------------------------------------------------------------------
// What the entrypoint supplies
// ---------------------------------------------------------------------------
// Set by startDaemon(). Everything in here is something the two entrypoints
// answer differently — how to quit, how to warn a human, whether a failure to
// bind the control plane is survivable.
let host = null

const DEFAULT_HOST = {
  // The ONE deliberate-quit path admin:shutdown gets. Electron defers
  // app.quit(); nestd stops the daemon and exits 0.
  quitApp: () => {},
  // Best-effort human warning on a crash. A desktop has a notification area;
  // a headless box has the log and nothing else.
  notifyCrash: () => {},
  // How the crash path leaves. Never a plain return: the process is in a
  // suspect state by then.
  exitCrashed: () => process.exit(1),
  // Told the setup code the one time it is minted (bootstrap-token.mjs). A
  // desktop shell's launcher reads the file instead, so the default says
  // nothing; headless nestd prints it, because its log is the only label.
  announceBootstrapToken: null,
  // Whether the daemon can survive not owning the control plane. On the
  // desktop it can (the daemon still runs; only the UI cannot reach it — and
  // the single-instance lock means a second process rarely gets this far).
  // Headless it cannot: a daemon that controls nothing is worse than one
  // that failed loudly, and "make the failure legible" applies with more
  // force where there is no window to notice.
  adminBindFailureIsFatal: false,
}

// Live server process state, shared by reference between the server IPC handlers
// (ipc/server.mjs, which owns launch/stop/status) and the lifecycle +
// gateway-refresh code in this module that reads it. process: the spawned
// llama-server child; ema: smoothed tokens/sec; lastConfig: set on launch,
// cleared on stop/exit.
const serverState = { process: null, ema: 0, lastConfig: null, diagnostics: null }
let beaconServerInstance = null
// Set by stopDaemon(), cleared by startDaemon(). See stopDaemon's note on why
// a second stop has to be a no-op.
let daemonStopped = false

// Live tool-config refresh, bound to serverState. buildGatewayConfig +
// createRefreshLiveToolsConfig live in gateway-config.mjs; this module only
// owns the serverState the refresh closes over. Bound inside setupAdminApi()
// (once paths are initialised, so configDir() is safe to call).
let refreshLiveToolsConfig

// ---------------------------------------------------------------------------
// Settings helpers
// ---------------------------------------------------------------------------

function getSettingsPath() {
  return path.join(configDir(), 'settings.json')
}

function readSettings() {
  const p = getSettingsPath()
  if (!fs.existsSync(p)) return {}
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return {} }
}

function writeSettings(data) {
  fs.writeFileSync(getSettingsPath(), JSON.stringify(data, null, 2), 'utf8')
}

// ---------------------------------------------------------------------------
// Models folder
// ---------------------------------------------------------------------------
// Where the Models tab downloads GGUF files and where the "Select .gguf File"
// picker opens. Defaults to <Documents>\Redstart\Models to match the capability
// folders provisioned above, but is user-changeable because model files are
// tens of gigabytes and Documents usually lives on the system drive.
//
// Always resolves to a real path so no caller has to handle null — the picker's
// defaultPath and the downloader's containment root must never disagree about
// which folder is "the models folder".

function defaultModelsDir() {
  return path.join(capabilityBaseDir(), 'Models')
}

function resolveModelsDir() {
  const configured = readSettings().modelsDir
  return typeof configured === 'string' && configured.trim() ? configured : defaultModelsDir()
}

// Best-effort, same contract as ensureDefaultCapabilityFolders: a folder that
// cannot be created is not fatal, the tab just reports it.
function ensureModelsDir() {
  try {
    fs.mkdirSync(resolveModelsDir(), { recursive: true })
  } catch (err) {
    console.warn('Could not provision the models folder:', err.message)
  }
}


// ---------------------------------------------------------------------------
// Binary resolution
// ---------------------------------------------------------------------------

// The value this returns becomes spawn()'s first argument in ipc/server.mjs, so
// it is checked HERE as well as at the settings:set-binary-path write —
// settings.json is an ordinary file on disk, and a value written by an older
// build that predates the write-side check would otherwise be trusted forever.
// A rejected override falls through to the bundled binary rather than failing
// the launch, the same as when the path simply does not exist.
function resolveBinary() {
  const settings = readSettings()
  if (settings.serverBinPath) {
    const rejection = binaryPathRejection(settings.serverBinPath)
    if (rejection) {
      logEvent('security', 'binary_override_rejected', { reason: rejection })
    } else {
      return settings.serverBinPath
    }
  }

  const candidates = []
  const name = serverBinaryName()

  if (isPackaged()) {
    // Packaged: binary is placed at resources/bin/ by scripts/stage-shell-bundle.mjs
    candidates.push(path.join(resourcesDir(), 'bin', name))
  } else {
    // Dev: look in the project tree. llama-cpp/ is where the release workflow
    // stages upstream llama.cpp (and where a source build goes);
    // llama-cpp-turboquant/ is the folder older checkouts still have, from
    // when the bundled engine was the TurboQuant+ fork.
    const projectRoot = path.join(__dirname, '..')
    const trees = ['llama-cpp', 'llama-cpp-turboquant']
    for (const tree of trees) candidates.push(path.join(projectRoot, tree, 'build', 'bin', 'Release', name))
    candidates.push(
      path.join(projectRoot, name),
      path.join(process.cwd(), name),
    )
    if (process.platform !== 'win32') {
      // A POSIX build tree puts it here instead of under a Release/ config
      // directory, which is an MSVC convention rather than a CMake one.
      for (const tree of trees) candidates.push(path.join(projectRoot, tree, 'build', 'bin', name))
    }
  }

  // Where a package or service install puts it. Checked after the project tree
  // so a developer's own build still wins in a checkout, and deliberately NOT
  // extended to a PATH lookup: this value is the head of the escalation
  // chain (ipc/validate.mjs), and resolving it from PATH would hand that
  // decision to whatever the daemon's environment happens to say.
  //
  // The only candidate a HEADLESS install has, on every platform including
  // Windows: nestd runs under plain Node, so the packaged branch above is
  // unreachable (no resourcesPath) and the dev branch wants a build tree the
  // install does not have. The operator drops the binary beside the state
  // the daemon already owns.
  candidates.push(path.join(configDir(), 'bin', name))
  if (process.platform !== 'win32') {
    candidates.push(
      path.join('/usr/lib/redstart/bin', name),
      path.join('/usr/local/lib/redstart/bin', name),
    )
  }

  return candidates.find(p => fs.existsSync(p)) || null
}

// ---------------------------------------------------------------------------
// Profile helpers
// ---------------------------------------------------------------------------

function getProfilesPath() {
  return path.join(configDir(), 'profiles.json')
}

function readProfiles() {
  const p = getProfilesPath()
  if (!fs.existsSync(p)) return { profiles: {} }
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return { profiles: {} } }
}

function writeProfiles(data) {
  fs.writeFileSync(getProfilesPath(), JSON.stringify(data, null, 2), 'utf8')
}

// ---------------------------------------------------------------------------
// Network helpers
// ---------------------------------------------------------------------------

// Delegates to net-interfaces.mjs, which skips Hyper-V/WSL/VirtualBox/VPN
// adapters. Taking the first non-internal IPv4 (as this did) routinely handed
// back a virtual-switch address that nothing else on the LAN can reach — and
// that address is what the UI shows and what the QR code encodes.
function getLocalIp() {
  return getPrimaryLanIp()
}


// ---------------------------------------------------------------------------
// Server health poll
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Discovery beacon server
// Runs on a fixed port (8765) as long as Redstart Nest is open, regardless of
// whether a llama-server is running. Redstart Twig scans for this beacon to
// confirm it found a real Redstart Nest instance and to get the actual server URL.
// ---------------------------------------------------------------------------

async function startDiscoveryBeacon() {
  // Port and HTTPS origin come from the LAN state (lan.mjs beaconInfo):
  // behind Caddy the reachable port is 80, not the gateway's.
  const gatewayPort = () => serverState.lastConfig?.port ?? 19080
  beaconServerInstance = await startBeaconServer(
    () => !!serverState.process,
    () => beaconInfo(gatewayPort()).port,
    undefined,
    () => beaconInfo(gatewayPort()).origin,
  )
  console.log(`Redstart Nest beacon listening on port 8765`)
}

// ---------------------------------------------------------------------------
// Admin listener (the control plane)
// ---------------------------------------------------------------------------
// Started HERE, beside the beacon, and not from the llama:launch handler:
// the control plane must be up before, and independently of, the thing it
// controls. See admin-listener.mjs for what it serves.
//
// Where it binds is a persisted setting holding an ADDRESS, not a boolean,
// and it defaults to loopback — availability is always on, exposure is
// opt-in. Deliberately not `networkMode`, which is data-plane state read
// only at launch.
//
// A failure to bind is logged and swallowed rather than fatal ON THE DESKTOP
// (the daemon itself still comes up) but fatal headless
// (host.adminBindFailureIsFatal) — with no window and no tray, a daemon that
// came up owning nothing has no way to tell anyone. The LAUNCHER window
// specifically has no fallback if this fails, though: createWindow() loads
// this listener's own page, so a bind failure here means the window loads
// nothing rather than a working-but-disconnected UI — "the Electron UI is a
// client of the daemon, like Twig" leaves no privileged way for the window
// to render regardless.
async function startAdminPlane() {
  // Minted here, not on first use. A token that only appears at the moment
  // someone is locked out is a token they cannot get to — and an install that
  // predates this feature needs one waiting for it, not one generated by the
  // request that needed it. See bootstrap-token.mjs.
  ensureBootstrapToken({ onCreated: host.announceBootstrapToken })
  const settings = readSettings()
  // Checked at boot too, not only when set: settings.json is a file, and a
  // value written by hand, or before 2026-11-19 when "::" was still
  // accepted, must not put the control plane on a public address. Refused →
  // loopback (fail closed), and the log says why.
  let bindHost = settings.adminBindHost || DEFAULT_ADMIN_BIND_HOST
  // With HTTPS on, the admin panel reaches other devices only through the
  // bundled Caddy (https://<name>:8443): the listener binds loopback from the
  // very first moment, before the LAN is set up.
  bindHost = effectiveAdminBindHost(bindHost, readTls(settings).mode)
  const refusal = bindHostRejection(bindHost)
  if (refusal) {
    logEvent('security', 'admin_bind_refused', { reason: refusal })
    console.warn(`adminBindHost ${bindHost} refused (${refusal}); the admin panel stays on this machine only.`)
    bindHost = DEFAULT_ADMIN_BIND_HOST
  }
  try {
    // Absent on every install, which means no CORS headers at all. It exists
    // for a client that did not come from this origin, which is a thing only
    // a remote daemon makes possible.
    await startAdminListener({ bindHost, allowedOrigins: settings.adminAllowedOrigins })
  } catch (err) {
    console.warn('Admin listener failed to start:', err.message)
    logEvent('admin', 'listener_start_failed', { reason: err.code || 'error' })
    if (host.adminBindFailureIsFatal) throw err
  }
  // The LAN front door (lan.mjs): the network-mode owner starts from the last
  // configuration a launch actually used, so a box already in network mode
  // gets its port-80 clean URL (and, once HTTPS is configured, its Caddy)
  // back at boot, before the next launch.
  initLan({
    configDir: configDir(), packaged: isPackaged(), resourcesDir: isPackaged() ? resourcesDir() : null,
    readSettings, writeSettings, decrypt: decryptSecret, encrypt: encryptSecret,
  })
  await lanOwner().update({ ...lastKnownDiscovery(readSettings()), ...tlsInputsFrom(readSettings()) })
}


// ---------------------------------------------------------------------------
// Crash detection and warning
// ---------------------------------------------------------------------------
// describeCrash()'s own module header (crash-handler.mjs) has the full
// reasoning for warn-not-restart and for what this can and cannot catch.
// This function is only the wiring: register the two handlers, and on
// either firing, log, notify (best-effort), then exit directly.
//
// Called by the ENTRYPOINT rather than by startDaemon(): these install
// before initPaths(), so a crash during startup itself is caught too, and
// notifyCrash/exitCrashed are arguments because a headless box has no
// notification area and no app.exit().
export function installCrashHandlers({ notifyCrash, exitCrashed } = {}) {
  const notify = notifyCrash ?? DEFAULT_HOST.notifyCrash
  const exit = exitCrashed ?? DEFAULT_HOST.exitCrashed
  const onFatal = (err) => {
    const { logFields, notification } = describeCrash(err)
    // logEvent no-ops safely even if this fires before initLogger() has run
    // (a crash during path/logger init itself) — see logger.mjs.
    logEvent('app', 'crash', logFields)
    try {
      notify(notification)
    } catch (notifyErr) {
      // A crash handler must not itself throw — the notification is
      // best-effort, the log line and the exit below are not.
      console.warn('Crash notification failed:', notifyErr.message)
    }
    // Exit code 1, and NOT through the ordinary teardown: process state is
    // suspect here, so this deliberately skips stopDaemon(). Leaves a running
    // llama-server orphaned — accepted, not solved here: reapStaleProcess()
    // already runs at the next startup and exists precisely for this case.
    // The 1 is also the supervisor's signal to restart; see this module's
    // header on the exit-code contract.
    exit()
  }
  process.on('uncaughtException', onFatal)
  process.on('unhandledRejection', onFatal)
}

// ---------------------------------------------------------------------------
// The control-plane API table
// ---------------------------------------------------------------------------
// IPC is retired — this used to also register every namespace's handlers
// with ipcMain (registerIpcHandlers(), deleted along with ipc/guard.mjs).
// buildAdminApi(deps) below is the only consumer of the handler tables left,
// and it was always the real source of truth: a route table derived from
// IPC registration would be empty on a platform with no Electron, which is
// the platform HTTP-only exists for (see ipc/transport.mjs).
function setupAdminApi() {
  const userDataDir = configDir()
  refreshLiveToolsConfig = createRefreshLiveToolsConfig(serverState, userDataDir)
  // Hands tools-definitions.mjs a live read of the plugin registry. Must run
  // before any tools/list or config build, or plugin tools resolve to no
  // capability and are neither classified nor bannable.
  setPluginCapabilityProvider(pluginCapabilities)
  // And tool-metadata.mjs a read of their retrieval fields (second pass 2.1).
  setPluginMetadataProvider(pluginToolRetrievalMetadata)
  const deps = {
    execFileAsync,
    readSettings,
    writeSettings,
    resolveBinary,
    // Resolved lazily on every call — the user can repoint the models folder at
    // runtime, so a value captured here would go stale.
    resolveModelsDir,
    getModelsDir: resolveModelsDir,
    ensureModelsDir,
    readProfiles,
    writeProfiles,
    buildGatewayConfig,
    refreshLiveToolsConfig,
    serverState,
    buildArgs,
    parseEvalTokensPerSec,
    getLocalIp,
    // So the external-MCP validator knows which ports are ours and can refuse a
    // server pointed at Nest itself. Falls back to the documented default when
    // no profile has been started yet, since the ports are derived from it.
    getConfiguredPort: () => serverState.lastConfig?.port ?? 19080,
    userDataDir,
    // The ONE deliberate-quit path admin:shutdown gets. Both entrypoints
    // must let the HTTP response this call is answering leave the socket
    // before teardown begins, or the caller sees a connection reset and
    // cannot tell success from crash (see ipc/admin.mjs's shutdown()).
    // Late-bound through host so the deps table can be built before an
    // entrypoint's own quit path is reachable.
    quitApp: () => host.quitApp(),
  }

  setAdminApi(buildAdminApi(deps))

  // Image generation's hold on the GPU (gpu-lease.mjs): pause and resume the
  // chat model through the same lifecycle chain as Start and Stop.
  serverDeps = deps
  initImageGenTool({ resolveModelsDir, baseDir: userDataDir })
  // redstart_info's live half (installation-state.mjs): the same readers the
  // launcher's own pages use, read-only. listLocalModels gets no
  // ensureModelsDir, so a question never creates the models folder.
  initInstallationState({
    hardware: () => cachedHardwareScan(deps),
    models: () => listLocalModels({ resolveModelsDir }),
    // diagnostics: what this run's llama-server log said (server-diagnostics.mjs),
    // kept after an exit until the next launch.
    server: async () => ({ ...(await getServerStatus(null, deps)), config: serverState.lastConfig ?? null, diagnostics: serverState.diagnostics?.snapshot() ?? null }),
    profiles: readProfiles,
    network: () => ({ lan: lanStatus(), discovery: lastKnownDiscovery(readSettings()) }),
    modelsDir: resolveModelsDir,
    modelsDisk: () => modelsDiskInfo(resolveModelsDir(), { execFileAsync }),
  })
  // propose_launch_profile (redstart-info piece 4): reads the same, and
  // writes profiles.json through the launcher's own writer. Hardware from the
  // last scan only, so the card and the save compute from the same figures.
  const fitFrom = {
    modelsDir: resolveModelsDir,
    readProfiles,
    writeProfiles,
    lastHardware: lastHardwareScan,
    scanHardware: () => cachedHardwareScan(deps),
    // llama.cpp's own memory plan, from the planner beside the llama-server
    // this daemon runs (bundled or the admin's own build).
    ...fitReaders({ serverBin: resolveBinary, probeHelp: (bin) => probeServerHelp(bin, { execFileAsync }) }),
  }
  initLaunchProfileTool(fitFrom)
  // The launcher's set-up of a model just chosen, from the same figures.
  initAutoSetup(fitFrom)
  initGpuLease({
    suspend: (opts) => suspendModel(deps, opts),
    resume: () => resumeModel(deps),
    markerDir: userDataDir,
    currentConfig: () => serverState.lastConfig ?? null,
  })
}

// The deps table setupAdminApi() built, for startup steps that drive the
// server lifecycle themselves (recoverGpuLease's relaunch).
let serverDeps = null

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/**
 * Start everything that is Nest-the-service. The caller has already decided
 * where state lives (initPaths) and how secrets are encrypted (initSecrets);
 * this does the rest, in an order that has been load-bearing from the start.
 *
 * Throws only if the control plane fails to bind AND the entrypoint declared
 * that fatal — see DEFAULT_HOST.adminBindFailureIsFatal.
 */
export async function startDaemon(entrypoint = {}) {
  host = { ...DEFAULT_HOST, ...entrypoint }
  daemonStopped = false

  // Structured logging to <configDir>/redstart.log. First, so every startup
  // step below it is captured.
  initLogger(configDir())
  logEvent('app', 'ready', { platform: process.platform })
  // Which adapter the LAN is on, asked of the routing table (no packet is
  // sent; shared/net-interfaces.mjs). Feeds the shown address, the QR code
  // and the address published for the HTTPS name.
  startRouteProbe()
  // llama-server's own output — a separate stream from the structured event
  // log above, see process-log.mjs's header for why.
  initProcessLog(configDir())
  // Pre-provision default capability folders so Documents/SQLite/Git
  // are one-click enable out of the box. Fills only unset paths — a
  // user-chosen folder is never overridden — and leaves every capability
  // disabled.
  ensureDefaultCapabilityFolders(capabilityBaseDir())
  // Same idea for the models folder — see resolveModelsDir().
  ensureModelsDir()
  // Reaps a llama-server left running by a previous session that never got
  // to run its own exit handler (Task Manager kill, power loss). Verifies the
  // recorded pid is still that same binary before touching it — never a
  // by-name sweep. See process-supervision.mjs for why this replaced
  // killOrphanedServers().
  await reapStaleProcess(configDir())
  // And an image job (sd-cli) left running the same way, by its own pidfile:
  // it would hold the GPU the next model needs.
  await reapStaleProcess(configDir(), { name: SD_PID_FILE })
  // Owner-keyed project memories to the project's key (agent-memory plan
  // D19: once here, so reading memories never writes). Best-effort.
  try { migrateLegacyMemoryKeys() } catch (err) { console.warn('Memory key migration failed:', err.message) }
  // Memory vectors (agent-memory D17): a written scope is re-embedded shortly
  // after, while the sidecar runs; nothing waits on it.
  configureVectorFill({
    embed: () => (embedServerStatus().state === 'running' ? embedTexts : null),
    scope: memoriesByKey,
    scopes: scopeKeys,
  })
  onMemoryWritten(scheduleFill)
  const cleanedConversations = cleanupOldConversations()
  if (cleanedConversations > 0) console.log(`Cleaned ${cleanedConversations} conversations older than 30 days`)
  // Background tasks that had not ended when the daemon last stopped (agent-
  // runtime Phase 3.7). After the cleanup above, so a task whose chat is gone
  // is cancelled rather than resumed. A resumed task waits for a model like
  // any other (waiting_model): starting the daemon never starts one.
  const resumedTasks = resumeTasks()
  // Tasks on the team's list given to the assistant: hear their jobs end, and
  // settle any whose job ended while Nest was down (tasks plan Phase 4).
  initAssignmentAgent()
  if (resumedTasks > 0) console.log(`Resumed ${resumedTasks} background task${resumedTasks === 1 ? '' : 's'}`)
  // A workspace whose conversation is gone (pruned just now, or deleted while
  // its files could not be moved) is orphaned user data on a box nobody looks
  // at. Trashed, never deleted. Best-effort: it must not block startup.
  sweepOrphanWorkspaces(getCapabilities().documents?.outputDir, allConversationIds())
    .then((moved) => { if (moved.length) logEvent('workspace', 'orphans_swept', { count: moved.length }) })
    .catch((err) => console.warn('Workspace sweep failed:', err.message))
  // Retries any plugin folder an uninstall couldn't delete last session (a
  // Windows file lock, most likely) — best-effort, never blocks startup (P4-4).
  sweepPendingDeletions()
  // Artifacts (artifacts plan §7): clear what an interrupted seal left, seal
  // drafts that went idle while Nest was down, then keep sealing idle ones.
  startArtifactSweep()
  // Before the admin listener binds, not after: a control-plane request that
  // arrives before this table is assembled gets a 503 rather than the
  // method it asked for.
  setupAdminApi()
  await startDiscoveryBeacon()
  await startAdminPlane()
  // The artifact content listener (artifacts plan D9), at the data plane's
  // current bind, which the network-mode owner has just settled; it moves the
  // listener on every later change. Not fatal: Nest runs without it, and the
  // viewer says artifacts cannot be shown.
  try {
    await startContentListener({ bindHost: lanOwner().dataPlaneHost() })
  } catch (err) {
    logEvent('artifact', 'content_listener_failed', { message: err.message })
    console.warn(`Artifact content listener could not start: ${err.message}`)
  }
  // A daemon that died while an image was being generated left the GPU lease
  // marker behind and its model paused: bring that model back (plan decision
  // U-IG4). After the control plane is up, so a launch failure is visible to
  // an admin. Never throws.
  const lease = await recoverGpuLease({
    markerDir: configDir(),
    relaunch: (config) => launchServer(config, serverDeps),
  })
  if (lease.found) {
    console.log(lease.relaunched
      ? 'Reloaded the model that was paused for image generation when Nest last stopped'
      : `Cleared an image-generation GPU lease left by the last session${lease.error ? `: ${lease.error}` : ''}`)
  }
  // LAST, and only once the control plane is actually bound. A second daemon
  // started while one is already running fails at that bind; had it recorded
  // its pid on the way in, it would have overwritten the live daemon's entry
  // and then exited, leaving a file pointing at a dead process. See
  // daemon-pidfile.mjs.
  writeDaemonPid(configDir())
  // The embedding server, if its model is already on disk. Its lifetime is the
  // DAEMON's, not a chat model's, so the vector cache can warm before the first
  // completion — but nothing here downloads anything: a user who has never
  // enabled retrieval has no model, and startEmbedServer resolves to a clean
  // 'unavailable' rather than pulling 67 MB at every boot.
  if (hasEmbedModel(resolveModelsDir())) {
    await startEmbedServer({
      resolveBinary,
      configDir: configDir(),
      modelPath: embedModelPath(resolveModelsDir()),
    })
    // Memories saved while the sidecar was down get their vectors now.
    warmAllScopes().catch(() => {})
  }
}

/**
 * Stop everything startDaemon() started, in reverse order of dependency.
 *
 * This was index.mjs's `before-quit` body verbatim, moved out of the client
 * and into the daemon — with one process there was only ever one caller.
 * There are two now, and a second copy that drifts is precisely how a
 * llama-server child gets left running past quit.
 *
 * The tray is NOT torn down here — it is the client's, and the client's own
 * before-quit still owns it.
 *
 * Idempotent. The updater's install path calls this itself, so it can wait
 * for the children to exit before NSIS starts, and app.quit()'s before-quit
 * then calls it again. A second run would close an already-closed logger and
 * stop listeners that are gone.
 *
 * @returns {{ childPids: number[] }} the children this stop signalled. They
 *   may still be exiting. kill() does not wait (see waitForPidsExit).
 */
export function stopDaemon() {
  if (daemonStopped) return { childPids: [] }
  daemonStopped = true
  const childPids = []
  stopRouteProbe()
  logEvent('app', 'quit', {})
  // Background tasks stop where they are, unended, so the next start resumes
  // them (task-runner.mjs). Not awaited: stopDaemon is synchronous, and a run
  // that is mid-write finishes that write before it sees the abort.
  void suspendAllTasks()
  stopArtifactSweep()
  stopContentListener()
  stopGateway()
  stopMcpServer()
  // The port-80 proxy and Caddy, signalled now; Caddy is a child to wait for.
  const caddyPid = stopLanNow()
  if (caddyPid) childPids.push(caddyPid)
  if (serverState.process) {
    // killOrphanedServers() used to do this job as a side effect of its
    // by-name sweep — this line never actually killed the child itself, only
    // dropped the reference. Kill by pid explicitly now that the sweep is
    // gone, or Nest's own llama-server would leak past quit.
    if (serverState.process.pid) childPids.push(serverState.process.pid)
    serverState.process.kill()
    serverState.process = null
    deletePidFile(configDir())
  }
  // Alongside the gateway rather than with the chat server: it is the daemon's
  // child, and a stop that skipped it would leave an orphan whose pid file the
  // next start would have to reap.
  const embedPid = embedServerStatus().pid
  if (embedPid) childPids.push(embedPid)
  stopEmbedServer({ configDir: configDir() })
  if (beaconServerInstance) {
    stopBeaconServer(beaconServerInstance)
    beaconServerInstance = null
  }
  stopAdminListener()
  // Before the logger closes, so a failure here still gets a line.
  clearDaemonPid(configDir())
  closeLogger()
  return { childPids }
}

// ---------------------------------------------------------------------------
// Read-through for the client
// ---------------------------------------------------------------------------
// The Electron client legitimately needs a few daemon-side values in-process:
// the tray asks whether a model is running and offers to stop it, the login
// item and the close notice read and write settings.json. Exported directly
// rather than routed through the admin API because the client shares this
// process — a loopback HTTP round-trip to read a boolean out of the same heap
// would be ceremony. That shortcut is available ONLY to an in-process client
// and stops existing the moment the two are split for real; anything richer
// than this should go through the API instead of growing this list.
export { serverState, readSettings, writeSettings }
