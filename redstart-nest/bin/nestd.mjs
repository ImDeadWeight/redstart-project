#!/usr/bin/env node
'use strict'

// =============================================================================
// nestd — the Redstart Nest daemon, without Electron
// =============================================================================
// The headless entrypoint. Runs the same daemon the Electron launcher runs
// (daemon/daemon.mjs); the difference is in the four answers an
// entrypoint owes it — where state lives, how secrets are encrypted, what a
// crash does, what a deliberate shutdown does.
//
// With no window, tray, or Electron single-instance lock, the admin
// listener's port bind is the de-facto guard, and a failure to take it is
// FATAL rather than logged and survived: a daemon that came up owning
// nothing has no way to tell anyone, with no UI to notice.
//
// Usage:
//   nestd [--dir <nest directory>]
//   REDSTART_DIR=<nest directory> nestd
//
// The flag names the NEST directory, not the config directory: it needs two
// subtrees that must never collapse into one —
//
//   <nest dir>/config    Nest's own state — accounts, roles, tools, plugins,
//                        profiles, settings, logs, and the secret key.
//   <nest dir>/data      User content: the five folder-scoped capabilities.
//
// Backups want those treated differently, and the last-resort reset ("stop
// the daemon, delete accounts.json") must never be a step someone takes in a
// directory adjacent to a user's documents.
//
// EXIT CODES ARE A CONTRACT (a supervisor reads them):
//   0  a deliberate stop — admin:shutdown, SIGTERM, SIGINT. Stay down.
//   1  a crash, or a startup failure. Restart me.
// Getting these backwards makes the admin UI's "Shut down" a button that gets
// undone a second later by systemd.
// =============================================================================

// FIRST: in --shell-pipe mode stdout carries the protocol, so console output
// must be on stderr before any other module can print at load time.
import { SHELL_PIPE } from './stdout-guard.mjs'
import { initPaths, configDir } from '../daemon/platform-paths.mjs'
import { initSecrets } from '../daemon/secrets.mjs'
import { keyfileProvider } from '../daemon/secrets-keyfile.mjs'
import { startDaemon, stopDaemon, installCrashHandlers } from '../daemon/daemon.mjs'
import { logEvent } from '../daemon/logger.mjs'
import { portConflictMessage } from '../daemon/ports.mjs'
import { resolveDaemonPaths } from './nest-dir.mjs'
import { runShellMode, shellModeFailed } from './shell-mode.mjs'

// ---------------------------------------------------------------------------
// Stopping
// ---------------------------------------------------------------------------
// One path for every deliberate stop — a signal, or admin:shutdown coming
// through the daemon's own quitApp. Guarded because SIGTERM followed by an
// impatient SIGINT is ordinary, and running the teardown twice would try to
// close an already-closed logger and kill an already-dead child.
let stopping = false

function shutdown(reason) {
  if (stopping) return
  stopping = true
  try {
    logEvent('app', 'shutdown', { reason })
    stopDaemon()
  } catch (err) {
    // A teardown that throws must not become exit 1 — that would tell a
    // supervisor to restart a daemon somebody deliberately stopped.
    console.warn('Shutdown was not clean:', err.message)
  }
  process.exit(0)
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main() {
  // Before initPaths(), same as the desktop launcher: a crash during startup
  // itself has to be caught too. Headless there is no notification area, so
  // the log line IS the warning — which is also why it goes to stderr as well.
  installCrashHandlers({
    notifyCrash: (notification) => {
      console.error(`\n${notification.title}\n${notification.body}\n`)
    },
    exitCrashed: () => process.exit(1),
  })

  const daemonPaths = resolveDaemonPaths(process.argv.slice(2))
  const nestDir = daemonPaths.label
  initPaths({
    config: daemonPaths.config,
    capabilityBase: daemonPaths.capabilityBase,
    // Packaged only when a shell names the resources directory (--resources):
    // plain Node has no process.resourcesPath, so without it each consumer
    // falls through to a headless-appropriate path instead (the repo's
    // chat-ui/dist for the chat UI, <config>/bin for llama-server).
    isPackaged: daemonPaths.resources !== null,
    resources: daemonPaths.resources,
  })
  // The headless provider: a daemon-owned key file, since there is no
  // keychain on an appliance and no console to unlock one at boot.
  initSecrets(keyfileProvider(configDir()))

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => shutdown(signal))
  }

  await startDaemon({
    quitApp: () => {
      // admin:shutdown's HTTP 200 has to leave the socket before teardown
      // begins, or the caller sees a connection reset and cannot tell
      // success from crash. Electron defers with setImmediate for the same
      // reason.
      setImmediate(() => shutdown('admin'))
    },
    // See this file's header, and daemon.mjs's DEFAULT_HOST.
    adminBindFailureIsFatal: true,
    // Once, when the setup code is first minted. Headless, this output is the
    // label on the box: `docker compose logs`, `journalctl -u redstart-nest`.
    announceBootstrapToken: (token, file) => {
      console.log(`\nRedstart Nest setup code: ${token}\n` +
        'Enter it on the admin page to create the Owner account. It is shown once;\n' +
        `to read it again later: ${file}\n`)
    },
  })

  console.log(`Redstart Nest daemon running — ${nestDir}`)
}

// Under a desktop shell (Electron in T1, Tauri in T2) the daemon is driven
// over the shell pipe instead: bin/shell-mode.mjs. Same daemon, same exit-code
// contract; paths and the secrets key come from the shell.
if (SHELL_PIPE) {
  runShellMode(process.argv.slice(2)).catch(shellModeFailed)
} else main().catch((err) => {
  // Startup failed: no admin listener, no beacon, or a path/secret provider
  // that could not be initialised. Exit 1 — this is the case a supervisor
  // SHOULD retry, since a bind failure is frequently a slow-releasing socket
  // from the previous run. A fixed-port collision gets named rather than
  // passed through raw — the beacon binds first, so a second daemon fails on
  // 8765 and Node's own message never mentions Redstart at all.
  console.error(`Redstart Nest daemon failed to start: ${portConflictMessage(err) || err.message}`)
  process.exit(1)
})
