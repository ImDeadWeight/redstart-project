'use strict'

// =============================================================================
// Redstart Nest — the canonical retrieval metadata for every tool
// =============================================================================
// Tool retrieval second pass, Phase 2. One shape for what retrieval knows about
// a tool beyond its name and description:
//
//   category  one of TOOL_CATEGORIES: what kind of work the tool does
//   store     where it acts, in words a model can tell apart: "the File
//             System folder" and "this chat's workspace" are different places
//             holding different files, and the descriptions alone did not
//             make that plain to an embedding (P3)
//   tags      synonyms a user or a small model would use ("config",
//             "spreadsheet"), which neither the name nor the description has
//   useWhen   one line: when this tool is the right one
//
// KEYED BY NAME, deliberately. The gateway sees the OpenAI tool list the client
// composed, which carries name, description and parameters and nothing else,
// so retrieval can only ever find a tool's metadata by its name. That also
// covers the File System tools, which come from the reference server and
// cannot carry Redstart's fields. A client that sends a tool under a built-in
// name gets that tool's metadata; retrieval is a selection over what survived
// the bans, never a boundary (tool-retrieval.mjs), so that can only change an
// order.
//
// Plugin tools: optional `retrieval` fields in the manifest (plugin-registry.mjs
// validatePlugin), read through setPluginMetadataProvider. MCP tools that
// declare nothing get a category from their namespace and no tags.
//
// Pure apart from the provider seam: no I/O, no electron.
// =============================================================================

/** The categories, in one list (the lint in test-tool-metadata.mjs). */
export const TOOL_CATEGORIES = Object.freeze([
  'documents',   // the documents library and the chat workspace's files
  'files',       // the File System tools (the Documents folder since 2026-12-03)
  'code',        // running code
  'data',        // databases
  'web',         // the public web
  'research',    // academic literature
  'notes',       // the markdown notes vault
  'git',         // git repositories
  'memory',      // what the assistant remembers about the user
  'interaction', // talking to the user, planning
  'discovery',   // finding other tools
  'images',      // making pictures (generate_image)
  'artifacts',   // pages, prototypes and mockups the user opens beside the chat
  'tasks',       // the tasks people give each other (assignment_*)
  'help',        // Redstart's own documentation (redstart_info)
  'setup',       // configuring this Redstart server (propose_launch_profile)
  'other',       // an MCP or client tool that declared nothing
])

const CATEGORY_SET = new Set(TOOL_CATEGORIES)

/** Field limits, for plugin manifests (publisher text) and the lint. */
export const METADATA_LIMITS = Object.freeze({ tags: 12, tagChars: 32, useWhenChars: 200, storeChars: 80 })

const S = {
  // The Documents folder since 2026-12-03 (unified-files plan D1).
  fileSystem: 'your files on the Redstart server (attachments under chats/)',
  workspace: "this chat's workspace",
  documents: 'the documents library (and this chat\'s attached files)',
  postgres: 'the connected Postgres database',
  sqlite: 'SQLite database files on the Redstart server',
  vault: 'the markdown notes vault',
  git: 'git repositories on the Redstart server',
  web: 'the public web',
  literature: 'open academic literature',
  memory: "the user's saved memories",
  conversation: 'this conversation',
  tools: "this server's tool catalog",
  artifacts: "the user's artifacts (pages, prototypes, mockups) on the Redstart server",
  assignments: "the team's task list (My tasks, each project's tasks) on the Redstart server",
  notebook: "this chat's project notebook (pages of notes in the project's folder)",
  redstart: "Redstart's own documentation",
  launchProfiles: "this server's launch profiles (the launcher's saved model settings)",
}

const FS_READ_TAGS = ['file', 'open file', 'config', 'settings', 'source code', 'text file', 'log']

/**
 * Built-in tools. Keep the names in step with each provider's definitions; the
 * lint fails on a built-in tool with no entry here.
 *
 * @type {Readonly<Record<string, { category: string, store: string, tags: string[], useWhen: string }>>}
 */
