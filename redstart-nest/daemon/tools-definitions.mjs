'use strict'

// ---------------------------------------------------------------------------
// Plugin capability injection.
//
// Installed MCP plugins are capabilities too, but they are discovered at
// runtime from plugins.json, not
// declared here. plugin-registry.mjs calls setPluginCapabilityProvider() once at
// startup to hand this module a live read of that registry.
//
// A FUNCTION, not a snapshot: installs and removals must take effect without
// restarting Nest, and several consumers of the tables below used to capture
// them at import time.
// ---------------------------------------------------------------------------

// Returns { [pluginId]: { toolNames: string[], classes: { [toolName]: string } } }
let readPluginCapabilities = () => ({})

export function setPluginCapabilityProvider(fn) {
  readPluginCapabilities = typeof fn === 'function' ? fn : () => ({})
}

// Built-in tools and groups that ship with Redstart Nest.
// These are hardcoded — users add their own via the UI on top of these.

export const BUILTIN_TOOLS = [
  {
    id: 'wikipedia',
    name: 'Wikipedia',
    baseUrl: 'https://en.wikipedia.org',
    description: 'Free encyclopedia — broad general knowledge',
  },
  {
    id: 'github',
    name: 'GitHub',
    baseUrl: 'https://github.com',
    description: 'Code repositories and README documentation',
  },
  {
    id: 'ap_news',
    name: 'AP News',
    baseUrl: 'https://apnews.com',
    description: 'Associated Press newswire — factual breaking news',
  },
  {
    id: 'bbc',
    name: 'BBC News',
    baseUrl: 'https://www.bbc.com',
    description: 'BBC international news and reporting',
  },
  {
    id: 'reuters',
    name: 'Reuters',
    baseUrl: 'https://www.reuters.com',
    description: 'Reuters international newswire',
  },
  {
    id: 'mdn',
    name: 'MDN Web Docs',
    baseUrl: 'https://developer.mozilla.org',
    description: 'Mozilla web technology reference (HTML, CSS, JS, APIs)',
  },
  {
    id: 'stackoverflow',
    name: 'Stack Overflow',
    baseUrl: 'https://stackoverflow.com',
    description: 'Programming Q&A — code solutions and explanations',
  },
  {
    id: 'cornell_law',
    name: 'Cornell LII',
    baseUrl: 'https://www.law.cornell.edu',
    description: 'Cornell Legal Information Institute — US federal law',
  },
  {
    id: 'congress',
    name: 'Congress.gov',
    baseUrl: 'https://www.congress.gov',
    description: 'US legislation, bill text, and congressional records',
  },
  {
    id: 'arxiv',
    name: 'arXiv',
    baseUrl: 'https://arxiv.org',
    description: 'Scientific preprints — physics, CS, math, biology',
  },
  {
    id: 'pubmed',
    name: 'PubMed',
    baseUrl: 'https://pubmed.ncbi.nlm.nih.gov',
    description: 'Biomedical and life science literature',
  },
]

