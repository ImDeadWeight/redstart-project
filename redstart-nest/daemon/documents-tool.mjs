'use strict'

// =============================================================================
// Redstart Nest — MCP Provider: Documents (create + read)
// =============================================================================
// One admin-configured folder (cfg.documents.outputDir), each account's own
// part of it being "your files" to the model, two directions:
//   - create_document writes a deliverable: rendered prose (.docx / .pdf /
//     .md) or a verbatim source or data file (.txt / .csv / .json / .html /
//     .py / .js / .ps1). The model supplies a title, never a path — the
//     filename is derived server-side.
//   - read_file / list_files / view_image let the model read what is there,
//     extracted on-device with pure-JS parsers (pdf-parse, mammoth, read-excel-file)
//     — no network egress. The File System capability writes to the same
//     files (filesystem-mcp-provider.mjs).
// Nothing here executes what it writes; a script is a downloadable file like
// any other deliverable. Note that the script formats include .ps1 and .js,
// which files-api.mjs refuses on UPLOAD to this same folder — see the comment
// on BLOCKED_UPLOAD_EXTENSIONS. The asymmetry is intentional: content created
// here was authored in the conversation and is visible before download, where
// an upload is opaque bytes.
// All paths are confined to the configured folder via the shared path-scope
// containment (symlink-aware).
// =============================================================================

import * as fs from 'fs'
import * as path from 'path'
import { Document, Packer, Paragraph, HeadingLevel, Table, TableRow, TableCell, TextRun, WidthType } from 'docx'
import PDFDocument from 'pdfkit'
import { PDFParse } from 'pdf-parse'
import mammoth from 'mammoth'
import readExcelFile from 'read-excel-file/node'
import { resolveWithinRoot } from './path-scope.mjs'
import { resolveUserRoot } from './user-scope.mjs'
import { fileLink } from './tool-result-links.mjs'
import { inspectImageFile, IMAGE_EXTENSIONS } from './image-info.mjs'
import { isWellFormedConversationId, workspaceRelative } from './conversation-workspace.mjs'
import { TRASH_DIR_NAME } from './trash.mjs'
import { modelHasVision } from './linked-images.mjs'
import { resolveProjectPath, projectFolders, PROJECT_PATH_PREFIX } from './project-paths.mjs'
import { getUpstreamPort } from './completion-activity.mjs'

// Whether the model loaded on this server reads images. A seam so the suite
// can answer it without a llama-server.
let visionProbe = () => modelHasVision(getUpstreamPort())
/** Test seam: replace the vision probe (null restores the real one). */
export function _setVisionProbe(fn) { visionProbe = fn ?? (() => modelHasVision(getUpstreamPort())) }

const FORMATS = [
  'markdown', 'docx', 'pdf',
  'text', 'csv', 'json', 'html',
  'python', 'javascript', 'powershell',
]
// read_file and list_files were read_document and list_documents until the
// unified-files plan's Phase 2 (2026-12-04), when the File System's own
// read_text_file and list_directory were retired too: one name per job.
const TOOL_NAMES = ['create_document', 'read_file', 'list_files', 'view_image']
// Code, config and data files are text (2026-11-18): Ornith's runs hit 103
// "Unsupported file type .mjs" errors reading a small Node project, a file
// any reader of text could open. extractText also reads an unlisted file
// that sniffs as UTF-8 text (looksLikeText). Never key or credential files:
// .env, .pem and .key are not listed, and stay unlisted.
const CODE_AND_CONFIG_EXTENSIONS = [
  '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.css', '.scss', '.sql', '.sh', '.bat',
  '.java', '.c', '.h', '.cpp', '.cs', '.go', '.rs', '.rb', '.php', '.r',
  '.xml', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.tsv', '.rst', '.tex',
]

// Format -> file extension.
const FORMAT_EXTENSIONS = {
  markdown: 'md', docx: 'docx', pdf: 'pdf',
  text: 'txt', csv: 'csv', json: 'json', html: 'html',
  python: 'py', javascript: 'js', powershell: 'ps1',
}

// Formats written exactly as supplied — no title heading, no markdown block
// parsing. Everything that is source or data rather than prose: a "# Title"
// line prepended to a script is a comment at best, and to JSON or CSV it is
// corruption. The block model would also mangle indentation, which in Python
// is syntax. The [FILE:] marker still makes the result downloadable from the
// chat UI like any other deliverable.
const VERBATIM_FORMATS = new Set(['text', 'csv', 'json', 'html', 'python', 'javascript', 'powershell'])

// Reverse lookup, used for two things: inferring the format from a filename a
// model supplied instead of a title ("cleanup.py" means format 'python'), and
// normalizing a format passed as an extension or alias ('txt' means 'text').
// Deliberately no mjs/cjs entry — mapping those onto the 'js' extension could
// silently change how the file is parsed, so they get an explicit error that
// names the real format instead.
const EXTENSION_FORMATS = {
  md: 'markdown', markdown: 'markdown', docx: 'docx', pdf: 'pdf',
  txt: 'text', text: 'text', plaintext: 'text', csv: 'csv', json: 'json',
  html: 'html', htm: 'html',
  py: 'python', python: 'python',
  js: 'javascript', javascript: 'javascript',
  ps1: 'powershell', powershell: 'powershell', pwsh: 'powershell',
}

// Files extractText can return by reading straight off disk. A superset of the
// text formats above: .log is not something the model writes, but the file
// explorer offers previews for it. Keep this in sync with PREVIEWABLE in
// files-api.mjs — an extension listed there but missing here fails the preview.
const PLAIN_TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.csv', '.json', '.html', '.py', '.js', '.ps1', '.log',
  ...CODE_AND_CONFIG_EXTENSIONS,
])