export const BUILTIN_TOOL_METADATA = Object.freeze({
  // web
  web_fetch: { category: 'web', store: S.web, tags: ['url', 'link', 'web page', 'article', 'website', 'read page'], useWhen: 'the user gives a URL or a search result needs reading' },
  web_search: { category: 'web', store: S.web, tags: ['search', 'look up', 'news', 'latest', 'google', 'find online', 'wikipedia'], useWhen: 'the answer is on the web and there is no URL yet' },

  // documents
  create_document: { category: 'documents', store: S.documents, tags: ['write', 'save', 'report', 'docx', 'pdf', 'spreadsheet', 'export', 'csv'], useWhen: 'the user wants a file they can download' },
  view_image: { category: 'documents', store: S.documents, tags: ['image', 'picture', 'photo', 'screenshot', 'chart', 'png', 'jpg', 'look at', 'see', 'describe'], useWhen: 'looking at an image file: describing it, reading text in it, checking a chart or generated picture' },
  read_document: { category: 'documents', store: S.documents, tags: ['attachment', 'attached file', 'uploaded file', 'pdf', 'docx', 'xlsx', 'csv', 'spreadsheet', 'open'], useWhen: 'reading a file the user attached or a document in the library' },
  list_documents: { category: 'documents', store: S.documents, tags: ['files', 'uploads', 'attachments', 'what documents'], useWhen: 'finding which documents exist' },
  search_documents: { category: 'documents', store: S.documents, tags: ['find in documents', 'policy', 'handbook', 'look up', 'which document says'], useWhen: 'a fact is somewhere in the user\'s own documents' },

  // the File System tools: the account's Documents folder (unified-files D1)
  read_text_file: { category: 'files', store: S.fileSystem, tags: FS_READ_TAGS, useWhen: 'reading a plain text file in your files (a pdf, docx or xlsx: read_document)' },
  write_file: { category: 'files', store: S.fileSystem, tags: ['save', 'create file', 'overwrite'], useWhen: 'writing a file in your files' },
  edit_file: { category: 'files', store: S.fileSystem, tags: ['change', 'modify', 'replace', 'patch', 'config'], useWhen: 'changing part of a file in your files' },
  create_directory: { category: 'files', store: S.fileSystem, tags: ['folder', 'mkdir', 'new folder'], useWhen: 'making a folder in your files' },
  list_directory: { category: 'files', store: S.fileSystem, tags: ['folder', 'ls', 'what files'], useWhen: 'seeing what is in a folder of your files' },
  search_files: { category: 'files', store: S.fileSystem, tags: ['find file', 'by name', 'locate', 'glob'], useWhen: 'finding a file in your files by its name' },
  delete_file: { category: 'files', store: S.fileSystem, tags: ['delete', 'remove', 'rm', 'recycle bin', 'trash'], useWhen: 'deleting a file in your files' },

  // code
  generate_image: { category: 'images', store: S.workspace, tags: ['image', 'picture', 'draw', 'paint', 'illustration', 'photo', 'generate', 'create', 'render', 'art', 'logo'], useWhen: 'the user asks for a picture to be made' },
  run_python: { category: 'code', store: S.workspace, tags: ['python', 'calculate', 'compute', 'math', 'arithmetic', 'exact number', 'chart', 'plot', 'parse', 'csv', 'script', 'unzip'], useWhen: 'computing, transforming data or working on attached files' },

  // data
  postgres_query: { category: 'data', store: S.postgres, tags: ['sql', 'database', 'select', 'query'], useWhen: 'reading data from the Postgres database' },
  postgres_list_tables: { category: 'data', store: S.postgres, tags: ['sql', 'database', 'tables', 'schema'], useWhen: 'what tables the Postgres database has' },
  postgres_describe_table: { category: 'data', store: S.postgres, tags: ['sql', 'columns', 'schema'], useWhen: 'the columns of a Postgres table' },
  sqlite_list_databases: { category: 'data', store: S.sqlite, tags: ['sql', 'database', 'db file', 'sqlite'], useWhen: 'which SQLite databases exist' },
  sqlite_query: { category: 'data', store: S.sqlite, tags: ['sql', 'database', 'select', 'query', 'sqlite'], useWhen: 'reading data from a SQLite database' },
  sqlite_list_tables: { category: 'data', store: S.sqlite, tags: ['sql', 'tables', 'schema', 'sqlite'], useWhen: 'what tables a SQLite database has' },
  sqlite_describe_table: { category: 'data', store: S.sqlite, tags: ['sql', 'columns', 'schema', 'sqlite'], useWhen: 'the columns of a SQLite table' },

  // notes
  vault_search: { category: 'notes', store: S.vault, tags: ['notes', 'obsidian', 'markdown', 'my notes', 'journal'], useWhen: 'finding something in the user\'s notes' },
  vault_get: { category: 'notes', store: S.vault, tags: ['notes', 'note', 'obsidian', 'read note'], useWhen: 'reading one note' },
  vault_tags: { category: 'notes', store: S.vault, tags: ['notes', 'tags', 'obsidian'], useWhen: 'the tags in the notes vault' },

  // git
  git_list_repos: { category: 'git', store: S.git, tags: ['repo', 'repository', 'projects'], useWhen: 'which git repositories exist' },
  git_status: { category: 'git', store: S.git, tags: ['repo', 'uncommitted', 'modified', 'staged', 'working tree', 'changes'], useWhen: 'what is uncommitted in a repository' },
  git_log: { category: 'git', store: S.git, tags: ['repo', 'commits', 'history', 'recent changes', 'who changed'], useWhen: 'recent commits of a repository' },
  git_diff: { category: 'git', store: S.git, tags: ['repo', 'diff', 'changes', 'patch', 'uncommitted'], useWhen: 'the content of uncommitted changes' },

  // research
  scholar_search: { category: 'research', store: S.literature, tags: ['papers', 'academic', 'arxiv', 'study', 'citations', 'journal'], useWhen: 'finding papers' },
  scholar_get: { category: 'research', store: S.literature, tags: ['paper', 'abstract', 'doi', 'citation'], useWhen: 'one paper\'s abstract and details' },
  scholar_save_pdf: { category: 'research', store: S.literature, tags: ['paper', 'pdf', 'download'], useWhen: 'saving an open-access paper\'s PDF' },

  // memory
  memory_save: { category: 'memory', store: S.memory, tags: ['remember', 'note that', 'my preference', 'keep in mind'], useWhen: 'the user asks to remember something about them' },
  memory_search: { category: 'memory', store: S.memory, tags: ['remember', 'recall', 'what do you know about me'], useWhen: 'recalling what was saved about the user' },
  memory_forget: { category: 'memory', store: S.memory, tags: ['forget', 'delete memory', 'remove memory'], useWhen: 'the user asks to forget something' },
  // artifacts
  assignment_list: { category: 'tasks', store: S.assignments, tags: ['my tasks', 'to do', 'todo', 'overdue', 'assigned', 'due'], useWhen: 'what the user or their team has to do' },
  assignment_create: { category: 'tasks', store: S.assignments, tags: ['add a task', 'assign', 'action items', 'to-do', 'follow up', 'remind'], useWhen: 'adding tasks for people, such as action items from notes' },
  assignment_update: { category: 'tasks', store: S.assignments, tags: ['mark done', 'complete', 'reassign', 'due date', 'blocked'], useWhen: 'changing a task on the team\'s list' },
  artifact_create: { category: 'artifacts', store: S.artifacts, tags: ['mockup', 'prototype', 'web page', 'landing page', 'dashboard', 'html', 'svg', 'design'], useWhen: 'the user wants a page, prototype, mockup or SVG made' },
  artifact_list: { category: 'artifacts', store: S.artifacts, tags: ['my artifacts', 'mockups', 'prototypes'], useWhen: 'finding an artifact the user mentions' },
  artifact_read: { category: 'artifacts', store: S.artifacts, tags: ['open artifact', 'look at the page'], useWhen: 'reading an artifact before changing it' },
  artifact_write: { category: 'artifacts', store: S.artifacts, tags: ['add a page', 'replace file'], useWhen: 'writing a whole file into an artifact' },
  artifact_edit: { category: 'artifacts', store: S.artifacts, tags: ['change the page', 'make it', 'tweak', 'fix the layout'], useWhen: 'changing part of an artifact' },
  artifact_rename: { category: 'artifacts', store: S.artifacts, tags: ['rename', 'retitle'], useWhen: 'renaming an artifact' },
  artifact_check: { category: 'artifacts', store: S.artifacts, tags: ['test the page', 'does it work', 'errors'], useWhen: 'checking an artifact works before saying it is done' },
  // the project notebook (agent-memory plan Phase 5): 'memory', since it is
  // what the assistant keeps for a project between chats
  notebook_read: { category: 'memory', store: S.notebook, tags: ['decision log', 'what did we decide', 'status', 'glossary', 'project notes'], useWhen: 'the project notebook may hold a decision, the status or a term' },
  notebook_write: { category: 'memory', store: S.notebook, tags: ['note the decision', 'update the status', 'project notes', 'write it down'], useWhen: 'recording a project decision, its status or a glossary entry as a page' },
  notebook_edit: { category: 'memory', store: S.notebook, tags: ['update the notes', 'add to the log', 'change the status'], useWhen: 'changing part of a notebook page' },

  // interaction and discovery
  ask_user: { category: 'interaction', store: S.conversation, tags: ['question', 'clarify', 'choose', 'preference'], useWhen: 'the answer would change what you produce' },
  update_plan: { category: 'interaction', store: S.conversation, tags: ['plan', 'checklist', 'steps', 'todo'], useWhen: 'a task with three or more steps' },
  search_tools: { category: 'discovery', store: S.tools, tags: ['find a tool', 'capability', 'can you'], useWhen: 'a needed tool is not in the list' },
  use_skill: { category: 'interaction', store: S.conversation, tags: ['skill', 'saved instructions', 'workflow', 'how we do it'], useWhen: 'a listed skill fits the task' },
  redstart_info: { category: 'help', store: S.redstart, tags: ['redstart', 'nest', 'twig', 'how do i', 'help', 'setup', 'https', 'connect', 'profile', 'troubleshoot'], useWhen: 'a question about Redstart itself or this server' },
  propose_launch_profile: { category: 'setup', store: S.launchProfiles, tags: ['launch profile', 'profile', 'set up', 'setup', 'configure', 'context size', 'new model', 'save settings', 'fit'], useWhen: 'the user wants a launch profile made for a model on this server' },
  call_tool: { category: 'discovery', store: S.tools, tags: ['call by name', 'run a found tool'], useWhen: 'calling a found read-only tool without waiting a turn' },
})