// Built-in capability providers — unlike BUILTIN_TOOLS these have no baseUrl
// (they aren't web whitelist entries); each needs one-time global setup
// (connection string / output folder) in the Tools window before a profile
// can activate it. See tools-storage.mjs getCapabilities/setCapabilityConfig.
export const BUILTIN_CAPABILITIES = [
  {
    id: 'postgres',
    name: 'Postgres',
    kind: 'capability',
    description: 'Read-only SQL access to a configured Postgres database — query, list tables, describe columns',
  },
  {
    id: 'documents',
    name: 'Documents',
    kind: 'capability',
    description: 'Create docx/pdf/markdown documents in a configured local folder, and read/summarize documents and spreadsheets (.pdf, .docx, .txt, .md, .xlsx, .csv) stored there',
  },
  {
    id: 'sqlite',
    name: 'SQLite',
    kind: 'capability',
    description: 'Read-only SQL access to local SQLite database files in a configured folder — query, list tables, describe columns',
  },
  {
    id: 'git',
    name: 'Git',
    kind: 'capability',
    description: 'Read-only repository context (status, recent commits, uncommitted diffs) from local git repositories in a configured folder',
  },
  {
    id: 'file_system',
    name: 'File System',
    kind: 'capability',
    description: "Read, write and edit files in each account's own Documents folder, the same files the Documents tools and run_python see: configs, scripts, project files. Paths are contained to the account's folder. Needs Documents configured.",
  },
  {
    id: 'python',
    name: 'Python',
    kind: 'capability',
    description: 'Run model-written Python (numpy, pandas, matplotlib) in a sandbox with no network, against files in the conversation workspace. Needs Documents configured, and a one-time ~30 MB runtime download',
  },
  {
    id: 'image_generation',
    name: 'Image generation',
    kind: 'capability',
    description: 'Lets the assistant make pictures with an image model you choose (FLUX, SDXL, SD 1.x) on this machine\'s GPU. The chat model pauses while an image is made. Needs Documents configured, an image model, and a one-time engine download (30 MB to 1 GB)',
  },
  {
    id: 'document_search',
    name: 'Knowledge search',
    kind: 'capability',
    description: 'Lets the assistant answer questions from reference material (handbooks, policies, manuals, notes) by searching the text of each user\'s own files and the shared reference folder, and cite the passages it used. Needs Documents configured; ranks by meaning when the embedding model runs, by words otherwise',
  },
  {
    id: 'memory',
    name: 'Memory',
    kind: 'capability',
    description: 'Lets the assistant remember durable facts about each user across chats (their tools, preferences, role). Per account; every save is shown with Undo, and users can edit or delete every memory in Settings',
  },
  {
    id: 'artifacts',
    name: 'Artifacts',
    kind: 'capability',
    description: 'Lets the assistant make web pages, interactive prototypes, document mockups and SVGs that open beside the chat, keep every revision, and can be shared like a project. They run in a sandbox on their own origin and cannot load anything from outside. On by default',
  },
  {
    id: 'notebook',
    name: 'Project notebook',
    kind: 'capability',
    description: 'Lets the assistant keep pages of notes for a project (a decision log, a status page, a glossary) as Markdown files in each project folder. Every change is kept and can be undone; the pages are notes, never instructions. Needs Documents configured. On by default',
  },
  {
    id: 'assignments',
    name: 'Tasks',
    kind: 'capability',
    description: 'Lets the assistant read and change the tasks people give each other (My tasks, a project\'s tasks): list them, add them, for example the action items from a meeting\'s notes, and update them. It can do only what the person in the chat could, and asks before adding or changing anything',
  },
  {
    id: 'launch_profiles',
    name: 'Launch profiles',
    kind: 'capability',
    description: 'Lets the assistant save a new launch profile for a model on disk, with the context Nest computes will fit this machine. Administrators only, approved one save at a time; it never launches, changes or deletes a profile. On by default',
  },
  {
    id: 'scholar',
    name: 'Scholar',
    kind: 'capability',
    description: 'Search open academic literature (OpenAlex, arXiv, PubMed) — abstracts, citations, and open-access PDFs saved into the Documents folder; optional journal/category whitelist',
  },
]

// Maps a capability/tool ID to the actual MCP tool function names it exposes.
// The gateway enforces tool bans by function name (that's what the model sees),
// so an admin banning a capability ID (e.g. 'file_system') must expand to every
// function name it produces (write_file, edit_file, ...). Built-in web
// sources (web_fetch/web_search) are gated by the whitelist, not by name, so
// they're intentionally absent here.
export const BUILTIN_CAPABILITY_TOOL_NAMES = {
  postgres: ['postgres_query', 'postgres_list_tables', 'postgres_describe_table'],
  documents: ['create_document', 'read_file', 'list_files', 'view_image'],
  sqlite: ['sqlite_list_databases', 'sqlite_query', 'sqlite_list_tables', 'sqlite_describe_table'],
  git: ['git_list_repos', 'git_status', 'git_log', 'git_diff'],
  // Served by @modelcontextprotocol/server-filesystem (see
  // filesystem-mcp-provider.mjs). Keep in sync with FILESYSTEM_TOOL_NAMES there.
  file_system: [
    'write_file',
    'edit_file',
    'create_directory',
    'search_files',
    // Redstart-owned, NOT from the upstream server (which has no delete at all)
    // — served by fs-delete-tool.mjs. Listed here so an admin ban on
    // `file_system` strips it too, and so the permission gate's FS_TOOL_NAMES
    // (derived from this array) governs it.
    'delete_file',
  ],
  scholar: ['scholar_search', 'scholar_get', 'scholar_save_pdf'],
  python: ['run_python'],
  image_generation: ['generate_image'],
  memory: ['memory_save', 'memory_search', 'memory_forget'],
  document_search: ['search_documents'],
  // assignments-tool.mjs: people's tasks, called assignments in code so the
  // model never meets "task" as a tool name (tasks plan, Naming).
  assignments: ['assignment_list', 'assignment_create', 'assignment_update'],
  // artifacts-tool.mjs. artifact_check is host-resolved as well (below): it is
  // listed here so a ban on 'artifacts' strips it with the rest.
  artifacts: ['artifact_create', 'artifact_list', 'artifact_read', 'artifact_write', 'artifact_edit', 'artifact_rename', 'artifact_check'],
  // notebook-tool.mjs: the project notebook (agent-memory plan Phase 5).
  notebook: ['notebook_read', 'notebook_write', 'notebook_edit'],
  // launch-profile-tool.mjs (redstart-info plan piece 4).
  launch_profiles: ['propose_launch_profile'],
}

/**
 * Every capability's tool names — built-ins plus installed plugins.
 *
 * Call this; do not destructure it into a module-scope const. A const goes
 * stale the moment a plugin is installed, and the failure is silent: the
 * capability simply never gets narrowed or banned.
 */