/** Bytes sniffed by looksLikeText. */
const SNIFF_BYTES = 64 * 1024
/**
 * Never sniffed into text: key and credential files, and binary types by
 * extension (a stub .exe of two ASCII bytes would otherwise pass the sniff).
 *
 * Matched against the BASENAME, anchored at its start. The earlier form took
 * the whole path with `(^|[\\/])` in front, so a match could begin after every
 * separator and `.*` rescanned the rest each time — quadratic in the number of
 * path segments (CodeQL js/polynomial-redos). One start position makes it
 * linear, and a basename is at most 255 characters. It also stops treating a
 * file inside a folder named `.env.d/` as a key file, which the old form did
 * by accident (`.env(\..*)?` ran on past the separator).
 */
const NEVER_SNIFFED = /^(\.env(\..*)?|.*\.(pem|key|p12|pfx|kdbx|exe|dll|so|dylib|bin|msi|zip|gz|7z|rar|tar|png|jpe?g|gif|webp|bmp|ico|mp3|mp4|wav|mov|avi|sqlite|db|wasm|class|jar|pyc|o|a|lib))$/i

/**
 * An unlisted file read as text when its first 64 KB has no NUL byte and is
 * valid UTF-8 (a README with no extension, a Makefile, a .gitignore). Binary
 * files have NULs or invalid sequences almost at once.
 */
function looksLikeText(filePath) {
  if (NEVER_SNIFFED.test(path.basename(filePath))) return false
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(SNIFF_BYTES)
    const n = fs.readSync(fd, buf, 0, SNIFF_BYTES, 0)
    const head = buf.subarray(0, n)
    if (head.includes(0)) return false
    // A multi-byte character cut at the 64 KB edge is not a failure: trim to
    // the last complete sequence before decoding strictly.
    let end = head.length
    while (end > 0 && end > head.length - 4 && (head[end - 1] & 0xc0) === 0x80) end--
    if (end > 0 && head[end - 1] >= 0xc0) end--
    new TextDecoder('utf-8', { fatal: true }).decode(n < SNIFF_BYTES ? head : head.subarray(0, end))
    return true
  } catch {
    return false
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

// Models routinely wrap code in a markdown fence even when asked for a raw
// file. Written verbatim that produces a .py whose first line is ```python — a
// syntax error, i.e. a script that cannot run. Strip one enclosing fence; a
// fence in the MIDDLE of the content is left alone (it's real content then).
function stripCodeFence(content) {
  const trimmed = content.trim()
  if (!trimmed.startsWith('```')) return content
  const firstNewline = trimmed.indexOf('\n')
  if (firstNewline === -1) return content
  // The opening line must be the fence plus an optional language tag only.
  if (!/^```[a-zA-Z0-9_+-]*$/.test(trimmed.slice(0, firstNewline).trim())) return content
  const lastFence = trimmed.lastIndexOf('```')
  if (lastFence <= firstNewline) return content
  if (trimmed.slice(lastFence + 3).trim() !== '') return content
  return trimmed.slice(firstNewline + 1, lastFence).replace(/\n+$/, '') + '\n'
}
const MAX_SHEET_ROWS = 1000               // per sheet; keeps huge workbooks bounded
const MAX_READ_CHARS = 8000               // per call; offset paginates longer documents
const MAX_READ_FILE_BYTES = 50 * 1024 * 1024
const MAX_LIST_ENTRIES = 500

// ---------------------------------------------------------------------------
// Lightweight markdown-style parsing — headings, bullets, paragraphs, tables.
// Not full CommonMark, just enough structure for reports/notes/logs.
// ---------------------------------------------------------------------------

// A markdown table is a header row, then a separator row made only of dashes,
// colons, pipes and spaces, then body rows. Leading/trailing pipes optional.
const TABLE_SEPARATOR_REGEX = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/

function isTableSeparator(line) {
  return line.includes('-') && TABLE_SEPARATOR_REGEX.test(line)
}

// Split one table row into trimmed cells. A pipe escaped as \| is a literal.
function splitTableRow(line) {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  return s
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replace(/\\\|/g, '|').trim())
}

// Every row is normalized to the header's column count: ragged rows are a
// common model output, and a jagged table breaks both renderers.
function normalizeRow(cells, columnCount) {
  const row = cells.slice(0, columnCount)
  while (row.length < columnCount) row.push('')
  return row
}

// Exported for unit tests — the block model is where table detection can go
// subtly wrong (bullets, horizontal rules and prose containing "|" must not
// become tables), and that is cheaper to pin down here than through a rendered
// .docx. Production callers should use callTool().
export function parseBlocks(content) {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const blocks = []
  let paragraphBuffer = []

  const flushParagraph = () => {
    if (paragraphBuffer.length) {
      blocks.push({ type: 'paragraph', text: paragraphBuffer.join(' ').trim() })
      paragraphBuffer = []
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (line === '') { flushParagraph(); continue }

    // Table: current line has cells and the next line is a separator. Consume
    // the whole table here so its rows never fall through to paragraph text.
    const next = lines[i + 1]?.trim()
    if (line.includes('|') && next && isTableSeparator(next)) {
      flushParagraph()
      const header = splitTableRow(line)
      const columnCount = header.length
      const rows = []
      let j = i + 2
      for (; j < lines.length; j++) {
        const bodyLine = lines[j].trim()
        if (bodyLine === '' || !bodyLine.includes('|')) break
        rows.push(normalizeRow(splitTableRow(bodyLine), columnCount))
      }
      blocks.push({ type: 'table', header, rows })
      i = j - 1
      continue
    }

    if (line.startsWith('## ')) { flushParagraph(); blocks.push({ type: 'heading2', text: line.slice(3).trim() }); continue }
    if (line.startsWith('# ')) { flushParagraph(); blocks.push({ type: 'heading1', text: line.slice(2).trim() }); continue }
    if (line.startsWith('- ') || line.startsWith('* ')) { flushParagraph(); blocks.push({ type: 'bullet', text: line.slice(2).trim() }); continue }
    paragraphBuffer.push(line)
  }
  flushParagraph()
  return blocks
}

// ---------------------------------------------------------------------------
// Format writers
// ---------------------------------------------------------------------------

// A real Word table (not pipe-text paragraphs): header row bold and marked as a
// header so Word repeats it across page breaks.
function buildDocxTable(block) {
  const columnCount = block.header.length
  const makeRow = (cells, isHeader) =>
    new TableRow({
      // Only set on the header row: docx emits the <w:tblHeader/> flag whenever
      // the property is present, so passing `false` would mark every body row
      // as a repeating header too.
      ...(isHeader ? { tableHeader: true } : {}),
      children: Array.from({ length: columnCount }, (_, i) =>
        new TableCell({
          children: [new Paragraph({ children: [new TextRun({ text: String(cells[i] ?? ''), bold: isHeader })] })],
        })
      ),
    })

  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [makeRow(block.header, true), ...block.rows.map((row) => makeRow(row, false))],
  })
}