// ---------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------

/** @type {(name: string) => any} */
let readPluginMetadata = () => null

/**
 * plugin-registry.mjs hands this a lookup from a namespaced plugin tool name
 * to its manifest's validated `retrieval` fields. A function, as for
 * setPluginCapabilityProvider: installs take effect without a restart.
 *
 * @param {(name: string) => any} fn
 */
export function setPluginMetadataProvider(fn) {
  readPluginMetadata = typeof fn === 'function' ? fn : () => null
}

/**
 * Validate a manifest's optional `retrieval` block for one plugin tool.
 * Publisher text: anything malformed is dropped, field by field, rather than
 * failing the plugin; a category outside TOOL_CATEGORIES is dropped too.
 *
 * @param {any} raw
 * @returns {{ category?: string, tags?: string[], useWhen?: string } | null}
 */
export function sanitizeRetrievalMetadata(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  /** @type {{ category?: string, tags?: string[], useWhen?: string }} */
  const out = {}
  if (typeof raw.category === 'string' && CATEGORY_SET.has(raw.category)) out.category = raw.category
  if (Array.isArray(raw.tags)) {
    const tags = [...new Set(raw.tags
      .filter((t) => typeof t === 'string')
      .map((t) => oneLine(t).toLowerCase())
      .filter((t) => t && t.length <= METADATA_LIMITS.tagChars))].slice(0, METADATA_LIMITS.tags)
    if (tags.length) out.tags = tags
  }
  if (typeof raw.useWhen === 'string') {
    const line = oneLine(raw.useWhen).slice(0, METADATA_LIMITS.useWhenChars)
    if (line) out.useWhen = line
  }
  return Object.keys(out).length ? out : null
}