export function capabilityToolNames() {
  const out = { ...BUILTIN_CAPABILITY_TOOL_NAMES }
  for (const [id, entry] of Object.entries(readPluginCapabilities())) {
    out[id] = entry.toolNames
  }
  return out
}

// Tools Nest DEFINES but never runs: the client's own agent loop answers them
// (agent-runtime plan D4). ask_user needs a person, so only a host with one can
// answer it — chat-ui shows a card, the agent bench answers from the task file.
// update_plan is conversation state the same loop keeps and sends back.
//
// They belong to no capability (like search_tools): there is nothing for an
// admin to switch on, only a name to ban. They are served by
// interaction-tools.mjs, and only on an MCP session whose client declared it can
// answer them at initialize — so Yellowscript, Twig or a third-party MCP client
// is never offered a tool that can only fail. They are always pinned through
// retrieval (tool-filter.mjs), since a dropped ask_user would read to the model
// as "you may not ask".
//
// The namespacing contract applies to them like any Nest tool
// (scripts/test-tool-namespacing.mjs).
//
// artifact_check (artifacts plan D11) is the one that BELONGS to a capability
// (artifacts): it loads an artifact the way the person sees it, which only a
// host with a browser can do. It is served by artifacts-tool.mjs, not
// interaction-tools.mjs, so switching artifacts off removes it too.
export const HOST_RESOLVED_TOOL_NAMES = ['ask_user', 'update_plan', 'artifact_check']

// Back-compat alias for call sites that only need the built-ins (the file-system
// policy set in mcp-server.mjs). Plugins are deliberately absent here.
export const CAPABILITY_TOOL_NAMES = BUILTIN_CAPABILITY_TOOL_NAMES

// ---------------------------------------------------------------------------
// Tool jobs: what a tool does, and where it acts (client-tool placement plan
// §1, D1).
//
// A Redstart app can bring its own tool for a job Nest also does: Twig reads
// files in a folder on the user's PC, Yellowscript in the VS Code workspace.
// The job is how Nest matches the two, so one rule (tool-placement.mjs, plan
// Phase 2) decides what the model sees, instead of each app keeping its own
// table. Only jobs an app can also do are listed. A tool with no entry has no
// job, and placement never hides it.
//
// place: 'server' is every Nest tool's. An app's tools act in the place its
// CLIENT_APPS entry declares (filesystem).
//
// Sent on tools/list as _meta['redstart/job'] (META_JOB_KEY), so a client
// reads it instead of keeping a copy.
// ---------------------------------------------------------------------------
// code.run: run a script. run_python's sandbox is on this server, with no way
// to the app's files or its machine's network; an app that runs code where its
// files are (Yellowscript's ys_run_script) replaces it (yellowscript-tools
// plan, Phase 2: 13 run_python calls in five Yellowscript chats, every one
// trying to open a workspace file or reach the user's dev server).
export const JOBS = Object.freeze(['file.read', 'file.list', 'file.search', 'file.write', 'file.edit', 'file.mkdir', 'file.delete', 'image.view', 'code.run'])

export const TOOL_JOBS = Object.freeze({
  read_file:        { job: 'file.read',   place: 'server' },
  list_files:       { job: 'file.list',   place: 'server' },
  search_files:     { job: 'file.search', place: 'server' },
  write_file:       { job: 'file.write',  place: 'server' },
  edit_file:        { job: 'file.edit',   place: 'server' },
  create_directory: { job: 'file.mkdir',  place: 'server' },
  delete_file:      { job: 'file.delete', place: 'server' },
  view_image:       { job: 'image.view',  place: 'server' },
  run_python:       { job: 'code.run',    place: 'server' },
})

/** A Nest tool's job, or null when it has none. */
export function toolJob(name) {
  return Object.hasOwn(TOOL_JOBS, name) ? TOOL_JOBS[name].job : null
}