function buildDocx(title, blocks) {
  const children = [new Paragraph({ text: title, heading: HeadingLevel.TITLE })]
  for (const block of blocks) {
    if (block.type === 'heading1') children.push(new Paragraph({ text: block.text, heading: HeadingLevel.HEADING_1 }))
    else if (block.type === 'heading2') children.push(new Paragraph({ text: block.text, heading: HeadingLevel.HEADING_2 }))
    else if (block.type === 'bullet') children.push(new Paragraph({ text: block.text, bullet: { level: 0 } }))
    else if (block.type === 'table') {
      children.push(buildDocxTable(block))
      // Word merges consecutive tables that aren't separated by a paragraph.
      children.push(new Paragraph({ text: '' }))
    }
    else children.push(new Paragraph({ text: block.text }))
  }
  return new Document({ sections: [{ children }] })
}

// The grid is drawn by hand because pdfkit had no table primitive when this was
// written (0.15). pdfkit 0.17 added doc.table(); moving to it is optional, and
// the hand-drawn grid renders the same text layout under 0.20 as under 0.15.
// The drawing logic: column
// widths weighted by content length, per-row height from the tallest wrapped
// cell, an explicit page break before any row that would overflow, and the
// header repeated at the top of each new page.
const PDF_TABLE_FONT_SIZE = 9
const PDF_TABLE_PADDING = 4
const PDF_BODY_FONT_SIZE = 11

function drawPdfTable(doc, block) {
  const columnCount = block.header.length
  const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right

  // Weight each column by its longest cell, clamped so one verbose column
  // can't starve the rest.
  const weights = []
  for (let i = 0; i < columnCount; i++) {
    let longest = String(block.header[i] ?? '').length
    for (const row of block.rows) longest = Math.max(longest, String(row[i] ?? '').length)
    weights.push(Math.min(Math.max(longest, 4), 40))
  }
  const totalWeight = weights.reduce((sum, w) => sum + w, 0)
  const widths = weights.map((w) => (w / totalWeight) * usableWidth)

  doc.fontSize(PDF_TABLE_FONT_SIZE)

  const measureRow = (cells, isHeader) => {
    doc.font(isHeader ? 'Helvetica-Bold' : 'Helvetica')
    let tallest = 0
    for (let i = 0; i < columnCount; i++) {
      const height = doc.heightOfString(String(cells[i] ?? ''), { width: widths[i] - PDF_TABLE_PADDING * 2 })
      tallest = Math.max(tallest, height)
    }
    return tallest + PDF_TABLE_PADDING * 2
  }

  const renderRow = (cells, isHeader, height) => {
    const top = doc.y
    let x = doc.page.margins.left
    doc.font(isHeader ? 'Helvetica-Bold' : 'Helvetica')
    for (let i = 0; i < columnCount; i++) {
      doc.rect(x, top, widths[i], height).stroke()
      doc.text(String(cells[i] ?? ''), x + PDF_TABLE_PADDING, top + PDF_TABLE_PADDING, {
        width: widths[i] - PDF_TABLE_PADDING * 2,
      })
      x += widths[i]
    }
    // Each doc.text moved the cursor; put it back on the row boundary.
    doc.y = top + height
  }

  const bottomLimit = () => doc.page.height - doc.page.margins.bottom

  const headerHeight = measureRow(block.header, true)
  if (doc.y + headerHeight > bottomLimit()) doc.addPage()
  renderRow(block.header, true, headerHeight)

  for (const row of block.rows) {
    const height = measureRow(row, false)
    if (doc.y + height > bottomLimit()) {
      doc.addPage()
      renderRow(block.header, true, measureRow(block.header, true))
    }
    renderRow(row, false, height)
  }

  doc.font('Helvetica').fontSize(PDF_BODY_FONT_SIZE)
  doc.moveDown(0.5)
}

function writePdf(outputPath, title, blocks) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50 })
    const stream = fs.createWriteStream(outputPath)
    doc.pipe(stream)

    doc.fontSize(20).text(title)
    doc.moveDown()
    for (const block of blocks) {
      if (block.type === 'heading1') { doc.fontSize(16).text(block.text); doc.moveDown(0.5) }
      else if (block.type === 'heading2') { doc.fontSize(14).text(block.text); doc.moveDown(0.5) }
      else if (block.type === 'bullet') { doc.fontSize(11).text(`•  ${block.text}`, { indent: 20 }); doc.moveDown(0.2) }
      else if (block.type === 'table') { drawPdfTable(doc, block) }
      else { doc.fontSize(11).text(block.text); doc.moveDown(0.5) }
    }
    doc.end()

    stream.on('finish', resolve)
    stream.on('error', reject)
  })
}

// ---------------------------------------------------------------------------
// Output path — server-derived filename, checked against traversal
// ---------------------------------------------------------------------------

function slugify(title) {
  const base = (title || 'document').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return base || 'document'
}

/**
 * The stem of a file name the caller asked for (2026-11-18), or null: the
 * base name only (no folder survives), its extension dropped (the format
 * decides it), every character outside letters, digits, "." "_" "-" turned
 * into "-". Unlike slugify it keeps case and underscores, so "quote_discounted"
 * stays quote_discounted. Containment is still resolveWithinRoot's, below.
 */
function requestedStem(filename) {
  if (typeof filename !== 'string' || !filename.trim()) return null
  const base = path.basename(filename.trim().replace(/\\/g, '/'))
  const ext = path.extname(base)
  const stem = (EXTENSION_FORMATS[ext.slice(1).toLowerCase()] ? base.slice(0, -ext.length) : base)
    .replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '')
  return stem || null
}

