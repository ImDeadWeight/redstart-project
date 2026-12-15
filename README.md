 <p align="center">
  <img src="redstart-nest/public/redstart.svg" alt="Redstart logo" width="120" />
</p>

<p align="center">
  <a href="https://redstartdevelopment.com"><img src="https://img.shields.io/badge/Website-redstartdevelopment.com-c0392b?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Website" /></a>
  <a href="https://github.com/sponsors/ImDeadWeight"><img src="https://img.shields.io/badge/Sponsor-ImDeadWeight-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub" /></a>
  <a href="https://buymeacoffee.com/imdeadweight"><img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-imdeadweight-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a coffee" /></a>
  <a href="https://venmo.com/u/deadweight"><img src="https://img.shields.io/badge/Venmo-@deadweight-3D95CE?style=for-the-badge&logo=venmo&logoColor=white" alt="Venmo @deadweight" /></a>
</p>

# Redstart

**Local AI server infrastructure.**

Redstart is an open-source platform for building a shared, network-accessible AI environment around locally hosted models.

At its center is **Redstart Nest**, a server that manages local model inference through [llama.cpp](https://github.com/ggml-org/llama.cpp) and provides the surrounding infrastructure needed to make that inference available to applications and users across a network.

Nest manages the inference server and adds an application-facing gateway, account and access management, tool integrations, server administration and optional AI services around it. It also includes an evolving agent runtime for coordinating more complex tasks.

Applications can connect to Nest through its network interfaces, using it as a shared local AI provider without each application needing to manage its own model server.

Redstart includes its own clients and applications, but its broader purpose is to provide infrastructure that other applications and workflows can use as well.

**Documentation:** [Mission](docs/mission.md) · [Architecture](docs/architecture.md) · [Security](docs/security.md) · [Capabilities](docs/capabilities.md) · [Configuration](docs/configuration.md) · [Development](docs/development.md) · [Deployment](deploy/README.md) · [Roadmap](docs/roadmap.md)

> **Also see [Redstart Yellowscript](https://github.com/ImDeadWeight/redstart-yellowscript)**, a VS Code extension with a coding agent that runs on your own Nest instead of a cloud model. It finds Nest on your network without setup, signs in with your Redstart account, and gives the agent tools that work in your open workspace.

---

> **AI Assistance Disclosure**
>
> This project was developed using Claude Code as an AI pair programmer. I designed the product, architecture, user experience and technical direction, while using Claude to accelerate implementation, debugging and code generation. All design decisions and final technical choices were made by me.

---

## Screenshots

<p align="center">
  <img src="docs/screenshots/tour.png" width="100%" alt="A tour of Redstart, advancing every few seconds: the chat comparing three printer quotes; a donor letter drafted in a project; meeting notes turned into tasks with a memory suggestion; a project page with its tasks; My tasks; Nest pausing to make a picture, and the picture in the chat; a dashboard artifact beside the chat; Nest's Overview, Model, Hugging Face, Tools and Network pages; People & access and a custom role; and Redstart Twig working in a local folder and showing an artifact in its own window." />
</p>

**The chat** — served by Nest to any browser on your network, or through Redstart Twig. The sidebar stays pinned beside the chat (unpin it, collapse it to icons, or drag its edge to resize). When the assistant searches your documents, each claim carries a numbered source chip.

<a href="docs/screenshots/chat-conversation.png"><img src="docs/screenshots/chat-conversation.png" width="100%" alt="The chat comparing three printer leasing quotes from searched documents: a table of 36-month totals with numbered source chips after each vendor and claim, and the pinned sidebar with projects and recent conversations." /></a>

**The workspace pane** — a docked, resizable pane on the right with tabs for what goes alongside a chat: the open artifact, the sources behind a reply, the chat's files, its branches, a side chat and the project notebook. Ctrl/Cmd+\\ opens and closes it.

<a href="docs/screenshots/chat-sources.png"><img src="docs/screenshots/chat-sources.png" width="100%" alt="The Sources tab beside the chat: each reply's question, then the passages it cited, each with its number, file name, part, an excerpt, and whether it came from your files, a project or Shared Documents." /></a>

<details>
<summary><b>More of the workspace pane</b> — files, branches, side chat, searching inside chats</summary>
<br>

**Files** — everything in this chat's workspace folder, with previews of pictures and text and a download button.

<a href="docs/screenshots/chat-files.png"><img src="docs/screenshots/chat-files.png" width="100%" alt="The Files tab listing the chat's workspace folder, with a picture previewed and download buttons on each file." /></a>

**Branches** — every edit and regeneration as a tree, with the branch on screen highlighted. Click a turn on another branch to switch to it.

<a href="docs/screenshots/chat-branches.png"><img src="docs/screenshots/chat-branches.png" width="100%" alt="The Branches tab: the conversation as a tree with two forks, labelled Branch 1 of 2 and Branch 2 of 2, and the path currently showing highlighted." /></a>

**Side chat** — ask a quick question without adding it to the main conversation. It can take the end of the main chat as context, and runs on the server.

<a href="docs/screenshots/chat-side-chat.png"><img src="docs/screenshots/chat-side-chat.png" width="100%" alt="The Side chat tab: a follow-up asking whether the monthly rates are fixed for the whole term, and the assistant's answer, beside the main chat." /></a>

**Searching inside chats** — the sidebar search looks through messages as well as titles, shows the matching line, and jumps straight to it.

<a href="docs/screenshots/chat-search.png"><img src="docs/screenshots/chat-search.png" width="100%" alt="The sidebar searching for toner: three conversations, each with the matching line from a message and the word highlighted." /></a>
</details>

**Projects, tasks and memory** — paste meeting notes into a project chat and the assistant adds the action items as tasks for the right people and groups, asking first. After the chat it suggests what to remember, quoting your own words; nothing is saved until you choose Save.

<a href="docs/screenshots/chat-memory-suggest.png"><img src="docs/screenshots/chat-memory-suggest.png" width="100%" alt="In the Spring Fundraiser project, the assistant lists four tasks it added from meeting notes, each with an assignee and due date, and below it a memory suggestion that quotes the user's message, with Save and Dismiss." /></a>

<details>
<summary><b>More of projects and tasks</b> — a project page, the approval card, a project chat, My tasks</summary>
<br>

**A project** — its chats, its tasks for people and groups, and its own instructions (importable from and exportable to `AGENTS.md`).

<a href="docs/screenshots/project-page.png"><img src="docs/screenshots/project-page.png" width="100%" alt="The Spring Fundraiser project page: two chats, and nine open tasks given to people and the Intake group, with due dates and a comment count." /></a>

**Asking first** — adding tasks is a write, so the assistant waits for your decision.

<a href="docs/screenshots/chat-tasks-approval.png"><img src="docs/screenshots/chat-tasks-approval.png" width="100%" alt="An approval card asking whether to allow assignment_create, with the call's arguments shown underneath." /></a>

**Instructions at work** — a chat in the project picks up the organization's name, the event details and the goal from the project's instructions.

<a href="docs/screenshots/chat-project.png"><img src="docs/screenshots/chat-project.png" width="100%" alt="A donor letter drafted in the project: Riverside Community Pantry, 312 families served, the April 18 dinner at the Grange Hall and the $40,000 goal, all from the project instructions." /></a>

**My tasks** — everything given to you or your groups, across every project.

<a href="docs/screenshots/tasks-mine.png"><img src="docs/screenshots/tasks-mine.png" width="100%" alt="My tasks: one due this week and one with no due date, each showing its project." /></a>
</details>

**Pictures, made on your GPU** — the model can call `generate_image`. Nest pauses the chat model, starts the separate image-generation engine, and brings the chat model back when the image is ready.

<a href="docs/screenshots/chat-image.png"><img src="docs/screenshots/chat-image.png" width="100%" alt="The chat showing a picture of a robin on a mossy branch that the model just made with generate_image, with a download chip under it." /></a>

**Artifacts** — ask for a page, a prototype or a mockup and the model builds it as an artifact that opens in the workspace pane beside the chat. Every change is kept as a revision you can go back to, and it runs in a sandbox on its own address, so its scripts can't reach your login or the server.

<a href="docs/screenshots/chat-artifact.png"><img src="docs/screenshots/chat-artifact.png" width="100%" alt="The printer lease comparison the model built as an artifact, running in the Artifact tab of the workspace pane beside the chat, with its revision, viewport, source, download, share and history controls." /></a>

<details>
<summary><b>Sharing an artifact</b></summary>
<br>

<a href="docs/screenshots/artifact-share.png"><img src="docs/screenshots/artifact-share.png" width="100%" alt="An artifact on its own page with the Share dialog open: add a person or group as viewer, editor or no access, and hand it to someone else." /></a>

</details>

**Redstart Twig** — the desktop app. It finds Nest on the network and signs in with your Redstart account, and it can give the assistant one folder on your own computer to read and write in.

<a href="docs/screenshots/twig-chat.png"><img src="docs/screenshots/twig-chat.png" width="100%" alt="Twig on Windows: the assistant listed a folder, read an agenda and a spreadsheet from it with fs_read_file, and wrote three talking points from the numbers; the granted folder is shown under the composer." /></a>

<details>
<summary><b>More of Redstart Twig</b> — an artifact in its own window, Server settings</summary>
<br>

**Artifacts in their own windows**

<a href="docs/screenshots/twig-artifact-window.png"><img src="docs/screenshots/twig-artifact-window.png" width="100%" alt="The team dashboard artifact open in its own Twig window, with its revision, viewport, source, download, share and history controls." /></a>

**Server settings** — the Nest it connects to, the granted folder, and local MCP servers.

<a href="docs/screenshots/twig-settings.png"><img src="docs/screenshots/twig-settings.png" width="100%" alt="Twig's Server settings: the server address, network discovery, the granted local folder, and local MCP servers." /></a>
</details>

**Redstart Nest** — the administration interface for managing the server, model configuration, tools and network access.

<a href="docs/screenshots/nest-overview.png"><img src="docs/screenshots/nest-overview.png" width="100%" alt="Nest's Overview page: the model in use, who can connect, tools on, a setup checklist and a QR code for phones." /></a>

<details>
<summary><b>More of Redstart Nest</b> — Model, Images, Tools, Plugins, Network &amp; access, Activity, System, Terminal</summary>
<br>

**Model** — model selection, hardware information and memory settings, with llama.cpp flags under Advanced.

<a href="docs/screenshots/nest-model.png"><img src="docs/screenshots/nest-model.png" width="100%" alt="Nest's Model page." /></a>

**Finding a model** — browse supported publishers on Hugging Face and compare each size against your GPU memory and RAM. Before you download, it checks the model will run on this Nest and shows Hugging Face's security scan. Nest contacts Hugging Face only when you ask it to.

<a href="docs/screenshots/nest-hf-models.png"><img src="docs/screenshots/nest-hf-models.png" width="100%" alt="The Find models on Hugging Face browser with Qwen3.6-35B-A3B selected: a check that this Nest's llama.cpp supports it, a clean security scan, and each size drawn against the GPU and RAM." /></a>

**Images** — configure the separate image-generation model and its engine. Here Nest has paused the chat model while a picture is made.

<a href="docs/screenshots/nest-images-paused.png"><img src="docs/screenshots/nest-images-paused.png" width="100%" alt="Nest's Images page, with the header showing the chat model paused while it makes an image." /></a>

**Finding image models** — browse supported image-model families and their files.

<a href="docs/screenshots/nest-hf-images.png"><img src="docs/screenshots/nest-hf-images.png" width="100%" alt="The Find image models on Hugging Face browser, filtered to FLUX.1 schnell, with one build's files drawn against the GPU and RAM." /></a>

**Tools** — configure the capabilities available to connected applications.

<a href="docs/screenshots/nest-tools.png"><img src="docs/screenshots/nest-tools.png" width="100%" alt="Nest's Tools page." /></a>

**Adding a plugin** — browse the official MCP registry for servers that run on your Nest. Each result shows what it installs and what settings it needs before you install it.

<a href="docs/screenshots/nest-plugins.png"><img src="docs/screenshots/nest-plugins.png" width="100%" alt="The Add a plugin dialog browsing the MCP registry: a search for filesystem showing the servers that run on this Nest, and Filesystem opened on the right with its pinned npm package and the name it will be saved under." /></a>

**Network &amp; access** — manage connection settings, addresses, QR codes, HTTPS and sign-in.

<a href="docs/screenshots/nest-network.png"><img src="docs/screenshots/nest-network.png" width="100%" alt="Nest's Network & access page." /></a>

**Activity** — background jobs, and the decision log of denials and "Always allow" changes; never what anyone's chat is about.

<a href="docs/screenshots/nest-activity.png"><img src="docs/screenshots/nest-activity.png" width="100%" alt="Nest's Activity page: background jobs with their account and state, and the decision log." /></a>

**System** — profiles, the model engine, and shutting Nest down.

<a href="docs/screenshots/nest-system.png"><img src="docs/screenshots/nest-system.png" width="100%" alt="Nest's System page." /></a>

**Terminal** — live output from the underlying model server.

<a href="docs/screenshots/nest-terminal.png"><img src="docs/screenshots/nest-terminal.png" width="100%" alt="Nest's Terminal page showing llama-server output." /></a>
</details>

<details>
<summary><b>More of the chat</b> — on a phone, People &amp; access, Roles, Memory, Workflows, System prompt</summary>
<br>

**On a phone** — the same chat interface, with no app required.

<p align="center"><a href="docs/screenshots/chat-phone.png"><img src="docs/screenshots/chat-phone.png" width="390" alt="The chat on a phone-sized screen, in a project, with a memory suggestion above the composer." /></a></p>

**People &amp; access** — users, groups, roles and every project on one page. Roles add up, given directly or through a group.

<a href="docs/screenshots/chat-people.png"><img src="docs/screenshots/chat-people.png" width="100%" alt="People & access with a volunteer selected: her Volunteer role, her Intake group, and a summary of what she can do." /></a>

**Roles** — choose exactly which capabilities, shared folders and web sources a role allows.

<a href="docs/screenshots/chat-roles.png"><img src="docs/screenshots/chat-roles.png" width="100%" alt="A custom Volunteer role that allows only Document search." /></a>

**Memory** — what the assistant remembers about you: how you want it to work, facts about you, and where work stands. Edit or delete any of it.

<a href="docs/screenshots/chat-memory.png"><img src="docs/screenshots/chat-memory.png" width="100%" alt="The Memory settings page: automatic memory set to Suggest, and memories grouped as how to work, about you, and where things stand." /></a>

**Workflows** — saved instructions for recurring tasks, stored as Agent Skills, personal or shared.

<a href="docs/screenshots/chat-workflows.png"><img src="docs/screenshots/chat-workflows.png" width="100%" alt="Chat workflow management." /></a>

**System prompt** — shared organizational context, behavioral guidelines and output formatting composed by the server for connected clients.

<a href="docs/screenshots/chat-system-prompt.png"><img src="docs/screenshots/chat-system-prompt.png" width="100%" alt="Chat system prompt configuration." /></a>
</details>

<sub>All captured from this repository's own code in a real run on the tested hardware below: Qwen3.6-35B-A3B answering every chat and FLUX.1 schnell drawing. The people, the organization and its files are made up for the demo, and the network address and install path are replaced by stand-ins.</sub>

---

## What Nest does

**Redstart Nest is the server infrastructure around the model server.** It manages the underlying inference process and provides the services that make it usable by multiple people and applications: network access, accounts, tool policy, administration and discovery.

The underlying inference is performed by `llama-server`, part of llama.cpp. Nest manages that process and provides an application-facing gateway rather than implementing its own inference engine.

- **Manages the model server.** Nest handles model files, configuration, GPU settings and the llama-server lifecycle. The inference process runs on the host machine and listens on loopback.
- **Makes the service available across a network.** Nest's gateway provides the network-facing entry point. Its beacon allows compatible clients to discover the server, and a QR code opens the browser chat interface from another device.
- **Provides accounts and roles.** Login is enabled by default, roles are assigned per account, and account files are structurally isolated.
- **Applies tool policy centrally.** Capabilities and plugins are configured on the server. Per-connector credentials identify the application connecting to Nest, allowing policy to be applied by application surface.
- **Separates administration from chat.** The admin plane has its own port, authentication and lifecycle. Chat access does not grant process-control permissions.
- **Can provide HTTPS on the LAN.** Nest can use its bundled Caddy integration to serve the chat interface with a real certificate through a Redstart-managed name or a supported external domain configuration. This is optional and off by default.
- **Makes external access explicit.** Inference is local, while configured tools and integrations may contact external services. Nest provides an egress report showing what is permitted.

### Redstart Twig

Redstart Twig is the companion chat client. It discovers Nest on the local network and connects without requiring users to enter a hostname or configure an API endpoint.

Twig runs on Windows, macOS (Apple Silicon) and Android. On a phone it finds Nest on the Wi-Fi and connects over Nest's HTTPS name, with nothing to type. A phone browser pointed at Nest's built-in chat interface also works without installing anything.

Since llama-server provides an OpenAI-compatible API, other compatible applications can also connect to Nest without Redstart-specific code.

---

## What the assistant can do

The chat interface includes an agent runtime that can use configured tools, work with local data and coordinate multi-step tasks. These capabilities are implemented by Redstart and its integrations, not supplied automatically by llama.cpp.

The runtime is actively developed. Its performance and reliability vary by model, particularly with smaller local models. The benchmark results below and in the documentation are intended to make that performance measurable rather than assumed.

Most capabilities are off until an administrator enables them. Artifacts, the project notebook and (for administrators) saving launch profiles are on by default and can be switched off per profile. Roles can withhold capabilities from accounts or narrow access to shared resources.

**Work with your data** ([Capabilities](docs/capabilities.md))

- **Files and documents.** Read PDFs, Word, Excel, CSV and Markdown files; create `.docx`, `.pdf` and `.md` files that appear in the chat as downloads. Each account's files are its own.
- **Run Python.** `run_python` runs numpy, pandas and matplotlib in a WebAssembly sandbox with no network and no access outside the conversation's own folder. Charts come back as images.
- **See images.** With a supported vision model, the assistant can inspect photos and screenshots attached to a conversation and image files accessed through `view_image`.
- **Make pictures.** `generate_image` uses a separately configured image model through stable-diffusion.cpp. Nest coordinates the process transition between the chat model and image model. On a 12 GB GPU, the chat model pauses while the image is generated and resumes afterward; other chats wait rather than fail.
- **Make pages, prototypes and mockups.** The assistant builds web pages, interactive prototypes, document mockups and SVGs as artifacts that open beside the chat, then edits them in place when asked. Every revision is kept and can be restored. Artifacts are shared like projects, and only people can share or delete them, never the assistant. They run in a sandbox on their own address and can't load anything from outside. Yellowscript works on the same artifacts with the same tools.
- **Search your own files with citations.** Hybrid word and embedding search over uploads, attachments and created documents, with numbered sources linked back to each file. An administrator can add a Shared Documents folder for read-only organizational reference material.
- **Query databases and repositories, read-only.** Postgres and SQLite databases, and local Git repositories.
- **Reach the web, where allowed.** Fetch from approved sources, search the web and look up academic papers through OpenAlex, arXiv and PubMed.
- **Add more integrations.** Install third-party MCP servers as plugins. Their tools are subject to Nest's configured policies.

**Work like an agent**

- **Ask instead of guessing.** When a task depends on information only the user can provide, the assistant can ask questions through a structured clarification interface.
- **Plan longer work.** Multi-step tasks can be represented as checklists in the chat.
- **Ask before changing things.** Writes and deletes can require approval through a server-checked approval flow. Deletions go to the Recycle Bin.
- **Continue after the page closes.** Chats run on the server by default, so refreshing a page or closing a browser does not end the response. `/task` (or `/job`) can hand longer work to the server as a background job. Jobs survive a restart and wait for user input or approval.
- **Retrieve tools as needed.** Capabilities marked catalog-only can be discovered through `search_tools`, using a local embedding model to rank relevant tools. This keeps large tool catalogs from crowding a model's context.

**Remember what matters** ([Memory](docs/security.md#memory))

- **Three kinds of memory:** facts about the user, working preferences and guidance, and the current state of ongoing work.
- **Automatic suggestions with user control.** After a conversation goes quiet, the system can suggest information worth retaining. Suggestions include the source text they came from. The default mode waits for approval; automatic saving is also available with Undo.
- **Explicit memory commands.** `/remember` can save a specific item. Settings → Memory provides controls for reviewing and managing saved information.

**Organise the work**

- **Projects** group chats with their own instructions, files and memories. Project instructions can import from and export to `AGENTS.md`.
- **Workflows** are saved instructions for recurring tasks, personal or shared across an organization. They can be run with `/` and stored as Agent Skills (`SKILL.md`).
- **Slash commands** provide shortcuts for common actions, including `/new` (`/clear`), `/model`, `/mode`, `/project`, `/system`, `/compact`, `/task` (`/job`), `/remember`, `/memory`, `/retry`, `/copy`, `/rename`, `/export` and `/help`.

**Measured, not assumed.** The repository includes an agent benchmark and a memory benchmark, including tests for prompt-injection attempts. Results are recorded against specific models so changes to the runtime can be evaluated.

---

## How it works

```text
[ GPU PC ]                              [ Phone / Laptop / VS Code / Browser ]

  Redstart Nest                            Redstart Twig / compatible clients
  ├─ Gateway     :19080 (network entry)    ├─ Scans LAN on port 8765
  │   └─ Applies Redstart context/policy   ├─ Finds Nest automatically
  ├─ llama-server :19081 (localhost)       └─ Connects through Nest gateway
  ├─ MCP server   :19082
  ├─ Admin plane  :19083 (owner-only,
  │                  loopback by default)
  └─ Beacon       :8765
```

The roles of these components are distinct:

- **llama-server** performs model inference and provides the underlying inference API.
- **Nest's gateway** is the application-facing entry point. It authenticates requests, applies Redstart-specific context and tool policies, and forwards inference requests to llama-server.
- **Nest's MCP server** exposes configured tools and integrations to compatible clients.
- **The admin plane** provides server administration separately from chat access.
- **The beacon** allows compatible clients to discover Nest on the local network.

The chat UI is reachable in a browser at `http://127.0.0.1:19080`, and at the Nest machine's LAN address when network access is enabled.

**Two planes, two lifetimes.** The gateway, inference server and MCP server are tied to the model-serving lifecycle. The admin plane stays available when the model is stopped, because the interface used to control the server must be able to start it. It authenticates separately from the chat interface and listens on loopback unless deliberately exposed.

Details: [Architecture](docs/architecture.md) · [Capabilities](docs/capabilities.md) · [Security](docs/security.md)

---

## Control, not isolation

Inference is local: llama-server runs on the host machine and is bound to loopback. Conversation content is not transmitted anywhere by default.

However, local inference does not mean every operation is necessarily isolated from the internet. Nest can be configured to reach approved web domains, academic search services, external tool servers or plugins that use external credentials.

Those connections are administrator-controlled. The server's `GET /egress` endpoint reports which domains are approved, which tool servers are remote and which local stores are configured.

The honest one-line version is **local inference with administrator-controlled egress**.

Accounts are enabled by default, with no localhost exemption, and account files are structurally isolated. **Do not expose the gateway port directly to the public internet.**

See [Security → What actually leaves the machine](docs/security.md#what-actually-leaves-the-machine).

---

## Requirements

**Redstart Nest (server)**

- Windows 10/11 (the desktop app), or Linux x86-64 with Docker ([Linux (Docker)](#linux-docker)).
- A GPU with at least 6 GB VRAM. NVIDIA is recommended; llama.cpp supports CUDA and Vulkan.
- A GGUF model file.
- For image generation, a supported image model. FLUX.1 schnell Q4_K and its shared files require approximately 10 GB of storage and peak near 11 GB of VRAM while generating, with the chat model paused.

**Redstart Twig (desktop)**

- Windows 10/11.
- macOS on Apple Silicon. Tested on one MacBook; see [Mac testing so far](#mac-testing-so-far).

**Redstart Twig (Android)**

- Android 7 or later on a 64-bit ARM phone, on the same Wi-Fi network as Nest. Tested so far on one phone (Pixel 9 Pro Fold, Android 17).

---

## Installation

> **Alpha software.** Releases are published as prereleases and versioned `1.0.0-alpha.N`. Expect rough edges. Do not run this where losing data or exposing a service would matter.

### Redstart Nest

1. Download the latest `Redstart-Nest-Setup-1.0.0-alpha.N.exe` from [Releases](../../releases).
2. Run the installer. It is code-signed, but Windows SmartScreen may still warn while the publisher is new; choose *More info → Run anyway*.
3. Open Redstart Nest. The setup screen asks for this machine's setup code and the Owner credential you want to create. On the host itself, the code is filled in for you. It is also stored in `bootstrap-token.txt` in Nest's configuration folder.
4. Select a `.gguf` model file and click **Start Server**.
5. In **Network & access**, choose **Everyone on my network** to make the server reachable from other devices. Create accounts for the people who will use it. The same panel shows the addresses and QR code for connecting from a phone.

The setup code is a recovery credential intended for someone with physical access to the host. It can be used to re-key the Owner account if the password is lost, which signs out existing sessions. Protect access to the host and its configuration directory accordingly.

**Closing the window does not stop the server.** Nest continues running in the tray so the model remains available to other devices. Reopening the window reconnects to the running daemon. To stop the server, use **Shut down** in the launcher or **Quit Redstart** in the tray menu.

**Remote administration is off by default.** The Network & access page has a separate setting for exposing the admin interface. This is separate from enabling chat access because allowing people to use the model and allowing them to control the server are different decisions.

### Linux (Docker)

Nest also runs as a container image on any x86-64 Linux host with Docker: `ghcr.io/imdeadweight/redstart-nest:cuda` for an NVIDIA GPU (with the NVIDIA Container Toolkit), or `:cpu` without one.

```bash
mkdir redstart && cd redstart
curl -fLO https://raw.githubusercontent.com/ImDeadWeight/redstart-project/main/deploy/docker/compose.yml
docker compose up -d
docker compose logs nest    # shows the setup code, once
```

The admin page listens on the server itself only; reach it with `ssh -L 19083:127.0.0.1:19083 you@your-server` and open http://localhost:19083. HTTPS, ports, firewall, models you already have, backups and updates are covered in [deploy/docker/README.md](deploy/docker/README.md).

The compose files use host networking (Linux only), so Nest sees the host's real LAN address for its HTTPS name and for Twig discovery. Nest's bundled Caddy needs ports 443 and 80 free on the host.

### Redstart Twig (Windows)

1. Download the latest `Redstart-Twig-Setup-1.0.0-alpha.N.exe` from [Releases](../../releases).
2. Install and open the app. It scans the local network for Nest automatically.

Twig updates itself by downloading new releases in the background and installing them when the application closes.

### Redstart Twig (Android)

1. On the phone, download the latest `Redstart-Twig-Android-1.0.0-alpha.N-arm64.apk` from [Releases](../../releases) and open it. Android asks once to allow installing apps from your browser or file manager.
2. Google Play Protect may offer to scan the app first, since it is not from the Play Store. You can scan it or install without scanning.
3. Open Twig and allow *nearby devices* (local network access) when asked. Twig needs it to find Nest; on Android 17 nothing on the local network is reachable without it. It then finds Nest and shows the sign-in screen.

If you deny the permission, Twig explains why it needs it and offers a button to Android's settings, where it can be allowed later.

Twig for Android updates itself. It checks for new releases (Settings → Server → Updates), downloads the new APK in the background and checks its signature. **Install update** then hands it to Android, which asks you to confirm. The first time, Android asks you to allow *Install unknown apps* for Twig. Nothing installs without your confirmation.

What Android Twig does not have, compared with the desktop app: a local folder for the file tools, local MCP servers, and artifact popout windows.

If you had the old Android app (`com.redstart.app`, built with Capacitor), uninstall it; the new app replaces it under a new id.

Without installing anything, a phone browser also works: browse to Nest's address or scan the QR code in **Network & access**.

### macOS (experimental)

Releases also include `.dmg` installers for Apple Silicon. Nest and Twig have both been installed, updated and used on an Apple Silicon MacBook. Testing so far is one machine, so treat the Mac builds as early.

The applications are not notarized, so macOS may block the first launch. Additional platform-specific behavior and known testing gaps are documented in the [Mac testing notes](#mac-testing-so-far).

#### Mac testing so far

Tested by hand on an Apple Silicon MacBook (M5, macOS 26) on 2026-11-22 and 2026-11-30.

**Works on a Mac:**

- Installing Nest from the `.dmg`. macOS blocks the first launch until you choose *Open Anyway* in System Settings → Privacy & Security, as expected for an app that is not notarized.
- Updating Nest from one release to the next.
- A fresh install puts its models and tool folders in `~/Redstart`, with no Documents permission prompt.
- The app icon, on its own dark plate.
- The hardware panel: the chip, its memory as unified memory, and threads set to the performance cores.
- Choosing a model from outside the models folder, including by pasting a path to a hidden folder.
- Loading and running models on Metal, including Gemma 4 12B and Inkling 2 Mini, with the llama.cpp bundled in the `.dmg`. It needs nothing outside macOS and the app (no Homebrew).
- Model checks: speed-up helper files are listed apart from the models, a launch that would fail is refused with the reason, and a model that fails to load says why in a sentence.
- The Hugging Face panel: whether a model runs on this Nest, Hugging Face's security scan, and a notice on models from publishers that are not on the recommended list.
- Running Python in a chat (`run_python`).
- Image generation on Metal, with no Build menu (a Mac always uses Metal). The chat model pauses while a picture is made and reloads by itself afterwards.
- Reaching Nest from other devices on the network.
- HTTPS with an automatic name, including the admin page at `admin.<name>`.
- Twig: installing from the `.dmg`, updating, its window and title bar, finding Nest on the network, chat, artifact previews in its window, and the artifact code view with coloured code.

**Not yet tested on a Mac:**

- Installing an npm-based plugin. It was fixed for macOS's `/private` temp paths and passes the automated tests on a Mac.
- *Start at login*, and benchmarks.

Nest sets up firewall rules on Windows only. If the macOS firewall is turned on, macOS asks whether to allow incoming connections the first time Nest listens on the network.

---

## Using Nest as a coding agent provider

Since the underlying llama-server provides an OpenAI-compatible API, coding extensions and other compatible applications can use Nest as their model provider.

For example, with **Kilo Code**:

1. Open VS Code and navigate to Kilo Code settings.
2. Set **API Provider** to `OpenAI Compatible`.
3. Set **Base URL** to `http://127.0.0.1:19080/v1`, or use the Nest machine's LAN IP when connecting from another device.
4. Set **API Key** to the account's `rst_` API key when login is enabled.
5. Set **Model** to the name of the loaded model.

The same general approach applies to [Continue](https://continue.dev/), [Aider](https://aider.chat/) and other applications that accept a custom OpenAI-compatible endpoint.

These applications use Nest for inference access. They continue to provide their own agent runtimes, tools and workflows unless they implement a deeper Redstart integration.

---

## Tested configuration

The following hardware and models were used during development. Results vary with GPU, quantization, context size and task type. The models have not been benchmarked on macOS, Linux, AMD GPUs or Apple GPUs.

| Component | Configuration |
|---|---|
| CPU | AMD Ryzen 7 7700X |
| GPU | NVIDIA RTX 3060 12 GB |
| RAM | 32 GB DDR5 |
| OS | Windows |
| Inference engine | Upstream llama.cpp, managed by Nest |

| Model | Quantization | Measured |
|---|---|---|
| [Qwen3.6-35B-A3B](https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF) | `UD-Q3_K_XL` | 41–45 tokens/sec writing a five-page report, with llama-server's `--fit` and **Disable memory-mapping** enabled. Best early agent-benchmark result: 21/24 tasks. |
| Ornith 1.5 9B | `Q6_K` | Approximately 40 tokens/sec alone, 35–36 tokens/sec with two requests at once; up to 128k context on the 12 GB card. Runtime tuning has used this model extensively: 76–81% on the 32-task agent benchmark. |
| [Qwen3-4B-Instruct-2507](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF) | `UD-Q4_K_XL` | 58–67% on an earlier 24-task agent benchmark. |

The benchmark tasks, model-specific findings and instructions for running the tests are in [Models tested](docs/model-testing.md).

**About the 35B model:** Qwen3.6-35B-A3B is a mixture-of-experts model with approximately 3B active parameters. It can run at useful speeds on a 12 GB GPU because not all of its parameters are active for each token.

It does not fit entirely in 12 GB of VRAM. llama-server's `--fit` can place some tensors in system RAM, and the **Disable memory-mapping** setting can help when expert tensors are placed on the CPU. Performance depends on the hardware and configuration.

**About quantization:** The `UD` prefix refers to Unsloth Dynamic quantization, which applies different quantization levels to different layers rather than using one uniform bit depth.

**Finding models:** [Hugging Face](https://huggingface.co) is a common source for GGUF models. Nest's Model page can search and download from supported publishers including [Unsloth](https://huggingface.co/unsloth) and [bartowski](https://huggingface.co/bartowski).

---

## Known limitations

Redstart is still alpha software. Some important limitations are:

- **Twig for Android is new.** It has been tested on one phone (Pixel 9 Pro Fold, Android 17). It is sideloaded (not on the Play Store), 64-bit ARM only, and has no local file tools or local MCP servers.
- **Signing.** Windows installers are code-signed (Azure Artifact Signing), but SmartScreen may still warn while the publisher builds reputation. macOS builds are ad-hoc signed and not notarized.
- **Linux runs as a Docker image, and it is new.** It has been run under WSL2 with an RTX 3060 (chat, tools, artifacts, HTTPS from a phone) and on a CPU-only Ubuntu Server VM, not yet on a wide range of hosts. It is x86-64 only. Image generation on a GPU in the container is unverified: the Linux image runtime uses Vulkan, which WSL2 cannot provide. Running Nest on Linux *without* Docker works from a source checkout, but image generation there needs Ubuntu 26.04 or newer for now.
- **On a Mac, testing is not complete.** Nest installs, updates, runs models and makes images ([Mac testing so far](#mac-testing-so-far)).
- **The service artifacts are an early draft.** The systemd unit, Windows service procedure and standalone Caddy configuration in `deploy/` have been written and reviewed, but not run as services on real hardware.
- **HTTPS is optional and relatively new.** Without it, LAN traffic, including passwords, is plain HTTP. HTTPS has not yet been validated across a wide range of home networks.
- **External MCP servers requiring API keys or OAuth have limitations.** Saved API keys are currently used for Nest's connection test, and OAuth is not supported in the chat integration.
- **mDNS / `redstart.local` has been retired.** Use the IP address or QR code instead. Twig's beacon discovery does not depend on `.local` resolution.
- **Postgres access is all-or-nothing.** Unlike some other resources, a role cannot currently restrict a Postgres connection to selected folders or schemas.

The [Roadmap](docs/roadmap.md#known-limitations) contains the broader list of known limitations and planned work.

---

## Development

```bash
cd redstart-nest
npm install
npm install --prefix ../chat-ui   # the chat-ui is its own package
node ../tooling/stage-node.mjs     # the pinned Node 26 the daemon runs on
npm run dev                        # Vite + chat-ui + the Tauri shell (needs Rust)
```

To run the server without the desktop shell:

```bash
npm run daemon          # boots the daemon under plain Node
npm run daemon:status
npm run daemon:stop
```

Full setup, repository layout, test commands and installer builds: [Development](docs/development.md). Running Nest as a service: [Deployment](deploy/README.md).

---

## Alternatives worth knowing about

If your goal is simply to run a model on one PC, there are more mature options:

- **[LM Studio](https://lmstudio.ai/)** — a polished desktop application with a model browser, downloads and an OpenAI-compatible server.
- **[Jan](https://jan.ai/)** — an open-source desktop AI application with local model support.
- **[Ollama](https://ollama.com/)** — a straightforward model runner with a large ecosystem of tools and interfaces built around it.

These projects are established model-running options. Redstart is aimed at a different use case: making a locally hosted model available as a shared service for multiple users and applications.

Its focus is the infrastructure around inference: accounts, application access, server-side tool policy, network discovery, administration and controlled egress. It also includes its own clients and an evolving agent runtime.

That does not make Redstart a replacement for every feature in those projects. If single-PC model use is all you need, one of them may be the better starting point.

---

## Direction

Nest's roadmap includes work such as crash recovery, signed installers, guided onboarding, broader macOS and Linux support, and improved authentication for external tool servers. See the [Roadmap](docs/roadmap.md) for current progress and limitations.

Beyond Nest and Twig, other applications are being developed against the same server infrastructure. They live in separate repositories and are not required to use Redstart.

| App | Platform | Role | Status |
|---|---|---|---|
| **[Redstart Blueprints](https://github.com/ImDeadWeight/redstart-blueprints)** | Desktop, planned (Tauri 2 + SvelteKit, like Twig) | Project management over Nest's projects: a dashboard, project and task views and a timeline, over the projects, tasks, notebooks and files Nest already keeps. It keeps no data of its own | Being redesigned; the repo still holds the earlier Electron SQL workbench |
| **[Redstart Yellowscript](https://github.com/ImDeadWeight/redstart-yellowscript)** | VS Code extension | A coding agent that runs on your Nest instead of a cloud model: it reads, searches, edits and runs your project, with every write a reviewed, undoable diff | Alpha pre-releases (`.vsix` on GitHub Releases) |

These applications are intended to use Nest as shared infrastructure rather than each managing a separate model server.

The integration points are designed around explicit contracts. Clients authenticate with per-connector credentials that identify their application surface, and tool names are namespaced by application (`bp_*`, `ys_*`, `gh_*`). This provides a defined path for adding applications without making every client a special case inside the server.

See [Architecture](docs/architecture.md) and [Tool namespacing](docs/tool-namespacing.md).

---

## Acknowledgements

- [llama.cpp](https://github.com/ggml-org/llama.cpp) — the inference engine used by Redstart. Nest manages its `llama-server` process.
- [TurboQuant](https://github.com/TheTom/llama-cpp-turboquant) — the llama.cpp fork bundled by Nest through version `1.0.0-alpha.22`, and still supported as a custom inference binary.
- [Unsloth](https://huggingface.co/unsloth) — GGUF model conversions used during development.
- [llama.cpp web UI](https://github.com/ggml-org/llama.cpp/tree/master/tools/server) — the upstream chat UI from which Redstart's chat frontend is forked.

---

## License

Copyright (C) 2025-2026 Patrick Carswell.

Redstart is free software: you can redistribute it and/or modify it under the terms of the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). If you distribute a modified version, or let people use one over a network, you must make its complete source code available to them under the same license.

- **Apps that connect to Redstart aren't covered.** A program that works with Nest through its interfaces, such as a connector over HTTP, an MCP server, or a plugin Nest runs as a separate process, is a separate work. It can use any license you like, including a proprietary one. The AGPL applies to Redstart's own code and modified versions of it, not to software that talks to it. See the project's licensing terms for details.
- **What you make with it is yours.** Conversations, documents, code and other output produced using Redstart aren't covered by Redstart's license.
- **Earlier releases.** Releases up to and including `1.0.0-alpha.12` were published under the MIT License, and those copies remain under MIT.
- **Commercial licenses.** To use Redstart in a product without the AGPL's source-sharing terms, open an issue to ask about a commercial license.
- **Name and mascot.** "Redstart", "Redstart Nest", "Redstart Twig" and the mascot artwork are trademarks and aren't covered by the AGPL. See [TRADEMARKS.md](TRADEMARKS.md).
- **Contributing.** Contributors sign a [CLA.md](CLA.md). See [CONTRIBUTING.md](CONTRIBUTING.md).

Third-party components retain their own licenses. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

---

## Author

Redstart is an independently developed project by Patrick Carswell. It began as an effort to make locally hosted AI more practical across multiple devices and applications, and has grown into a broader platform for local AI server infrastructure.

The project is actively developed, with architecture, documentation and implementation evolving alongside it.