// Tools contributed by Redstart CLIENT APPLICATIONS — Twig today; Blueprints,
// Greenhouse and Yellowscript as they grow tools.
//
// These are the set tool bans actually exist for. A client app embeds its own
// tools and hands them to the model already inside POST /v1/chat/completions,
// so Nest has no provider-level control over them the way it does over its own
// capabilities (where simply not activating the capability means the tools are
// never served at all). The gateway's name-strip is the only lever Nest has.
//
// Registered here so an admin can ban an app's whole tool set by naming the app,
// exactly as `file_system` expands to the capability's tools. Every name must
// carry its app prefix and must not collide with a Nest tool name — see
// docs/tool-namespacing.md, enforced by scripts/test-tool-namespacing.mjs.
//
// SELF-DESCRIPTION (client-tool placement plan §2, D2, D3). Each app also says
// where its tools act and how they relate to Nest's:
//   filesystem  { kind, label }: the place its file tools act. The label is
//               the words the prompt uses for it.
//   mode        'add': the app's place is a second place beside the server's,
//               and both tool sets stay (Twig). 'replace': the app's place is
//               where the work is, and a Nest tool whose job the app's tools
//               do leaves the model's view (Yellowscript).
//   tools       the app's tool → its job, or jobs (TOOL_JOBS). Only tools
//               whose job Nest also does; the rest have none.
//   nestPaths   { prefix }: how the app's own tools spell a path on Nest
//               (D4, U2), for an app that routes Nest paths itself.
// An app that is not listed here is a non-Redstart client: Nest assumes
// nothing about it, hides nothing and makes no locality claim (D2).
// Identity only narrows (D5): nothing here grants a tool, a path or a
// permission.
export const CLIENT_APPS = [
  {
    id: 'twig',
    name: 'Redstart Twig — local file tools',
    // Said plainly because this is the one tool set in the system that acts on
    // a machine the server does not control and cannot police.
    description: 'Read, write and delete files on the user\'s own PC, in a folder they granted inside Twig. These run on that machine, not on this server, so no server-side policy applies to them — banning is the only control.',
    // The label is the prompt's own words (system-prompt buildLocality: "in
    // <label>"), so it reads after "the USER'S OWN computer".
    filesystem: { kind: 'granted-folder', label: 'a folder they granted to the Redstart desktop app' },
    mode: 'add',
    // fs_get_file_info has no job: Nest has no tool for it.
    tools: {
      fs_read_file: 'file.read',
      fs_list_directory: 'file.list',
      fs_search_files: 'file.search',
      fs_write_file: 'file.write',
      fs_edit_file: 'file.edit',
      fs_create_directory: 'file.mkdir',
      fs_delete_file: 'file.delete',
    },
    toolNames: [
      'fs_read_file',
      'fs_write_file',
      'fs_edit_file',
      'fs_list_directory',
      'fs_search_files',
      'fs_get_file_info',
      'fs_create_directory',
      'fs_delete_file',
    ],
    // Twig ships this same map over its preload bridge (see its fs-tool.mjs),
    // but that copy only ever reaches the chat-ui. These tools arrive at the
    // gateway as plain OpenAI function definitions with nowhere to carry an
    // annotation, so Nest has to know their classes independently or not at all.
    //
    // Not for the policy gate — evaluateToolPolicy never sees these, because a
    // client app's tools never pass through resolveProviders(). It is for
    // anything server-side that has to reason about what a name DOES, and the
    // default of 'read' is wrong for exactly the tool it matters most for:
    // fs_delete_file is the only delete in the system that runs on a machine no
    // server-side policy can reach.
    classes: {
      fs_read_file: 'read',
      fs_list_directory: 'read',
      fs_search_files: 'read',
      fs_get_file_info: 'read',
      fs_write_file: 'write',
      fs_edit_file: 'write',
      fs_create_directory: 'write',
      fs_delete_file: 'destructive',
    },
  },
  {
    // Redstart Yellowscript, the VS Code extension (client-tool placement
    // plan, Phase 1). Its ys_* tools act in the workspace open in the editor,
    // on the machine VS Code runs on. Registered so an admin can block the set
    // by name like Twig's, and so Nest knows which of its own tools they
    // replace (tool-placement.mjs). Yellowscript leaves the same tools out
    // of its own merge by their `_meta['redstart/job']`, and reaches them for
    // a `nest:` path through its ys_* tools (its src/tools/nest-routing.ts,
    // plan Phase 4).
    // With its class known, ys_delete_file is in the line that says each
    // destructive call is approved by the app (system-prompt
    // buildToolPolicy), which is true there.
    id: 'yellowscript',
    name: 'Redstart Yellowscript — workspace tools',
    description: 'Read, search, edit and delete files in the workspace open in VS Code, and run commands there, on the machine VS Code runs on. They run there, not on this server, so no server-side policy applies to them — banning is the only control.',
    // Every tool the extension can offer, the ones it adds only with a
    // language server (ys_find_symbol, ys_references) or a host feature
    // (ys_process, ys_check_page) included, so a ban covers them all.
    toolNames: [
      'ys_read_file',
      'ys_view_image',
      'ys_list_directory',
      'ys_glob',
      'ys_grep',
      'ys_outline',
      'ys_find_symbol',
      'ys_references',
      'ys_diagnostics',
      'ys_editor_context',
      'ys_check_page',
      'ys_write_file',
      'ys_edit_file',
      'ys_replace',
      'ys_move_file',
      'ys_note',
      'ys_delete_file',
      'ys_run_command',
      'ys_run_script',
      'ys_process',
    ],
    filesystem: { kind: 'workspace', label: 'the workspace open in VS Code' },
    mode: 'replace',
    // ys_write_file creates the folders a new file needs, so it does
    // create_directory's job too. ys_view_image (placement Phase 4) looks at
    // a workspace image, and a nest: path reaches view_image through it.
    tools: {
      ys_read_file: 'file.read',
      ys_view_image: 'image.view',
      ys_list_directory: 'file.list',
      ys_glob: 'file.search',
      ys_grep: 'file.search',
      ys_write_file: ['file.write', 'file.mkdir'],
      ys_edit_file: 'file.edit',
      ys_replace: 'file.edit',
      ys_delete_file: 'file.delete',
      ys_run_script: 'code.run',
    },
    nestPaths: { prefix: 'nest:' },
    // Yellowscript's own approval tiers (its src/tools/approval.ts): reads run
    // unasked, writes go through diff review, a delete is never auto-approved,
    // and a command is asked about every time.
    classes: {
      ys_read_file: 'read',
      ys_view_image: 'read',
      ys_list_directory: 'read',
      ys_glob: 'read',
      ys_grep: 'read',
      ys_outline: 'read',
      ys_find_symbol: 'read',
      ys_references: 'read',
      ys_diagnostics: 'read',
      ys_editor_context: 'read',
      ys_check_page: 'read',
      ys_write_file: 'write',
      ys_edit_file: 'write',
      ys_replace: 'write',
      ys_move_file: 'write',
      ys_note: 'write',
      ys_delete_file: 'destructive',
      ys_run_command: 'execute',
      ys_run_script: 'execute',
      ys_process: 'execute',
    },
  },
]