function resolveOutputPath(outputDir, title, extension, stem = null) {
  const slug = stem ?? slugify(title)
  let filename = `${slug}.${extension}`
  let n = 2
  while (fs.existsSync(path.join(outputDir, filename))) {
    filename = `${slug}-${n}.${extension}`
    n++
  }
  // Shared containment check (path-scope.mjs) — also symlink-aware, unlike the
  // lexical resolve+startsWith this replaced. Belt-and-suspenders here since
  // slugify() already strips separators, but the shared util is the audit point.
  return resolveWithinRoot(outputDir, filename)
}

// ---------------------------------------------------------------------------
// Reading — on-device text extraction
// ---------------------------------------------------------------------------

// Renders one worksheet as a pipe-separated text table the model can read.
// read-excel-file gives each row as an array from column A: string, number,
// boolean, Date or null. A formula cell is the value the spreadsheet saved
// with it (it does not evaluate formulas, and the model wants the result).
// Empty rows are left out and each row ends at its last value, as it did
// under exceljs.
const isBlank = (v) => v === null || v === undefined || v === ''

function cellText(v) {
  if (isBlank(v)) return ''
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  return String(v)
}

function sheetToText(data) {
  const lines = []
  let rows = 0
  for (const row of data) {
    let end = row.length
    while (end > 0 && isBlank(row[end - 1])) end--
    if (end === 0) continue
    if (++rows > MAX_SHEET_ROWS) continue
    lines.push(row.slice(0, end).map(cellText).join(' | '))
  }
  if (rows > MAX_SHEET_ROWS) lines.push(`[Showing first ${MAX_SHEET_ROWS} of ${rows} rows]`)
  return lines.join('\n')
}

// Exported so the file explorer can offer previews through the same on-device
// extraction the model's read_file uses — .pdf/.docx/.xlsx are parsed
// locally, so a preview never sends anything off the machine.
export async function extractText(filePath) {
  const extension = path.extname(filePath).toLowerCase()

  if (PLAIN_TEXT_EXTENSIONS.has(extension)) {
    return fs.readFileSync(filePath, 'utf8')
  }
  if (extension === '.xlsx') {
    // Text as the spreadsheet holds it (exceljs did not trim either).
    const sheets = await readExcelFile(filePath, { trim: false })
    const parts = sheets.map(({ sheet, data }) => `=== Sheet: ${sheet} ===\n${sheetToText(data)}`)
    return parts.join('\n\n') || '[Workbook contains no sheets]'
  }
  if (extension === '.docx') {
    const result = await mammoth.extractRawText({ buffer: fs.readFileSync(filePath) })
    return result.value
  }
  if (extension === '.pdf') {
    const parser = new PDFParse({ data: new Uint8Array(fs.readFileSync(filePath)) })
    try {
      const result = await parser.getText()
      return result.text
    } finally {
      await parser.destroy?.()
    }
  }
  if (looksLikeText(filePath)) return fs.readFileSync(filePath, 'utf8')
  throw new Error(`Unsupported file type "${extension}": not a text file, and not .pdf, .docx or .xlsx`)
}

/**
 * What to do instead when read_file cannot read a file's type (the teaching
 * pattern, shared/agent-core/teaching.mjs). The bench saw read_document (as
 * read_file was called until the unified-files plan's Phase 2) refused 103
 * times in 327 runs (scripts/agent-bench/lib/misuse.mjs), and the usual next
 * call was the same read on the same file again. An image has a tool of its
 * own in this same capability. Anything else is said plainly, so the model
 * stops retrying. Exported for the suite.
 *
 * @param {unknown} docPath
 */
export function unsupportedTypeHint(docPath) {
  const ext = typeof docPath === 'string' ? path.extname(docPath).toLowerCase() : ''
  if (ext && IMAGE_EXTENSIONS[ext]) return ` It is an image: open it with view_image {"path": ${JSON.stringify(docPath)}} instead.`
  return ' Nothing here reads this type as text, so do not try it again; tell the user if the answer depends on it.'
}

const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile()

/**
 * The same path inside this conversation's workspace, when a file is there;
 * otherwise null.
 *
 * A file attached to a chat is saved as chats/<conversationId>/<name> in the
 * caller's documents folder, and the user (and so the model) calls it by its
 * name. In the agent bench of 2026-11-11 reading by bare name was the most
 * common tool error on both models: 9 of the 4B's 25 errors, in 7 of 24
 * tasks, although the attachment note spells the full path out. Two tasks
 * ended there, with the model telling the user the file was never attached.
 * So the conversation's own workspace is always one of the places a read
 * looks (resolveForRead, below).
 *
 * Only ever the caller's own conversation: mcp-server.mjs has checked that
 * the id belongs to this account, and the path is contained like any other.
 */
function inConversationWorkspace(docCfg, docPath, conversationId) {
  if (!conversationId || !isWellFormedConversationId(conversationId)) return null
  try {
    const candidate = resolveWithinRoot(docCfg.outputDir, `${workspaceRelative(conversationId)}/${docPath}`)
    return isFile(candidate) ? candidate : null
  } catch {
    return null
  }
}

const OUTSIDE = 'Path is outside your files'
const errorResult = (text) => ({ isError: true, content: [{ type: 'text', text }] })

/**
 * Where a read (read_file, view_image) finds the file it was given: an
 * absolute path on disk, or null when there is none. Throws when the path
 * leaves the caller's files.
 *
 * A bare name means this chat's file first (unified-files plan U1): a name
 * the user just attached means that attachment, even when an older file of
 * the same name sits at the top of their files. Any other path means what it
 * says, with this chat's folder as the fallback, so "out/plot.png" that
 * run_python made in it still opens.
 */
function resolveForRead(docCfg, docPath, conversationId) {
  const inChat = inConversationWorkspace(docCfg, docPath, conversationId)
  if (inChat && !/[\\/]/.test(docPath)) return inChat
  const filePath = resolveWithinRoot(docCfg.outputDir, docPath)
  return isFile(filePath) ? filePath : inChat
}

