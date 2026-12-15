# Tools & Capabilities

*[← back to the README](../README.md) · [docs index](README.md)*

What the model can reach, how sources are grouped, and how it is all configured. The enforcement side of this — whitelisting, SSRF, tool bans, destructive operations — lives in [Security](security.md).

---

## Overview

Redstart Nest includes a built-in [Model Context Protocol](https://spec.modelcontextprotocol.io/) (MCP) server that gives the model access to live web content from approved sources — Wikipedia, GitHub, AP News, legal references, arXiv, PubMed, and others — plus local capabilities for file system access, read-only SQL (Postgres and SQLite), document reading and generation, sandboxed Python, image generation, search over your own files, memory, tasks, artifacts, a project notebook, git repository context, and academic literature search. Capabilities are configured per profile. Most are off by default; Artifacts, Project notebook and Launch profiles are on by default and can be switched off. A [role](security.md#roles) can then withhold any of them from an account.

Writes are per-account: each account gets its own storage inside the configured folders, and can neither see nor reach another's. Reads of shared reference material (the Shared Documents folder, repositories, databases) are shared by design. Deletion is off by default, and recoverable when enabled.

The server-side architecture — the provider model, the stdio child process, centralized MCP management — is described in [Architecture](architecture.md#the-mcp-server-is-provider-driven).

---

## Local capabilities

Fourteen local capabilities ship with the built-in MCP server. All are local I/O with no network egress except Scholar, which queries open academic indexes.

| Capability | Access | Notes |
|---|---|---|
| **Postgres** | Read-only SQL | Every query runs inside `BEGIN TRANSACTION READ ONLY`, so the database itself rejects writes and DDL — not string-sniffing. Use a read-only role too. |
| **SQLite** | Read-only SQL | Same enforcement, against `.db` files in a configured folder. Verifies the SQLite file header rather than trusting the extension. |
| **Git** | Read-only | `git_status`, `git_log`, `git_diff` over local repositories in a configured folder. |
| **Documents** | Read + create | The file tools' reading half, in each account's own folder. `read_file` reads any text file (notes, data, code, config) and extracts `.pdf`/`.docx`/`.xlsx` on-device; a bare name means this chat's attachment first. `list_files` lists one folder at a time, this chat's files first and the user's projects last. A project's shared files are reached as `project/<name>/…` (read-only for its viewers). `create_document` creates `.docx`/`.pdf`/`.md` from markdown; pipe tables render as real Word/PDF tables with repeating headers. Its filenames are derived server-side — a model-supplied path is never honored. Created files appear in chat as an authenticated download. `view_image` shows the model a PNG/JPEG/WebP/GIF from the same folder or the chat's workspace (checked by its bytes, not its name), as a link the chat UI fetches for a model that can read images; needs a vision model (see [Configuration → Vision](configuration.md#what-a-profile-is)). |
| **File System** | Write | The file tools' writing half: `write_file`, `edit_file`, `create_directory`, `search_files`, and `delete_file` (Redstart's own, off unless destructive operations are allowed). Works in each account's own Documents folder: it has no folder of its own, so attachments (`chats/<conversation>/`), created documents and run_python's output are all reachable, and it needs Documents on (reading and listing are Documents' `read_file` and `list_files`). Its tools also work in `project/<name>/` for a project's editors. Served by the official [`@modelcontextprotocol/server-filesystem`](https://github.com/modelcontextprotocol/servers) as a stdio child, using ecosystem-standard tool names that local models call far more reliably than a bespoke schema; its own read and list tools are not offered, so there is one tool per job. Every path argument is independently re-validated through Redstart's symlink-aware `resolveWithinRoot()` before reaching the child, so containment survives an upstream regression. |
| **Image generation** | Writes the workspace, pauses the chat model | `generate_image`: a picture from a text description, made on this machine's GPU with an image model you choose on Hugging Face (FLUX.1 schnell/dev, SDXL, SD 1.x: any checkpoint of a family Nest knows, with the family's shared files fetched once). The chat model pauses while the picture is made (about 20 to 60 s) and reloads by itself; chats wait for it. The picture lands in the conversation's workspace and shows in the chat. Set up on its own **Images** page (the image model and the engine), turned on for a profile in Tools like any tool; a role can withhold it. Needs Documents configured, an image model, and a one-time engine download (stable-diffusion.cpp: CUDA build about 1 GB with an NVIDIA GPU, Vulkan 30 MB otherwise). See [Image generation](security.md#image-generation). |
| **Python** | Runs code, writes the workspace | `run_python`: Python 3.14 with numpy, pandas and matplotlib, in Pyodide (WebAssembly) under Node's permission model. No network, no programs, no files outside the conversation's workspace (`Documents/user_files/<you>/chats/<conversation>/`). Charts come back as images. Needs Documents configured and a one-time ~30 MB runtime download from the Tools page. See [Running model-written code](security.md#running-model-written-code-run_python). |
| **Knowledge search** | Read-only | `search_documents`: finds the passages in a user's own files (uploads, chat attachments, conversation workspaces, created documents) that answer a question, numbered and named so the answer can cite them, with a link to each source. Hybrid ranking: word matching (BM25) always, plus the embedding model when it runs. The index lives in `<config>/document-index.sqlite` and catches up on each search; *Profile → Files → Rebuild search index* starts it over. An admin can also choose a **Shared Documents** folder (the Knowledge search row on the Tools page): it is searched read-only, as far as a role's folder grants allow, and its passages are cited as "Shared:". |
| **Memory** | Per-account, three kinds | `memory_save` / `memory_search` / `memory_forget`. A memory is a **fact** about the user, **guidance** on how they want the assistant to work (followed, with its reason; only the user or the automatic review can create one, never `memory_save`), or **state**, where a piece of work stands (dated). A block of them rides along with every request, by kind, picked by the chat's first message so it stays the same for the whole chat (about 300 tokens, more on a large context); a later message that matches memories the block left out gets up to three of them added as a note; the rest are searchable. Automatic memory suggests what to keep once a chat goes quiet, each suggestion quoting the user's own words, and **Tidy up** suggests merging memories that repeat or forgetting stale ones (never adding any). Every save shows in the chat with Undo, and Settings → Memory lists, edits and deletes them. See [Memory](security.md#memory). |
| **Tasks** | Read + write, asks first | `assignment_list` / `assignment_create` / `assignment_update`: the tasks people give each other (My tasks, a project's tasks), called assignments in code so the model never meets "task" as a tool name. One `assignment_create` call adds up to 20, so the action items from a meeting's notes are one approval. People and groups are named as the user says them ("sam", "Intake", "me"), and a project chat's tasks go in its project. Every call runs as the person in the chat, under the same rules as the chat app; both writes ask first, and every change is marked in the task's history as made through the assistant. Catalog-only by default. People's tasks work without it; this only lets the assistant reach them. |
| **Launch profiles** | Saves one new profile, asks every time | `propose_launch_profile`: the assistant saves a new launch profile for a chat model in the models folder. It says which model, what for (`chat`, `agent`, `long_documents`), roughly how much context and the memory saving; Nest computes the context that fits from llama.cpp's own memory plan for the file (`llama-fit-params`, `daemon/fit-probe.mjs`; the GGUF header when the planner cannot run) and the machine's total GPU memory and RAM (`daemon/fit-calc.mjs`), counting a paired vision projector, the threads from the CPU, and the rest, with `additionalArgs` always empty and GPU layers left to llama-server. Administrators only (with sign-in off, anyone), every save approved on its own card showing the computed profile, never an overwrite, a delete or a launch. On by default; catalog-only by default (`search_tools`). |
| **Artifacts** | Read + write, revisioned | `artifact_create` / `artifact_list` / `artifact_read` / `artifact_write` / `artifact_edit` / `artifact_rename`, plus `artifact_check` where the client can render a page: web pages, interactive prototypes, document mockups and SVGs that open beside the chat. Every change is kept as a revision that can be restored, and people with edit access can also change the code themselves in the viewer's code editor. Artifacts are shared like projects; only people share or delete them, never the assistant. They are served by view token from a listener of their own (port 19085), so an artifact's scripts run on a separate origin from the chat and cannot read its login, and they cannot load anything from outside. On by default. |
| **Project notebook** | Read + write, revisioned | `notebook_read` / `notebook_write` / `notebook_edit`: pages of notes the assistant keeps for a project (a decision log, a status page, a glossary), as Markdown files in the project's folder. Every change is kept and can be undone, and the pages are treated as notes, never as instructions. Needs Documents configured. On by default. |
| **Scholar** | Read-only, outbound | OpenAlex, arXiv and PubMed search; open-access PDFs save into Documents. Optional venue whitelist. The one capability that makes outbound requests. |

The upstream filesystem server ships no delete tool, so `delete_file` is Redstart-owned and is the system's only **destructive-class** tool — off by default, refused at both `tools/list` and `tools/call`. See [Destructive operations](security.md#destructive-operations).

Three more tools come with the server rather than a capability card. **`redstart_info`** answers questions about Redstart itself (connecting devices, HTTPS, models and hardware, profiles, troubleshooting) from the pages in `redstart-nest/product-docs/` and `docs/configuration.md`, which ship with every install, plus this server's live state (`daemon/installation-state.mjs`): a short summary in every result (GPU, CPU and RAM, the running model), and hardware, models on disk (with the free space on the models folder's drive and whether it is an SSD), launch profiles or the network when the question's words ask for them. Profiles and the network are for administrators only, or anyone while sign-in is off. It never says a token, key, password, account, folder path, or a profile's extra arguments. It is always in the tool list, reads nothing else, and says so when the pages do not cover a question. **`use_skill`** loads a saved workflow when the model decides one fits: the prompt lists the skills an account can reach by name and one-line description, and the model reads the full instructions only when it needs them (see [Workflows and skills](security.md#workflows)). **`search_tools` / `call_tool`** reach capabilities that are catalog-only (below) without putting every schema in the prompt.

Each capability is configured once globally (a folder, or a connection string) and then enabled per profile with its card's Enable/Disable button — a capability produces tools only once both are true. An account's [role](security.md#roles) can then withhold any of them from that account specifically; a role only ever narrows what the profile has already enabled.

Files the model and users create live under the configured capability roots, one folder per account — see [Per-account file storage](security.md#per-account-file-storage).

---

## Source groups

Tools are organized into **source groups** — named collections of web sources that can be activated together. The built-in groups are:

| Group | Sources |
|---|---|
| General Knowledge | Wikipedia, AP News |
| Developer | GitHub, MDN Web Docs, Stack Overflow |
| News | AP News, BBC, Reuters |
| Legal (US) | Cornell LII, Congress.gov, Wikipedia |
| Research | arXiv, PubMed, Wikipedia |

`web_search` is available alongside `web_fetch` for sources that expose a first-party search API (Wikipedia OpenSearch, arXiv, PubMed, MDN, Stack Exchange); the query goes only to the site being searched. A general web search engine is a separate opt-in, off by default: a self-hosted SearXNG or the Brave Search API adds a `web` source to `web_search` (see [Security](security.md#the-general-web-search-engine-opt-in)).

These are proof-of-concept defaults — organizations define their own from sources they trust. Custom groups can be created in the UI and exported to other Redstart installations, and combine freely: their tool lists merge when several are active.

---

## External MCP servers

Redstart Nest can also treat an MCP endpoint on **another device** (e.g. `http://10.0.0.5:9000/mcp`) as an additional tool source — useful for a dedicated MCP appliance with different network policies, one shared tool server across several Nest installations, or a specialized set like a legal practice's document management system.

Clients fetch the full list from Redstart Nest directly, so every device on the LAN discovers built-in and external tools alike.

They are added on the launcher's **Tools → External MCP** view. An external server is a distinct trust boundary — read [External MCP servers](security.md#external-mcp-servers) before registering one.

**Editing.** An existing entry can be edited in place (name, URL, API key) rather than deleted and re-added — the Edit button reopens the same form pre-filled.

**Authentication.** Two of the three common cases are supported today:

- **No auth** — the default; most self-hosted and many public MCP servers need nothing extra. Verified against [DeepWiki's](https://mcp.deepwiki.com/mcp) public endpoint.
- **API key — only half supported.** An optional key field sends `Authorization: Bearer <key>` on the requests *Nest itself* makes to that server, which today is only the connection test. Verified against [Context7's](https://mcp.context7.com/mcp) endpoint. The key is encrypted at rest the same way as the Postgres connection string (see [Configuring](#configuring-in-redstart-nest)) and is never sent back to a client once saved — editing a server whose key you don't want to change just means leaving the field blank. **Clients connect to an external server directly** (`GET /redstart/mcp-servers` hands them its name and URL, nothing else), so they never have the key: a server that requires one passes the connection test and then refuses the chat's calls. Forwarding external servers through Nest would fix this.
- **OAuth — not supported.** A server that requires an OAuth 2.1 authorization-code flow (GitHub's official remote MCP server, for example) cannot be registered today; there is no consent flow and no token refresh. This is an open gap, not a deliberate exclusion. The shape a fix would take is the same change as above: Nest connects to the external server on each account's behalf, holds that account's tokens, and uses the official MCP SDK's `OAuthClientProvider` rather than a hand-rolled implementation. The model takes no part in OAuth either way; it only calls the tools.

The connection test accepts either transport framing an MCP server may use for a JSON-RPC response — plain JSON or an SSE-framed body (`Content-Type: text/event-stream`), which some streamable-HTTP servers send unconditionally regardless of what the client's `Accept` header offered first.

**Why no hosted "tool" MCP servers?** Third-party services that package docs or code search behind a hosted MCP endpoint were considered and passed over. They are proprietary indexes with no self-hosted option, so a "built-in" tool would phone out on every use — a different risk category from the whitelisted web sources, which are an explicit, admin-controlled exception. That conflicts with the premise this project is built on, so it stays off the table unless a local alternative appears.

---

## Plugins

Redstart Nest can also install a **third-party stdio MCP server** — an admin picks a package from the [official MCP registry](https://registry.modelcontextprotocol.io) or names one directly, and its tools appear namespaced alongside the built-ins (`<plugin-id>__<tool-name>`), governed by the same classification and policy machinery every capability above already uses.

This is a different mechanism from [External MCP servers](#external-mcp-servers) above — a plugin **runs on this machine**, spawned and supervised by Nest, where an external server runs somewhere else entirely. Read [Plugins](security.md#plugins) before installing one; it runs with the same OS permissions as Nest itself.

A plugin is a separate program that talks to Nest over MCP, so Nest's AGPL-3.0 license doesn't apply to it. Plugins can use any license, including a proprietary one. See the [README's License section](../README.md#license).

**Sources.** A pinned npm package by name, a pinned pypi package (installed via [`uv`](https://docs.astral.sh/uv/)), a local folder already on the machine, or a raw command for anything else — the admin never has to hand-write JSON. Browsing the official registry pre-fills the form, including which environment variables a server needs, when that metadata is available.

**Dependency constraints.** Pinning a plugin's version doesn't pin its dependencies. Those resolve to the newest versions the package's own ranges allow, so a package that declares an open range can pull in a later major version than it was written for, then crash when the install starts it. For example, `mtg-mcp` 0.1.3 declares `mcp>=1.2.0` and breaks on `mcp` 2.x. For npm and pypi sources, the optional **Dependency constraints** field narrows those versions, one per line:

- pypi: a name and version comparisons, for example `mcp<2`. Passed to uv as a constraints file.
- npm: a name, `@`, and a range, for example `zod@^3`. Written as `overrides` in the plugin's own `package.json`.

A constraint only narrows the version of a package that's already in the tree. It never adds one. Anything beyond a name and a version is refused, including URLs, local paths, npm aliases and uv option lines, because each of those would let a constraint pull code from a source other than the registry. The plugin's card shows any constraints it was installed with.

**Two switches, not one.** A plugin obeys the exact same two-key model as every built-in capability above: **Tools → Plugins**'s `enabled` toggle is the install-level, server-wide master switch; the card under **Tools → For this profile** activates it per profile. Both must be on for its tools to reach the model. This is deliberate, not an oversight — installing a plugin and deciding whether *this profile* gets it are different acts of judgment, made at different times.

**Every discovered tool starts at the most restrictive class.** Unlike a built-in capability, whose tools were written and classified by Redstart, a plugin's tools are third-party code the admin has not read yet. So every tool a fresh install discovers starts `destructive` — refused everywhere — until the admin reviews its actual description and promotes it. A **bulk-classify** action ("Set all N to: read") makes this practical on a plugin with dozens of tools; per-tool overrides stay available for the exceptions. A plugin's card shows how many of its discovered tools are currently reaching the model versus how many are still sitting at the fail-closed default — a plugin can be installed, enabled, and "healthy" while advertising zero tools, and the card says so rather than leaving that silent.

**Credentials.** A plugin may hold an API key for a third-party service it talks to (a search or image-generation API, for instance) — encrypted at rest the same way as the Postgres connection string and External MCP's API key, never re-displayed. A plugin holding a credential is reported as network egress at `GET /egress`, in the same shape as an external MCP server.

**No sandboxing.** A plugin is a real child process on this machine with the same OS permissions Nest itself has — the trust boundary is the admin's decision to install it, not a technical containment. Install what you'd run yourself.

---

## Configuring in Redstart Nest

The launcher's **Tools** page (its **For this profile** view) lists one row per tool, with a status chip and a switch that turns it on for the profile being edited; opening a row shows its settings: **Web access** (web_fetch/web_search, with source groups, individual sources, custom sources, the approved-sources whitelist toggle, the optional general web search engine (off, a self-hosted SearXNG, or the Brave Search API, which adds a `web` source to `web_search`; see [security](security.md#the-general-web-search-engine-opt-in)), and the longest page it reads, in tokens), **Documents**, **File System**, **Python**, **Image generation**, **Knowledge search**, **Memory**, **Tasks**, **Artifacts**, **Project notebook**, **Launch profiles**, **SQLite**, **Git**, **Postgres** and **Scholar**, plus one row per installed-and-enabled [plugin](#plugins). Below them are **Keep tools out of every message** (tool retrieval: which capabilities are catalog-only) and **Blocked tools** (see [Tool bans](security.md#tool-bans)). External MCP servers have their own view, **Tools → External MCP**. Installing, uninstalling, and classifying a plugin's tools all happen on **Tools → Plugins** — see [Plugins](#plugins) above for why that split is deliberate.

Capabilities are configured with Nest's folder picker (it browses the computer Nest runs on, whichever device the launcher is open on), except Postgres, which takes a connection string — encrypted at rest via the OS secret store (DPAPI on Windows) and never re-displayed. File System has no folder to pick (it works in the Documents folder) and carries two policy toggles: **Allow writes** (on) and **Allow destructive operations** (off).

A capability's card produces tools only once it is both configured (a folder or connection string is set) and enabled for the running profile. Enabling a card without configuring it — or vice versa — is flagged inline on that card, since that combination otherwise yields no tools and no error. All settings save with the active profile.

Tool and capability configuration lives in `tools.json`; built-in sources, groups and capabilities are hardcoded and can be toggled off per profile but not deleted. See [Configuration](configuration.md) for the files and schema.

---

## Performance

Each tool call adds 2–5 seconds of latency. The model's response appears after all fetches complete. Context sizes below 8192 tokens are flagged with a warning since fetched content competes with conversation history. Redstart Nest shows a red warning below 4096 tokens where tool use is likely to break the context entirely.

Every active tool's JSON schema rides along in the prompt of every completion request, so the tool set is a per-request standing cost. The Tools UI surfaces an estimate of that cost, which is why "turn everything on" is a bad default.