/** A registered Redstart app by id, or null (a non-Redstart client). */
export function clientAppById(id) {
  return CLIENT_APPS.find((app) => app.id === id) ?? null
}

/** The jobs one of an app's tools does, as a list ([] when it has none). */
export function clientToolJobs(app, name) {
  const jobs = app?.tools && Object.hasOwn(app.tools, name) ? app.tools[name] : null
  return jobs === null ? [] : Array.isArray(jobs) ? jobs : [jobs]
}

export const CLIENT_APP_TOOL_NAMES = Object.fromEntries(
  CLIENT_APPS.map((app) => [app.id, app.toolNames]),
)

/** Every client app's tool classes, flattened by tool name. */
export const CLIENT_APP_TOOL_CLASSES = Object.fromEntries(
  CLIENT_APPS.flatMap((app) => Object.entries(app.classes ?? {})),
)

// Expand a list of banned IDs into the concrete tool function names the gateway
// should strip. An ID resolves in three steps:
//
//   1. a Nest capability     ('file_system' -> its 14 tool names)
//   2. a client app          ('twig'        -> its 8 fs_* names)
//   3. otherwise, a LITERAL tool function name, passed straight through
//
// Step 3 matters: the gateway bans by function name, and the things most worth
// banning are individual client-app tools that Nest has no other control over.
// Dropping unknown IDs — the old behaviour — meant putting `fs_delete_file` in
// disabledToolIds expanded to nothing at all, silently, so the mechanism built
// to moderate client apps could not name a single client-app tool.
//
// The trade-off is that a typo'd capability id ('file_sistem') now becomes a
// ban on a tool nobody has, instead of being ignored. That is inert — banning a
// name no tool uses strips nothing — and it fails safe in the direction of
// restriction rather than permission.
export function expandDisabledToolIds(ids = []) {
  const names = new Set()
  for (const id of ids) {
    if (typeof id !== 'string' || !id) continue
    const toolNames = capabilityToolNames()[id] ?? CLIENT_APP_TOOL_NAMES[id]
    if (toolNames) toolNames.forEach((n) => names.add(n))
    else names.add(id)
  }
  return [...names]
}

// ---------------------------------------------------------------------------
// Tool classification — the permission model's foundation.
//
// Every built-in MCP tool is tagged by the kind of access it grants, so the
// server can apply per-class policy (e.g. block destructive ops unless the admin
// explicitly opts in). This is a static, exhaustive map keyed by the concrete
// function name the model calls:
//   read        — reads local data, no mutation, no network egress
//   write       — creates or modifies local files
//   destructive — deletes / irreversibly removes local data
//   network     — makes an outbound request (whitelist/SSRF-governed separately)
//   execute     — runs a program; its effect cannot be classified statically
//                 (agent-runtime D16). No built-in has it since the Nest
//                 terminal was removed (master plan Phase 2); kept for
//                 Twig's terminal (D48). A plugin tool can never be given it
//                 (plugin-registry VALID_TOOL_CLASSES).
//
// New tools MUST be classified here; classifyTool() defaults an unknown name to
// 'read', which is intentionally the least-privileged bucket for the gate (it
// only ever *restricts* write/destructive), so a forgotten entry fails open on
// capability but never silently grants a destructive op a class it lacks.
// ---------------------------------------------------------------------------
export const TOOL_CLASS = {
  read: 'read',
  write: 'write',
  destructive: 'destructive',
  network: 'network',
  execute: 'execute',
}

