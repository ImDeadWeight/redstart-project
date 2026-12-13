# Roadmap & Known Limitations

*[← back to the README](../README.md) · [docs index](README.md)*

This is an honest work-in-progress. The project started as a personal home tool and is evolving toward a private AI solution for small organizations. The roadmap reflects that shift in priority.

---

## Known limitations

- **Updates** — Redstart Nest checks GitHub a few times a day, downloads a newer release in the background, and installs it when you next quit from the tray (or choose *Restart to update*). On Windows, installs have been updated end to end from one real release to the next with every release (Nest and Twig). On macOS, Nest and Twig have both been updated from one release to the next (2026-11-30). Installs from before the updater existed need updating by hand once. **Overview → Updates** shows where it is, turns the automatic checks off, checks on demand, and restarts into a downloaded update, from any browser signed in as an admin. **Twig updates itself the same way** (Windows and macOS) from the first Tauri release on: it downloads in the background and installs when Twig is closed, or from *Settings → Server → Updates*. Electron Twig had no updater, so that first Tauri release is installed by hand once. See [Security](security.md#known-gaps) for what an update is trusted on.
- **Signing** — the Windows installers and programs are code-signed through Azure Artifact Signing since `1.0.0-alpha.37`. SmartScreen can still warn while the publisher builds reputation. The macOS `.dmg` builds are ad-hoc signed only and not notarized, so Gatekeeper blocks their first launch until you choose *Open Anyway* in System Settings → Privacy & Security; an Apple Developer ID would resolve that.
- **macOS testing is partway** — every release carries `.dmg` files for Nest (Apple Silicon only, since the only prebuilt Metal binary is arm64) and Twig (Apple Silicon only; Intel Macs keep their last Electron build). On one Apple Silicon MacBook (2026-11-22 and 2026-11-30), Nest installs from the `.dmg`, updates, reports the hardware, runs models and makes images on Metal, and serves HTTPS, admin page included; the model checks and Hugging Face notices work there too. Twig installs from the `.dmg`, updates, finds Nest, chats and shows artifacts. `run_python` works, and the bundled llama.cpp runs with no Homebrew. A fresh install's folders land in `~/Redstart`, and other devices on the network reach Nest. Still untested: npm plugin installs in the app and *Start at login* ([Mac testing so far](../README.md#mac-testing-so-far)). Nest's firewall-rule setup is Windows-only.
- **The Windows Nest installer is much larger than it needs to be** — releases bundle llama.cpp's prebuilt CUDA 12.4 binaries, whose `ggml-cuda.dll` (~770 MB) carries kernels for every NVIDIA architecture rather than just the one in the machine. That is the price of not building CUDA in CI. Newer GPUs (RTX 50-series / Blackwell) are not targeted natively by CUDA 12.4 and are untested.
- **Twig for Android is new** — rebuilt as a Tauri app like desktop Twig (the Capacitor app is gone). It finds Nest on the phone's Wi-Fi and lands on Nest's HTTPS name, keeps the sign-in, streams, downloads to the phone's Downloads, handles the Back gesture, and updates itself (Android confirms each install). Tested on one phone, a Pixel 9 Pro Fold on Android 17; arm64 only. No local folder tools, local MCP servers or artifact popouts on Android.
- **Android sideload required** — the app is not on the Play Store. Installing it means allowing your browser or file manager to install apps, and Google Play Protect may offer to scan it first. Its own updates ask once to allow *Install unknown apps* for Twig.
- **Accounts are on by default** — Redstart Nest supports accounts with one Owner and additive roles and groups for everyone else, session tokens, and `rst_` API keys behind a global "Require login" toggle, with a login gate, an account/profile menu, and self-service key regeneration (see [Accounts & login](security.md#accounts--login)). The account/role logic has an automated HTTP-level test suite and remote-browser login has been verified. With login on (the default), every client on the LAN must authenticate. Do not expose the gateway port to the public internet.
- **Single profile active at a time** — Redstart Nest manages one running model at a time, and the active profile is global server state that applies to every account.
- **Linux is a Docker image, and new.** `deploy/docker/` builds the server as an image (cpu and cuda) with the installers' layout and the same pinned llama.cpp; releases publish it to GHCR. It has been run under WSL2 with an RTX 3060 and on a CPU-only Ubuntu Server VM (chat, tools, artifacts, HTTPS from a phone), not on a range of hosts, and it is x86-64 only. Still Windows-only: the port-80 clean-URL proxy and firewall-rule setup (on Linux the admin opens ports). Image generation on a GPU in the container is unverified (the Linux sd.cpp runtime is Vulkan-only and WSL2 has none); without Docker it needs Ubuntu 26.04+, because that runtime is built against glibc 2.43. A Linux install without Docker runs from a source checkout; the systemd unit in `deploy/` has still not been run as a service.
- **Tokens/min display: the main error is fixed, not yet confirmed in the app** — the counter in the Redstart Nest header averaged llama-server's prompt-processing speed (often thousands of tokens a second) in with its generation speed. Since 2026-12-13 it reads generation only. It is still an average of recent replies, not a live rate.
- **mDNS discovery (`redstart.local`) has been retired** — Android's resolver never answered `.local` lookups for browser navigation, so the name failed on the one platform most clients are, and mDNS is multicast, which also dies against Wi-Fi client isolation and IGMP snooping on the platforms where it did work. The direct IP (and its QR code) is the universal route, and Redstart Twig's beacon scan never depended on the name either. Anyone who wants a memorable name sets one up their own way — a hosts file, a router DNS entry, or the `sslip.io` URL the Network & access page offers.
- **Postgres sharing is all-or-nothing** — Git, SQLite and the shared reference folder can be narrowed per role to some of their folders (resource grants, see [security](security.md#resource-grants)). Postgres has one connection string and nothing to subdivide: a role can withhold it, not part of it.
- **Plugin installs need an ambient runtime on the host** — installing from npm needs Node/npm on the machine's `PATH`; installing from pypi needs [`uv`](https://docs.astral.sh/uv/). Neither ships bundled with Redstart Nest. A missing runtime is reported by name rather than a generic failure, but the admin still has to install it first. A local-path or raw-command install sidesteps this entirely — see [Plugins](capabilities.md#plugins).
- **A plugin's dependency constraints are fixed at install** — [dependency constraints](capabilities.md#plugins) are recorded with the plugin but cannot be edited afterwards, and there is no in-place reinstall or update. Changing them means uninstalling and installing again, which also discards the plugin's tool classifications.
- **No migration for pre-existing files** — when per-account storage arrived, files already sitting in a configured capability root stayed on disk but stopped being served to anyone. Making them reachable means moving them into an account's folder by hand; there is no tooling for it.
- **External MCP servers get no API key from the chat, and OAuth isn't supported** — a key saved for an external server is used only by Nest's connection test, because clients connect to the server directly and are never given the key. A server that needs one passes the test and then refuses the chat's calls. OAuth-protected servers (most hosted email, calendar and code connectors) can't be registered at all. Both need the same change: Nest connecting to external servers on each account's behalf. See [External MCP servers](capabilities.md#external-mcp-servers).
- **Some chats still run in the browser** — a plain Send runs on the server by default, so a closed tab doesn't end the reply, but a message with attachments, and edit, regenerate and branch, still run in the browser and stop when the page does.
- **Twig's local MCP servers are unmoderated** — Redstart Twig can run local stdio MCP servers from a file on the user's own machine. That is arbitrary command execution by design (the trust boundary is the local disk), and nothing on the server side governs what those servers expose. Tool bans can strip their tools by name from requests, but the server never sees them registered.
- **The chat UI is served from a built bundle** — Nest and Twig both serve `chat-ui/dist`. Editing chat-ui source without running `npm run build:chat` leaves the running app on the old bundle, and nothing warns you. For UI work, `npm --prefix chat-ui run dev` (from the repo root) is the faster loop.

[Security](security.md#known-gaps) carries the security-specific gaps, including the containment race and the DNS-resolution limit in the SSRF guard.

---

## Working now

- [x] Start/stop llama.cpp model from a GUI
- [x] LAN network mode with automatic port binding
- [x] Beacon-based zero-configuration device discovery
- [x] Android app with automatic LAN scan on launch — rebuilt on Tauri (2026-12): lands on Nest's HTTPS name, asks for Android 17's local network permission, updates itself
- [x] QR code in the Network & access page — encodes the direct-IP chat URL, so any phone camera opens the chat UI with no name resolution and no app install
- [x] Desktop client (Redstart Twig) for Windows and macOS
- [x] Shared SvelteKit chat UI across all clients
- [x] Server log displayed in Redstart Nest UI (piped mode)
- [x] OpenAI-compatible API for use with coding agents (Kilo Code, Continue, etc.)
- [x] Direct browser access to chat UI at `http://127.0.0.1:19080`
- [x] Built-in MCP server — provider-driven, in-process or supervised stdio children, whitelist enforced at the server level
- [x] Centralized MCP management — configured once in Nest, auto-discovered by every client; per-device config removed
- [x] Source groups, custom sources, and external MCP servers on other devices
- [x] Fourteen local capabilities — Postgres, SQLite, Git, Documents, File System, Python, Image generation, Knowledge search, Memory, Tasks, Artifacts, Project notebook, Launch profiles, Scholar
- [x] **Vision** — a vision model's projector (`mmproj`) is downloaded with it and loaded with `--mmproj`, so attached images, `view_image` and images in tool results reach the model
- [x] **Image generation** — `generate_image` with an image model you choose (FLUX.1, SDXL, SD 1.x families) on stable-diffusion.cpp, downloaded on first use; the chat model pauses while a picture is made and reloads by itself. Its own Images page in Nest
- [x] **HTTPS on the LAN** (opt-in) — a bundled Caddy with a real Let's Encrypt certificate, by DNS-01, for an Automatic name from Redstart's name service or your own DuckDNS/deSEC name; nothing on the internet connects in
- [x] **Chats run on the server** — a plain Send is a task in the daemon that the page follows, so a refresh or a sleeping phone doesn't end the reply
- [x] **Workflows are Agent Skills** — stored as `SKILL.md` folders, imported and exported as `.zip` or `SKILL.md`, and loaded by the model itself with `use_skill`
- [x] **Projects** — chats grouped with their own instructions, memories and files; instructions import from and export to `AGENTS.md`
- [x] **Tool catalog** — capabilities marked catalog-only stay out of the prompt and are reached through `search_tools` / `call_tool`, so a dozen capabilities don't crowd a small model's context
- [x] MCP plugin system — install a third-party stdio MCP server (npm, pypi via `uv`, local path, or a raw command) and its tools appear namespaced alongside the built-ins, under the same fail-closed classification and per-plugin write/destructive policy every capability already uses; bulk-classify and an official-registry browser make the install/review workflow practical on a plugin with dozens of tools
- [x] `web_search` over first-party APIs, plus an opt-in general engine (self-hosted SearXNG or Brave Search), off by default
- [x] Accounts with a login gate — one Owner, session tokens, `rst_` API keys; on by default, localhost bypass removed (the original Owner/Admin/User tiers became roles and groups, below)
- [x] Roles and groups (2026-11-24) — roles add up, several per account, given directly or through groups; one People & access page for users, groups, roles and every project; the old tiers migrated with everyone's access kept
- [x] Shared projects (2026-11-24) — viewers and editors (people or groups), shared memory and files, private chats, ownership hand-over, admins manage every project
- [x] Tasks (2026-11-26) — the assistant can list, add and update them (Tasks capability, asks first; 2026-11-27); comments, and a daily reminder of what is due (2026-11-27); tasks given to the assistant run as background jobs and come back to a person (2026-11-27); programs group projects on one page and give no access of their own (2026-11-27); give a task to a person or a group, in a project or none; My tasks with an open count in the sidebar; a project's tasks on its page; group tasks are claimed and handed back; history on every task; nothing lost when people, groups or projects are deleted
- [x] Per-account file storage — structurally enforced across the MCP tools, download endpoint and file explorer alike
- [x] File explorer — Profile → Files: navigate, preview, download, rename, drag-to-move, upload
- [x] Recoverable deletion — the one destructive-class tool, off by default, deletes to the recycle bin, and always prompts
- [x] Tool bans + a tested namespacing contract, enforced at both the completions proxy and the MCP server
- [x] Server-composed system prompt — capability claims substantiated, privacy claims derived from live config, admin policy above client prose
- [x] Security hardening — minimal beacon payload, SSRF guard, hop-by-hop redirect validation, shared path containment
- [x] LAN exposure as a socket boundary — network mode binds the gateway and MCP server rather than relying on firewall rules
- [x] Dark-only UI — the light and system themes are gone; see the changelog for why they were broken
- [x] **A control plane that outlives the window** — the admin listener (`:19083`) binds when the daemon starts and stays up whether or not a model is running. Closing the launcher window no longer stops anything; the tray keeps it alive and there is one deliberate **Shut down** action
- [x] **Browser-based administration** — the launcher UI is served by the control plane and reachable from another device, owner-only, over a session the chat UI cannot mint. Exposure is a bind address (default loopback), not a boolean
- [x] **Headless daemon** — `bin/nestd.mjs` boots the whole server under plain Node with no Electron, behind seams for paths and secrets; `npm run daemon` / `daemon:stop` / `daemon:status`
- [x] **Per-box setup code** — a printed-on-the-chassis recovery credential is the only door onto owner creation *and* owner reset, replacing the anonymous first-admin path that was safe only while IPC was its sole caller
- [x] **Config and user content are separate subtrees**, refused at startup if they overlap, so a config reset cannot wander into someone's documents and a backup can treat the two as different questions
- [x] **One agent loop for every host** — the browser, the benchmark and the daemon run the same core (`shared/agent-core/`), so behaviour measured on the bench is the behaviour users get
- [x] **Asking and planning** — `ask_user` (up to four questions as one card) and `update_plan` (a checklist the chat shows)
- [x] **Approvals enforced by the server** — writes and deletes wait for the user's decision on every client, with standing grants per account (never for deletion) and a decision log in the launcher's Activity page
- [x] **Background tasks** (shown as "background jobs") — `/task` or `/job` runs a request in the daemon with no browser attached; it survives a restart and waits in the chat for answers and approvals
- [x] **Memory that learns from the work** — facts, guidance and dated state; an automatic review that must quote the user and cannot be steered by a page or a file; full Undo
- [x] **Agent and memory benchmarks** — `scripts/agent-bench/` and `scripts/memory-bench/`, run against a real model, with the results recorded per model

---

## Phase 2 — Small Office Ready

Making Redstart usable in a small workplace rather than just on one person's home network.

- [x] Per-user conversation history — conversations are stored server-side in `conversations.json`, scoped to the logged-in account (or device ID when auth is off), and sync across all devices on the network; unused conversations auto-delete after 30 days
- [x] ~~mDNS discovery~~ — shipped, then retired: a convenience layer only, and Android could never resolve `.local` at all; see [Known limitations](#known-limitations)
- [x] Universal browser access — the Network & access page offers the direct IP (as a QR code) and an `sslip.io` DNS name, so every client has at least one address that works
- [x] **Folder access grants** — **shipped** as resource grants: a role narrows Git, SQLite or Shared Documents to some of their folders (and Vault, until it was retired on 2026-12-04), the system prompt says the store is shared in part, and the file explorer shows Shared Documents as far as the grants go. Postgres stays all-or-nothing. The original intent: per-account access to the shared "company" folders (Vault, Git, SQLite), so an admin can give a data analyst the databases folder without also handing over the code repositories. Personal `user_files` stay private; admins reach everything by role. Read-only by default, since two accounts writing one folder re-creates exactly what per-account storage removed. Must surface in both the file explorer and the system prompt — a granted folder the model cannot enumerate is, from the model's side, indistinguishable from one it was never given
- [ ] Guided onboarding & in-app instruction — first-run walkthrough (create the Owner account, pick a model, launch), contextual help on the tools/capabilities panels, and plain-language explanations aimed at non-technical staff in a small office
- [x] Admin interface accessible from any device on the network — **shipped.** The control plane serves the launcher UI over HTTP on `:19083`, owner-only and authenticated independently of the chat UI. Off-machine access is opt-in per bind address; see [The control plane](security.md#the-control-plane)
- [ ] Auto-restart on crash — if the model dies at 9am Monday, it recovers without manual intervention
- [~] Signed installers — **Windows shipped** (since `1.0.0-alpha.37`): the release workflow Authenticode-signs both installers and everything unsigned they ship (Azure Artifact Signing). Not yet recorded as checked on a real install: the verified publisher on the firewall UAC prompt. macOS is not signed with a Developer ID
- [~] macOS support — many non-profits and small agencies run Macs. **Built, not yet supported:** every release carries `.dmg` installers for Nest (Apple Silicon) and Twig (Apple Silicon), produced by the release workflow, and Mac testing is partway: Nest on an Apple Silicon MacBook installs, updates, runs models and images on Metal, and serves HTTPS (2026-11-30). Twig installs, updates and works on a Mac (finding Nest, chat, artifacts)

---

## Phase 3 — The Redstart Box (Office Appliance)

The long-term goal: a purpose-built machine that sits in the office and runs the model headlessly. No monitor, no babysitting — staff connect to it the way they'd connect to a printer, from any device on the network.

- [x] Headless / service mode — **shipped.** `bin/nestd.mjs` runs the daemon under plain Node with no Electron and no window. `deploy/` carries a systemd unit, the Windows SCM procedure, and a Caddyfile that terminates TLS in front of it — **none of which has been run on real hardware yet**, and they say so
- [x] Web-based admin UI — **shipped**, as the same React launcher served over the control plane rather than a second UI written twice
- [~] Linux support — a Docker image (cpu, cuda) published with each release, verified under WSL2 and on a CPU VM. Still to do: image generation on a GPU (build stable-diffusion.cpp ourselves: CUDA, plus Vulkan on an older glibc), arm64, a bring-your-own-proxy recipe (needs a way to set the admin bind address in a bridged container), and the systemd service path
- [x] Auto-start on boot — start-at-login on the desktop, and the service units in `deploy/` for a box nobody logs into
- [x] Document querying (RAG) — **shipped** as Document search (Knowledge search since 2026-12-04): hybrid word and embedding search over each account's own files with cited sources, plus an admin-chosen Shared Documents folder for policy manuals and reference material, narrowed per role
- [ ] iOS client (Redstart Twig for iPhone)
- [~] Model library management — browsing Hugging Face, downloading and switching models works in the launcher's Model page, and so from any device through the admin panel, but only for the Owner. Nothing in the chat UI lets anyone else choose a model

---

## Honest shortcoming

The reliability bar for a small business is materially higher than for a personal home project. If this is running in a social work office and the server crashes mid-day, staff need it to recover on its own — not wait for someone technical to fix it. That kind of robustness requires systems and operations experience that is currently a gap in this project. It is acknowledged here openly rather than papered over. Contributions from developers with reliability or infrastructure background are particularly welcome.