/** Whether a path names a folder in the caller's files. */
function isFolder(docCfg, docPath) {
  try {
    const p = resolveWithinRoot(docCfg.outputDir, docPath)
    return fs.existsSync(p) && fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * The "not found" result for read_file and view_image.
 *
 * A bare name in a conversation is most often a file the user attached. When
 * that file is not on disk (chat-ui saved it nowhere, or the upload failed),
 * its text or picture still went into the user's message. In the bench chat
 * of 2026-12-03 the model had the PDF's text in front of it and still called
 * read_document five times, because "Use list_documents" was the only way
 * forward it was given. So for a bare name the error says where it looked and
 * where the contents already are (unified-files plan, Phase 0).
 */
function notFound(docPath, conversationId) {
  const bareName = !/[\\/]/.test(docPath)
  const lines = [`File not found: ${docPath}.`]
  if (bareName && conversationId && isWellFormedConversationId(conversationId)) {
    lines.push(
      `It is not in your files or in this chat's files. If the user attached it to their message, ` +
      `its contents were given to you in that message: answer from there, and do not try to open it again. ` +
      'Otherwise use list_files to see the files that exist.',
    )
  } else {
    lines.push('Use list_files to see the files that exist.')
  }
  return errorResult(lines.join(' '))
}

const isDir = (p) => fs.existsSync(p) && fs.statSync(p).isDirectory()
const folderResult = (p) => errorResult(`${p} is a folder. See what is in it with list_files {"path": ${JSON.stringify(p)}}.`)

/**
 * The file a read (read_file, view_image) opens: `{ filePath, relativePath }`
 * with relativePath as the model and /files/download name it, or
 * `{ error }`, a result to send back as it is.
 *
 * A path under project/ is a project's file (unified-files plan Phase 3),
 * resolved through project-paths.mjs: only a project this caller reaches,
 * never a bare-name fallback. Anything else is the caller's own files, with
 * this chat's folder first for a bare name (resolveForRead).
 */
function locateForRead(docCfg, docPath, conversationId) {
  const proj = resolveProjectPath(docCfg.documentsRoot, docCfg.account, docPath, { ctx: docCfg.ctx })
  if (proj) {
    if (!proj.ok) return { error: errorResult(proj.error) }
    if (proj.listing || isDir(proj.abs)) return { error: folderResult(proj.listing ? PROJECT_PATH_PREFIX : docPath) }
    if (!isFile(proj.abs)) return { error: errorResult(`File not found: ${docPath}. Use list_files {"path": ${JSON.stringify(proj.prefix)}} to see the project's files.`) }
    return { filePath: proj.abs, relativePath: `${proj.prefix}/${path.relative(proj.root, proj.abs).split(path.sep).join('/')}` }
  }
  let filePath
  try {
    filePath = resolveForRead(docCfg, docPath, conversationId)
  } catch {
    return { error: errorResult(OUTSIDE) }
  }
  if (!filePath) return { error: isFolder(docCfg, docPath) ? folderResult(docPath) : notFound(docPath, conversationId) }
  return { filePath, relativePath: path.relative(docCfg.outputDir, filePath).split(path.sep).join('/') }
}

async function readFile(docCfg, args, conversationId) {
  const { path: docPath, offset } = args || {}
  if (!docPath || typeof docPath !== 'string') return errorResult('Missing required argument: path')

  const found = locateForRead(docCfg, docPath, conversationId)
  if (found.error) return found.error
  const { filePath } = found
  if (fs.statSync(filePath).size > MAX_READ_FILE_BYTES) {
    return errorResult(`File is larger than the ${(MAX_READ_FILE_BYTES / 1048576).toFixed(0)} MB read limit`)
  }

  const text = (await extractText(filePath)).replace(/\r\n/g, '\n')
  const start = Math.max(0, Number.isFinite(+offset) ? Math.trunc(+offset) : 0)
  const slice = text.slice(start, start + MAX_READ_CHARS)

  let out = slice
  if (start > 0) out = `[...continuing from character ${start}]\n` + out
  if (start + MAX_READ_CHARS < text.length) {
    out += `\n\n[Truncated — showing characters ${start}–${start + slice.length} of ${text.length}. Call read_file again with offset=${start + slice.length} for more.]`
  }
  if (!out.trim()) out = '[File contains no extractable text]'
  return { content: [{ type: 'text', text: out }] }
}

/**
 * The largest image the chat UI will fetch and send to a vision model
 * (MAX_LINKED_IMAGE_BYTES in chat-ui's agentic-tool-exec.ts, and the task
 * runner's own copy in task-ports.mjs). A bigger one is still linked, but the
 * model is told it will not be shown, rather than being told to look at
 * nothing.
 */
export const VIEW_IMAGE_MAX_BYTES = 4 * 1024 * 1024

/**
 * view_image: an image in the caller's documents folder or this chat's
 * workspace, as a resource link. The bytes never enter the result: the host
 * (chat UI, or the task runner) fetches a linked image for a model that can
 * see, for that request only, so the transcript holds one line, not base64.
 */
async function viewImage(docCfg, args, conversationId) {
  const imgPath = args?.path
  if (!imgPath || typeof imgPath !== 'string') return errorResult('Missing required argument: path')
  const found = locateForRead(docCfg, imgPath, conversationId)
  if (found.error) return found.error
  const { filePath, relativePath } = found
  const info = inspectImageFile(filePath)
  if (!info.ok) return { isError: true, content: [{ type: 'text', text: `${imgPath}: ${info.reason}` }] }

  const size = info.width && info.height ? `${info.width}×${info.height} ` : ''
  const kb = Math.round(info.bytes / 1024)
  const lines = [`${relativePath}: ${size}${info.mimeType.slice(6).toUpperCase()}, ${kb} KB.`]
  // Said as a fact, not "if you cannot see it…": a text-only model cannot
  // tell that a picture is missing, and on 2026-11-20 Ornith (no projector)
  // described three generated pictures in detail from its own prompts.
  if (!await visionProbe()) {
    lines.push('The model loaded on this Redstart server cannot read images (it has no vision projector), so the picture is NOT shown to you. Do not describe what is in it: tell the user you cannot see images with the current model. The user can still see it.')
  } else if (info.bytes > VIEW_IMAGE_MAX_BYTES) {
    lines.push(`It is larger than ${VIEW_IMAGE_MAX_BYTES / 1048576} MB, so it is not shown to you. Describe it from its name and size, or make a smaller copy with run_python and view that.`)
  } else {
    lines.push('The picture is attached to this result for you to look at.')
  }
  return { content: [{ type: 'text', text: lines.join('\n') }, fileLink(relativePath, { bytes: info.bytes, mimeType: info.mimeType })] }
}

/**
 * One folder's entries, one level deep (unified-files plan U4), each named
 * by its full path within the caller's files so it can be passed straight to
 * read_file: folders end in "/", files carry their size. Folders first, then
 * files, by name. The recycle bin is not listed: deleted files are not files
 * the model should find.
 *
 * @returns {string[]}
 */
function folderLines(root, dir, limit, prefix = '') {
  const lines = []
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.name !== TRASH_DIR_NAME)
    .map((e) => {
      const full = path.join(dir, e.name)
      let stat = null
      try { stat = fs.statSync(full) } catch { /* a dangling link: not listed */ }
      return { name: e.name, rel: prefix + path.relative(root, full).split(path.sep).join('/'), stat }
    })
    .filter((e) => e.stat && (e.stat.isDirectory() || e.stat.isFile()))
    .sort((a, b) => (+b.stat.isDirectory() - +a.stat.isDirectory()) || a.name.localeCompare(b.name))
  for (const e of entries) {
    if (lines.length >= limit) break
    lines.push(e.stat.isDirectory() ? `${e.rel}/` : `${e.rel}  (${(e.stat.size / 1024).toFixed(1)} KB)`)
  }
  if (entries.length > lines.length) lines.push(`[Showing ${lines.length} of ${entries.length} entries]`)
  return lines
}

/**
 * list_files: one folder of the caller's files. Called for the top (no
 * path), it lists this chat's files first under their own heading, since a
 * model that lists is usually looking for what the user just attached, and
 * those live one level further down, in chats/<id>/ (plan U4).
 */
function listFiles(docCfg, args, conversationId) {
  const root = path.resolve(docCfg.outputDir)
  const asked = typeof args?.path === 'string' ? args.path.trim().replace(/^[\\/]+|[\\/]+$/g, '') : ''
  const atTop = asked === '' || asked === '.'

  const proj = atTop ? null : resolveProjectPath(docCfg.documentsRoot, docCfg.account, asked, { ctx: docCfg.ctx })
  if (proj) {
    if (!proj.ok) return errorResult(proj.error)
    if (proj.listing) {
      const lines = projectLines(docCfg)
      return { content: [{ type: 'text', text: lines.length ? `${PROJECTS_HEADING}:\n${lines.join('\n')}` : 'The user is in no projects, so there are no project files.' }] }
    }
    if (!fs.existsSync(proj.abs)) return errorResult(`Folder not found: ${asked}. Use list_files {"path": ${JSON.stringify(proj.prefix)}} to see the project's files.`)
    if (!fs.statSync(proj.abs).isDirectory()) return errorResult(`${asked} is a file. Open it with read_file {"path": ${JSON.stringify(asked)}}.`)
    const lines = folderLines(proj.root, proj.abs, MAX_LIST_ENTRIES, `${proj.prefix}/`)
    const heading = `In ${asked}/ (files of the project ${JSON.stringify(String(proj.folder.project.name))}${proj.folder.writable ? '' : ', which the user can view but not change'})`
    return { content: [{ type: 'text', text: lines.length ? `${heading}:\n${lines.join('\n')}` : `${heading}: empty.` }] }
  }

  let dir
  try {
    dir = atTop ? root : resolveWithinRoot(root, asked)
  } catch {
    return errorResult(OUTSIDE)
  }
  if (!fs.existsSync(dir)) return errorResult(`Folder not found: ${asked}. Use list_files with no path to see the top of your files.`)
  if (!fs.statSync(dir).isDirectory()) return errorResult(`${asked} is a file. Open it with read_file {"path": ${JSON.stringify(asked)}}.`)

  const sections = []
  if (atTop && conversationId && isWellFormedConversationId(conversationId)) {
    const chatDir = path.join(root, workspaceRelative(conversationId))
    if (fs.existsSync(chatDir)) {
      const chatLines = folderLines(root, chatDir, MAX_LIST_ENTRIES)
      if (chatLines.length) {
        sections.push(`This chat's files (read_file also opens these by name alone):\n${chatLines.join('\n')}`)
      }
    }
  }
  const lines = folderLines(root, dir, MAX_LIST_ENTRIES)
  const heading = atTop ? 'Your files' : `In ${asked}/`
  sections.push(lines.length ? `${heading}:\n${lines.join('\n')}` : `${heading}: empty.`)
  if (atTop) {
    const projects = projectLines(docCfg)
    if (projects.length) sections.push(`${PROJECTS_HEADING}:\n${projects.join('\n')}`)
  }
  return { content: [{ type: 'text', text: sections.join('\n\n') }] }
}

const PROJECTS_HEADING = 'The user\'s projects (files every member shares)'

/**
 * One line per project this caller reaches, as list_files shows them at the
 * top and under "project/": its folder path, its name, and what the caller
 * may do there. The chat's own project first (project-paths.mjs).
 */
function projectLines(docCfg) {
  let folders
  try {
    folders = projectFolders(docCfg.account, docCfg.ctx)
  } catch {
    return []
  }
  const lines = folders.slice(0, MAX_LIST_ENTRIES).map((f) =>
    `${PROJECT_PATH_PREFIX}/${f.name}/  (${JSON.stringify(String(f.project.name))}${f.current ? ', this chat\'s project' : ''}${f.writable ? '' : ', view only'})`)
  if (folders.length > lines.length) lines.push(`[Showing ${lines.length} of ${folders.length} projects]`)
  return lines
}

// ---------------------------------------------------------------------------
// Provider interface
// ---------------------------------------------------------------------------

export function toolDefs(cfg) {
  if (!cfg?.documents?.enabled) return []
  return [
    {
      name: 'create_document',
      description:
        'Create a new document, data file, or script and save it to your files on the Redstart server, where the user can download it. ' +
        'Arguments: title, content, format, and optionally filename. Give filename when the user named the file (e.g. "thanks.md"); otherwise the name comes from title. There is no path argument: it is saved at the top of your files. ' +
        'Read it back with read_file, which also extracts .docx and .pdf. ' +
        'For the prose formats (markdown, docx, pdf) format content with simple markdown: "# Heading", "## Subheading", "- bullet", blank lines between paragraphs, ' +
        'and markdown pipe tables ("| A | B |" then "| --- | --- |" then one line per row) which are rendered as real tables in .docx and .pdf. ' +
        `For every other format (${[...VERBATIM_FORMATS].join(', ')}) content is written to the file exactly as supplied: put the raw source or data in content, ` +
        'with no markdown fences, no title heading, and no explanation around it — the result has to be a valid file of that type on its own.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Document title — also used to name the file. Do not include a path or extension.' },
          content: { type: 'string', description: 'Full body of the file. For the prose formats, markdown text — include every row of any table here. For the source and data formats, the raw file contents, written out verbatim.' },
          format: { type: 'string', enum: FORMATS, description: `Output file format — one of: ${FORMATS.join(', ')}` },
          filename: { type: 'string', description: 'Optional: the file name to save under, such as "thanks.md" or "quote_discounted.csv". A name only, no folder; the extension follows format.' },
        },
        required: ['title', 'content', 'format'],
      },
    },
    {
      name: 'read_file',
      description: 'Read a file in your files on the Redstart server: any text file (notes, data, code, config), and .pdf, .docx and .xlsx, whose text it extracts (a spreadsheet comes back as one table per sheet). A file attached to this chat, or made in it, opens by its name alone. Long files come back in parts: follow the offset note at the end of a cut-off result. For a picture, use view_image.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'The file\'s path in your files, as list_files shows it (e.g. "brief.pdf" or "cases/intake-notes.docx"). A file attached to this chat can be given by its name alone. A project\'s shared file is under "project/<name>/".' },
          offset: { type: 'number', description: 'Character position to continue reading from (from a previous cut-off read)' },
        },
        required: ['path'],
      },
    },
    {
      name: 'list_files',
      // Until 2026-12-03 list_documents said the File System folder was a
      // different one (Ornith, 2026-11-18, listed here for a File System file
      // and gave up). There is one folder now (unified-files plan D1), and
      // one listing tool for it (Phase 2).
      description: 'List a folder of your files on the Redstart server, one level at a time: folders end in "/", files show their size. With no path it lists the top of your files, after this chat\'s attached files, and then the user\'s projects, whose shared files are under "project/<name>/". Pass a folder\'s path to look inside it.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional: the folder to list, as an earlier list_files showed it (e.g. "cases/" or "project/billing/"). Leave it out for the top.' },
        },
      },
    },
    {
      name: 'view_image',
      description: 'Look at an image (PNG, JPEG, WebP or GIF) in your files on the Redstart server or attached to this chat: a photo, a screenshot, a chart run_python made, a generated picture. The image is shown to you with the result, so you can describe it, read text in it, or check your own work. Only works when the loaded model can read images.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'The image\'s path in your files (e.g. "photos/receipt.jpg"). A file attached to this chat, or made in it, can be given by its name alone.' },
        },
        required: ['path'],
      },
    },
  ]
}