export const TOOL_CLASSES = {
  // Retrieval's own tool. It reads a catalog of names and descriptions the
  // policy gate has already filtered, touches nothing, and leaves the machine
  // it runs on alone — 'read' is the honest class, stated rather than defaulted.
  search_tools: 'read',
  // Its sibling: one tool's definition from the same post-policy catalog.
  // A dispatcher. The tool it calls is checked as itself by callToolAs
  // (policy, then the approval gate), and call_tool refuses any tool whose
  // approval rule is not 'none', so this class grants nothing of its own.
  call_tool: 'read',
  // Host-resolved (HOST_RESOLVED_TOOL_NAMES below). Nothing runs on this
  // machine: the client answers them in its own loop. 'read' is the honest
  // class, stated rather than defaulted, as for search_tools.
  ask_user: 'read',
  // Writes only the conversation's own plan, which the client stores.
  update_plan: 'read',
  // Redstart's own documentation (redstart-info-tool.mjs): pages shipped with
  // Nest and Nest's own index of them. Always offered, belongs to no
  // capability, writes nothing.
  redstart_info: 'read',
  // Saves a NEW launch profile Nest computed (launch-profile-tool.mjs):
  // never overwrites, deletes or launches one. A write; its approval rule is
  // tightened to 'always' below (APPROVAL_OVERRIDES).
  propose_launch_profile: 'write',
  // Reads a saved skill the caller owns or their org's (skills-tool.mjs). It
  // copies the skill's .py files into the conversation's own workspace,
  // where only run_python (its own class and gate) can run them.
  use_skill: 'read',
  // Web (egress governed by the whitelist/SSRF guard, tagged network here)
  web_fetch: 'network',
  web_search: 'network',
  // Postgres — read-only SQL (READ ONLY txn enforced by the DB)
  postgres_query: 'read',
  postgres_list_tables: 'read',
  postgres_describe_table: 'read',
  // Documents — create is a write; read/list are reads
  create_document: 'write',
  read_file: 'read',
  // Opens an image in the caller's own folder or chat workspace as a link;
  // the host fetches it for a vision model. Writes nothing.
  view_image: 'read',
  list_files: 'read',
  // SQLite — read-only SQL
  sqlite_list_databases: 'read',
  sqlite_query: 'read',
  sqlite_list_tables: 'read',
  sqlite_describe_table: 'read',
  // Git — read-only local context
  git_list_repos: 'read',
  git_status: 'read',
  git_log: 'read',
  git_diff: 'read',
  // File System — @modelcontextprotocol/server-filesystem. Reads are read;
  // create/overwrite/edit are writes. The upstream server exposes no delete
  // tool, so deletion is Redstart-owned (fs-delete-tool.mjs) and is the one
  // 'destructive'-class tool in the system — which is what makes the
  // allowDestructive policy load-bearing. Four of upstream's tools are served
  // (filesystem-mcp-provider.mjs FILESYSTEM_TOOL_NAMES); the rest are filtered
  // out, and its callTool refuses them, so they need no class here.
  search_files: 'read',
  write_file: 'write',
  edit_file: 'write',
  create_directory: 'write',
  // The only destructive-class tool in Redstart. THIS LINE is what activates
  // the allowDestructive gate: evaluateToolPolicy refuses a destructive call
  // unless the admin has explicitly enabled it, at both tools/list and
  // tools/call. Deletion is recoverable (recycle bin / .trash) — see
  // fs-delete-tool.mjs.
  delete_file: 'destructive',
  // Scholar — searches are network; saving a PDF writes to the Documents folder
  scholar_search: 'network',
  scholar_get: 'network',
  scholar_save_pdf: 'write',
  // Python — executes model-written code in the Pyodide sandbox and writes
  // into the conversation workspace. 'write' is the honest class: it creates
  // files, it has no network (python-child.mjs), and nothing it does reaches
  // outside the workspace.
  run_python: 'write',
  // Image generation — writes PNGs into the conversation workspace, no
  // network at generation time. 'write', like run_python. It also pauses the
  // chat model for everyone, which is why it is its own capability an admin
  // turns on and a role can withhold.
  generate_image: 'write',
  // Memory — per-account facts. Saving writes; forgetting deletes with no
  // recycle bin behind it, so it is destructive and goes under the prompt's
  // confirm-every-time rule and chat-ui's always-prompt.
  memory_save: 'write',
  memory_search: 'read',
  memory_forget: 'destructive',
  // Document search — reads the caller's own Documents folder and Nest's own
  // index of it; nothing leaves the machine.
  search_documents: 'read',
  // Tasks people give each other (assignments-tool.mjs). Adding or changing
  // one puts work on someone's list, so both writes ask, whoever it is for;
  // a deleted task is restorable, and the model has no delete.
  assignment_list: 'read',
  assignment_create: 'write',
  assignment_update: 'write',
  // Artifacts (artifacts plan §6). The writes change only Nest-held artifact
  // content the caller may edit, always into a draft that becomes a revision
  // the person can roll back; they cannot reach the network, the person's
  // files or who an artifact is shared with (D8). Hence no approval card
  // (REVISIONED_WRITE_TOOLS below); the class still feeds bans, role
  // narrowing and the activity log.
  artifact_create: 'write',
  artifact_write: 'write',
  artifact_edit: 'write',
  artifact_rename: 'write',
  artifact_list: 'read',
  artifact_read: 'read',
  // Host-resolved: the client loads the artifact in its own sandbox.
  artifact_check: 'read',
  // The project notebook (notebook-tool.mjs). The writes change only pages in
  // the chat's project, each one's previous text kept in history the model
  // cannot reach and restorable from the chat's Undo or the project page
  // (agent-memory N6). Hence no approval card, as artifacts
  // (REVISIONED_WRITE_TOOLS); the model has no delete and no restore.
  notebook_read: 'read',
  notebook_write: 'write',
  notebook_edit: 'write',
}