function oneLine(s) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

/**
 * A tool's retrieval metadata, by name. Never null: a tool nobody described
 * gets category 'other' (or a category from its namespace), no store, no tags.
 *
 * @param {string} name
 * @returns {{ category: string, store: string, tags: string[], useWhen: string, declared: boolean }}
 */
export function toolMetadata(name) {
  const builtin = typeof name === 'string' ? BUILTIN_TOOL_METADATA[name] : undefined
  if (builtin && Object.prototype.hasOwnProperty.call(BUILTIN_TOOL_METADATA, name)) {
    return { ...builtin, tags: [...builtin.tags], declared: true }
  }
  let plugin = null
  try { plugin = readPluginMetadata(name) } catch { plugin = null }
  const fromPlugin = sanitizeRetrievalMetadata(plugin)
  return {
    category: fromPlugin?.category ?? namespaceCategory(name),
    store: '',
    tags: fromPlugin?.tags ?? [],
    useWhen: fromPlugin?.useWhen ?? '',
    declared: !!fromPlugin,
  }
}

/**
 * A category for a tool that declared none, from its name's namespace
 * (docs/tool-namespacing.md): a plugin's `<id>__tool` and a client app's
 * `fs_` both say where it came from, but not what it does, so this only
 * recognises the one client prefix whose meaning is fixed.
 *
 * @param {string} name
 */
function namespaceCategory(name) {
  if (typeof name === 'string' && name.startsWith('fs_')) return 'files'
  return 'other'
}

/**
 * The words a tool's metadata contributes to retrieval text, in one line:
 * category, store, tags and useWhen. Empty for a tool with nothing declared.
 *
 * @param {string} name
 */
export function metadataText(name) {
  const m = toolMetadata(name)
  const parts = []
  if (m.category !== 'other') parts.push(`category: ${m.category}`)
  if (m.store) parts.push(`acts on: ${m.store}`)
  if (m.tags.length) parts.push(`also: ${m.tags.join(', ')}`)
  if (m.useWhen) parts.push(`use when: ${m.useWhen}`)
  return parts.join('. ')
}