// Provider interface: callTool(name, args, cfg, ctx). `ctx.account` is the
// authenticated caller (null when auth is off).
//
// PER-ACCOUNT SCOPING. Everything below this point operates on `docCfg`, whose
// outputDir is swapped for the CALLER'S OWN folder inside the configured root:
//
//     <documents.outputDir>/user_files/<slug>-<id>/
//
// One substitution scopes create, read and list at once, because all three
// already route through docCfg.outputDir — including the [FILE:] marker's
// relative path, which /files/download resolves against the same per-account
// root on the other side.
//
// What this closes: list_documents (now list_files) used to enumerate every file in the
// shared root to every caller, and read_document (read_file) would then read any of them.
// Filenames are server-derived slugs (quarterly-report.md), so they were
// guessable even without the listing. Now another account's slug resolves
// inside YOUR folder, finds nothing, and 404s — no ownership check to forget.
//
// Files already sitting in the configured root are deliberately NOT visible.
// They are left exactly where they are (that folder is often the machine
// owner's real Documents directory, not a Redstart-managed one, so relocating
// them would be unacceptable), but serving them to every account is the hole
// this change exists to close. An admin who wants them reachable can move them
// into a specific account's folder.
export async function callTool(name, args, cfg, ctx) {
  if (!TOOL_NAMES.includes(name)) return null

  const configuredCfg = cfg?.documents
  if (!configuredCfg?.enabled || !configuredCfg?.outputDir) {
    return { isError: true, content: [{ type: 'text', text: 'Documents capability is not configured or enabled.' }] }
  }

  let docCfg
  try {
    docCfg = {
      ...configuredCfg,
      outputDir: resolveUserRoot(configuredCfg.outputDir, ctx?.account, { create: true }),
      // For project/<name>/ paths (project-paths.mjs): the configured root
      // that holds project_files/, and who is asking from which chat.
      documentsRoot: configuredCfg.outputDir,
      account: ctx?.account ?? null,
      ctx: ctx ?? null,
    }
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Could not open your files: ${err.message}` }] }
  }

  if (name === 'read_file') {
    try {
      return await readFile(docCfg, args, ctx?.conversationId)
    } catch (err) {
      const hint = /^Unsupported file type/.test(err.message) ? unsupportedTypeHint(args?.path) : ''
      return errorResult(`Failed to read file: ${err.message}${hint}`)
    }
  }
  if (name === 'view_image') {
    try {
      return await viewImage(docCfg, args, ctx?.conversationId)
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `Failed to open image: ${err.message}` }] }
    }
  }
  if (name === 'list_files') {
    try {
      return listFiles(docCfg, args, ctx?.conversationId)
    } catch (err) {
      return errorResult(`Failed to list files: ${err.message}`)
    }
  }

  let { title, content, format } = args || {}
  // A file name asked for alongside a title names the file (2026-11-18):
  // asked to save thanks.md, models titled the note "Thank-you note to
  // volunteers", got thank-you-note-to-volunteers.md, and told the user it was
  // thanks.md (5 runs). Read before the no-title branch below reuses it.
  const stem = title ? requestedStem(args?.filename ?? args?.fileName) : null

  // Models overwhelmingly want to name the output file, and reach for
  // filename/file_path/path to do it even though the schema says title. The
  // call is otherwise complete, so derive the title from the name rather than
  // rejecting it: strip the directory and extension, and let the extension
  // supply the format when none was given. The file still lands in the
  // configured folder under a server-derived name — no path is honored.
  if (!title) {
    const named = args?.filename ?? args?.fileName ?? args?.file_path ?? args?.path
    if (typeof named === 'string' && named.trim()) {
      const base = path.basename(named.trim())
      const ext = path.extname(base).slice(1).toLowerCase()
      const stem = ext ? base.slice(0, -(ext.length + 1)) : base
      title = stem.replace(/[_-]+/g, ' ').trim() || stem
      if (!format && ext) format = EXTENSION_FORMATS[ext] ?? ext
    }
  }
  // A title that already carries an extension — 'sum_of_odds.py' — is common
  // despite the schema saying not to, and slugify() maps every non-alphanumeric
  // to '-', so it would land as 'sum-of-odds-py.py'. Strip the extension so the
  // name comes out as the model meant it, and let it supply the format when
  // none was given (same rule as the filename branch above).
  //
  // Only extensions we RECOGNISE are stripped, which is what keeps this from
  // eating real title text: 'Q3 Report v1.2' has extname '.2', which is not a
  // known format, so it survives intact.
  if (typeof title === 'string') {
    const titleExt = path.extname(title).slice(1).toLowerCase()
    if (titleExt && EXTENSION_FORMATS[titleExt]) {
      title = title.slice(0, -(titleExt.length + 1))
      if (!format) format = EXTENSION_FORMATS[titleExt]
    }
  }

  // Models reach for the extension or the language name where the schema wants
  // a format — 'txt' for text, 'js' for javascript, 'PDF' for pdf. Normalize
  // before validating rather than bouncing an otherwise complete call, same
  // reasoning as the filename handling above. An unknown value is left alone so
  // it still fails below with the message that names the real formats.
  if (typeof format === 'string') {
    const normalized = format.trim().toLowerCase()
    format = FORMATS.includes(normalized) ? normalized : (EXTENSION_FORMATS[normalized] ?? normalized)
  }

  // Models frequently invent a file_path/filename argument for this tool. The
  // error a retry sees has to name the real arguments, or the model just
  // repeats the same malformed call.
  const USAGE = 'create_document takes: title (string), content (string), format (one of: ' +
    `${FORMATS.join(', ')}), and optionally filename (a name such as "thanks.md"; otherwise the name comes from title). There is no path argument.`
  if (!title || typeof title !== 'string') {
    return { isError: true, content: [{ type: 'text', text: `Missing required argument: title. ${USAGE}` }] }
  }
  if (!content || typeof content !== 'string') {
    return { isError: true, content: [{ type: 'text', text: `Missing required argument: content. ${USAGE}` }] }
  }
  if (!FORMATS.includes(format)) {
    return { isError: true, content: [{ type: 'text', text: `Invalid format. ${USAGE}` }] }
  }

  try {
    fs.mkdirSync(docCfg.outputDir, { recursive: true })
    const extension = FORMAT_EXTENSIONS[format]
    const outputPath = resolveOutputPath(docCfg.outputDir, title, extension, stem)

    if (VERBATIM_FORMATS.has(format)) {
      fs.writeFileSync(outputPath, stripCodeFence(content), 'utf8')
    } else if (format === 'markdown') {
      fs.writeFileSync(outputPath, `# ${title}\n\n${content}`, 'utf8')
    } else if (format === 'docx') {
      const buffer = await Packer.toBuffer(buildDocx(title, parseBlocks(content)))
      fs.writeFileSync(outputPath, buffer)
    } else {
      await writePdf(outputPath, title, parseBlocks(content))
    }

    // The [FILE: ...] marker is what the chat UI turns into a download button
    // (FILE_PATH_REGEX in chat-ui constants/agentic.ts). It must be the start of
    // its own line and carry the path RELATIVE to a served root — /files/download
    // resolves it against the documents folder. Without this line a created
    // document is unreachable from a browser client.
    const relativePath = path.relative(docCfg.outputDir, outputPath).split(path.sep).join('/')
    // The second sentence names the tool that reads the file back. Until
    // 2026-12-03 it also said the File System tools could not see it: they
    // had a folder of their own then (unified-files plan D1).
    return {
      content: [{
        type: 'text',
        text:
          `[FILE: ${relativePath}]\n` +
          // No absolute path. This text used to end "Document created:
          // <outputPath>", which gave every account's model the server's
          // folder layout and the owner's OS user name (seen in the agent
          // bench, 2026-11-11, run as a role-user account). The File System
          // provider strips the same thing from its results.
          `Created "${relativePath}" in your files. To read it back, use read_file ` +
          `with path "${relativePath}".`,
      },
      // Phase 2: the same file as an MCP resource link, which the chat UI
      // draws as a download chip. The [FILE:] line above stays for clients
      // that predate links; the UI de-duplicates the two by path.
      fileLink(relativePath, { bytes: fs.statSync(outputPath).size })],
    }
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Failed to create document: ${err.message}` }] }
  }
}