// Classify a tool by its function name. Unknown names default to 'read' — see
// the note above TOOL_CLASSES for why that is the safe default for the gate.
export function classifyTool(name) {
  const builtin = TOOL_CLASSES[name]
  if (builtin) return builtin
  // Plugin tools carry an admin-assigned class from the registry. Looked up
  // BEFORE the fallback below, which stays exactly as it was: 'read' is the
  // correct default for a BUILT-IN whose entry someone forgot, because the gate
  // only ever restricts. Plugins fail closed at install time instead — every
  // discovered tool is written as 'destructive' until an admin promotes it.
  const capability = capabilityForTool(name)
  if (capability) {
    const cls = readPluginCapabilities()[capability]?.classes?.[name]
    if (cls) return cls
  }
  // Client-app tools last among the known maps, and still ahead of the default:
  // a built-in of the same name must win (docs/tool-namespacing.md forbids the
  // collision, and this is the belt to that braces), but 'read' is the wrong
  // answer for a name we do in fact know the class of.
  return TOOL_CLASSES[name] ?? CLIENT_APP_TOOL_CLASSES[name] ?? 'read'
}

// ---------------------------------------------------------------------------
// Approval rule — when a call needs the user's decision (agent-runtime plan
// D10, Phase 2).
//
//   none    no decision: reads, network fetches, the host-resolved tools
//   prompt  a decision unless the account holds a standing grant for the tool
//   always  a decision on every call; no standing grant can cover it
//
// Derived from the class, not declared beside it, so the two cannot disagree:
// a tool reclassified destructive becomes 'always' with no second edit, and a
// plugin tool an admin promotes from destructive to write becomes 'prompt'.
// APPROVAL_OVERRIDES is for the day a tool needs a rule its class does not
// give. An override may only TIGHTEN, so a typo there cannot loosen a
// destructive tool. propose_launch_profile is the first: a write by class, but
// every save of a launch profile is its own decision (redstart-info plan U8),
// so no standing grant may cover it.
//
// Who enforces: isApprovalEnforced() (D11). In Phase 2 that is every 'always'
// tool, so the server refuses an unapproved delete from any client, chat-ui
// or an API key (decided 2026-11-12). 'prompt' tools keep the client's card;
// only their standing grants live on the server. ENFORCED_TOOLS names tools
// enforced from the start whatever their rule (none since the Nest terminal
// was removed, master plan Phase 2).
// ---------------------------------------------------------------------------

export const APPROVAL_RULES = /** @type {const} */ (['none', 'prompt', 'always'])
const RULE_STRICTNESS = { none: 0, prompt: 1, always: 2 }

/** @type {Record<string, 'prompt' | 'always'>} */
export const APPROVAL_OVERRIDES = { propose_launch_profile: 'always' }

/** @type {Set<string>} */
export const ENFORCED_TOOLS = new Set()

/**
 * Write-class tools whose rule is 'none' (artifacts plan §6): every change
 * they make is a draft of a Nest-held artifact that becomes a numbered
 * revision, restorable from the UI, and none of them can share, delete or
 * reach outside the artifact. A card per edit would make an agent that
 * iterates on a page unusable for nothing gained. The notebook's writes
 * joined them (agent-memory N6, 2026-12-02) on the same terms: each keeps
 * the page's previous text where only the app can restore it, and they
 * reach nothing but the chat's own project's pages. The ONE place a rule is
 * looser than its class gives; test-artifacts-tool.mjs pins that it holds
 * only those two capabilities' write tools.
 * @type {ReadonlySet<string>}
 */
export const REVISIONED_WRITE_TOOLS = Object.freeze(new Set(['artifact_create', 'artifact_write', 'artifact_edit', 'artifact_rename', 'notebook_write', 'notebook_edit']))

/** @param {string} cls */
function ruleForClass(cls) {
  if (cls === 'destructive') return 'always'
  // execute: a decision unless a standing grant covers it. No Nest tool has
  // the class today (Twig's terminal will, client-side: D48).
  if (cls === 'write' || cls === 'execute') return 'prompt'
  return 'none'
}

/**
 * @param {string} name
 * @returns {'none' | 'prompt' | 'always'}
 */
export function approvalRule(name) {
  if (HOST_RESOLVED_TOOL_NAMES.includes(name)) return 'none'
  if (REVISIONED_WRITE_TOOLS.has(name) && TOOL_CLASSES[name] === 'write') return 'none'
  const fromClass = ruleForClass(classifyTool(name))
  const override = APPROVAL_OVERRIDES[name]
  return override && RULE_STRICTNESS[override] > RULE_STRICTNESS[fromClass] ? override : fromClass
}

/** Does the server refuse this tool's calls without an approval or grant? */
export function isApprovalEnforced(name) {
  if (HOST_RESOLVED_TOOL_NAMES.includes(name)) return false
  return approvalRule(name) === 'always' || ENFORCED_TOOLS.has(name)
}

// ---------------------------------------------------------------------------
// Tool provenance — which capability produced a given tool.
//
// The gateway is provenance-blind by construction: it sees a flat list of
// function names in the completions payload with nothing saying which app or
// server contributed each one. Every control built on it is therefore name-
// based, and any safety property expressed as "these names win over those
// names" survives exactly until someone renames a tool.
//
// That is not hypothetical. Nest's File System capability used to use fs_*
// names, the same as Twig's local tools, and the chat-ui relied on the
// resulting name collision to shadow the remote tools with the local ones. The
// FS MCP migration renamed Nest's side to the upstream names; the collision
// disappeared, the shadowing silently stopped happening, and the model was left
// holding two complete filesystem APIs pointing at two different computers.
//
// So provenance travels as DATA on tools/list (see mcp-server.mjs), keyed on
// capability identity rather than spelling, and this map is where identity is
// resolved. Renaming a tool now breaks a lookup loudly instead of dissolving a
// safety property quietly.
// ---------------------------------------------------------------------------

// Namespaced _meta keys on tools/list entries. MCP treats _meta as an
// implementation-defined channel, so a prefix keeps these from colliding with
// another server's fields.
export const META_CAPABILITY_KEY = 'redstart/capability'
export const META_CLASS_KEY = 'redstart/class'
// true on a tool the catalog mode keeps out of the prompt's list (master plan
// Phase 3.1): it is reached through search_tools and call_tool. Absent
// otherwise, including whenever the catalog mode is off.
export const META_DEFERRED_KEY = 'redstart/deferred'
// The tool's job (TOOL_JOBS), on a tool that has one; absent otherwise. A
// Redstart app matches its own tools to Nest's by it (client-tool placement
// plan §1).
export const META_JOB_KEY = 'redstart/job'
// A HUMAN LABEL for where a tool came from — "ComfyUI", not "comfyui_mcp".
// Display only, and deliberately separate from META_CAPABILITY_KEY, which is
// the id every policy decision keys on. A label is allowed to be ambiguous or
// to change; an identity is not, and merging them would put a publisher's
// display string on the path that resolves bans.
export const META_SOURCE_KEY = 'redstart/source'

const BUILTIN_CAPABILITY_BY_TOOL_NAME = new Map()
for (const [capability, names] of Object.entries(BUILTIN_CAPABILITY_TOOL_NAMES)) {
  for (const name of names) BUILTIN_CAPABILITY_BY_TOOL_NAME.set(name, capability)
}

/**
 * The capability id that produced a tool, or null for tools that belong to no
 * capability (the web tools, which the whitelist governs instead).
 */
/** A built-in capability's display name ("File System"), or null (a plugin, or unknown). */
export function builtinCapabilityName(id) {
  return BUILTIN_CAPABILITIES.find((c) => c.id === id)?.name ?? null
}

export function capabilityForTool(name) {
  const builtin = BUILTIN_CAPABILITY_BY_TOOL_NAME.get(name)
  if (builtin) return builtin
  // Plugin tools are namespaced "<pluginId>__<toolName>" (see T5). Resolving by
  // prefix rather than by a rebuilt Map means an install takes effect
  // immediately and there is no cache to invalidate.
  if (typeof name === 'string') {
    const sep = name.indexOf('__')
    if (sep > 0) {
      const id = name.slice(0, sep)
      if (readPluginCapabilities()[id]) return id
    }
  }
  return null
}

export const BUILTIN_GROUPS = [
  {
    id: 'general',
    name: 'General Knowledge',
    description: 'Wikipedia and AP News — good all-purpose default',
    toolIds: ['wikipedia', 'ap_news'],
  },
  {
    id: 'developer',
    name: 'Developer',
    description: 'GitHub repos, MDN Web Docs, and Stack Overflow',
    toolIds: ['github', 'mdn', 'stackoverflow'],
  },
  {
    id: 'news',
    name: 'News',
    description: 'AP News, BBC, and Reuters',
    toolIds: ['ap_news', 'bbc', 'reuters'],
  },
  {
    id: 'legal_us',
    name: 'Legal (US)',
    description: 'Cornell LII, Congress.gov, and Wikipedia',
    toolIds: ['cornell_law', 'congress', 'wikipedia'],
  },
  {
    id: 'research',
    name: 'Research',
    description: 'arXiv preprints, PubMed, and Wikipedia',
    toolIds: ['arxiv', 'pubmed', 'wikipedia'],
  },
]
