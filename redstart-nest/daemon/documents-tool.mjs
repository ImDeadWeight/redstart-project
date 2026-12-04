'use strict'

// =============================================================================
// Redstart Nest — MCP Provider: Documents (create + read)
// =============================================================================
// One admin-configured folder (cfg.documents.outputDir), two directions:
//   - create_document writes a deliverable: rendered prose (.docx / .pdf /
//     .md) or a verbatim source or data file (.txt / .csv / .json / .html /
//     .py / .js / .ps1). The model supplies a title, never a path — the
//     filename is derived server-side.
//   - read_document / list_documents let the model read source material the
//     user drops into the same folder, extracted on-device with pure-JS
//     parsers (pdf-parse, mammoth, exceljs) — no network egress.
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
import ExcelJS from 'exceljs'
import { resolveWithinRoot } from './path-scope.mjs'
import { resolveUserRoot } from './user-scope.mjs'
import { fileLink } from './tool-result-links.mjs'
import { inspectImageFile, IMAGE_EXTENSIONS } from './image-info.mjs'
import { isWellFormedConversationId, workspaceRelative } from './conversation-workspace.mjs'
import { modelHasVision } from './linked-images.mjs'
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
const TOOL_NAMES = ['create_document', 'read_document', 'list_documents', 'view_image']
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
const READABLE_EXTENSIONS = [
  '.pdf', '.docx', '.xlsx',
  '.txt', '.md', '.csv', '.json', '.html',
  '.py', '.js', '.ps1', '.log',
  ...CODE_AND_CONFIG_EXTENSIONS,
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
// ExcelJS row.values is 1-based (index 0 is always empty); formula cells carry
// {formula, result} objects — the model wants the computed result.
function sheetToText(worksheet) {
  const lines = []
  let rows = 0
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    if (++rows > MAX_SHEET_ROWS) return
    const cells = row.values.slice(1).map((v) => {
      if (v === null || v === undefined) return ''
      if (typeof v === 'object') {
        if (v.result !== undefined) return String(v.result)      // formula cell
        if (v.text !== undefined) return String(v.text)          // rich text / hyperlink
        if (v instanceof Date) return v.toISOString().slice(0, 10)
        return JSON.stringify(v)
      }
      return String(v)
    })
    lines.push(cells.join(' | '))
  })
  if (rows > MAX_SHEET_ROWS) lines.push(`[Showing first ${MAX_SHEET_ROWS} of ${rows} rows]`)
  return lines.join('\n')
}

// Exported so the file explorer can offer previews through the same on-device
// extraction the model's read_document uses — .pdf/.docx/.xlsx are parsed
// locally, so a preview never sends anything off the machine.
export async function extractText(filePath) {
  const extension = path.extname(filePath).toLowerCase()

  if (PLAIN_TEXT_EXTENSIONS.has(extension)) {
    return fs.readFileSync(filePath, 'utf8')
  }
  if (extension === '.xlsx') {
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(filePath)
    const parts = []
    workbook.eachSheet((worksheet) => {
      parts.push(`=== Sheet: ${worksheet.name} ===\n${sheetToText(worksheet)}`)
    })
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
 * What to do instead when read_document cannot read a file's type (the
 * teaching pattern, shared/agent-core/teaching.mjs). The bench saw read_document
 * refused 103 times in 327 runs (scripts/agent-bench/lib/misuse.mjs), and the
 * usual next call was read_document on the same file again. An image has a
 * tool of its own in this same capability. Anything else is said plainly, so
 * the model stops retrying. Exported for the suite.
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
 * name. In the agent bench of 2026-11-11 read_document by bare name was the
 * most common tool error on both models: 9 of the 4B's 25 errors, in 7 of 24
 * tasks, although the attachment note spells the full path out. Two tasks
 * ended there, with the model telling the user the file was never attached.
 * So a path that is not in the documents folder is looked for in the
 * conversation's own workspace before it is reported missing.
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

/**
 * The "not found" result for read_document and view_image.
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
      `It is not in your documents folder or in this chat's files. If the user attached it to their message, ` +
      `its contents were given to you in that message: answer from there, and do not try to open it again. ` +
      'Otherwise use list_documents to see the files that exist.',
    )
  } else {
    lines.push('Use list_documents to see available files.')
  }
  return { isError: true, content: [{ type: 'text', text: lines.join(' ') }] }
}

async function readDocument(docCfg, args, conversationId) {
  const { path: docPath, offset } = args || {}
  if (!docPath || typeof docPath !== 'string') {
    return { isError: true, content: [{ type: 'text', text: 'Missing required argument: path' }] }
  }

  let filePath
  try {
    filePath = resolveWithinRoot(docCfg.outputDir, docPath)
  } catch {
    return { isError: true, content: [{ type: 'text', text: 'Path is outside the configured documents folder' }] }
  }
  // The documents folder wins: a path that exists there means what it always
  // meant.
  if (!isFile(filePath)) filePath = inConversationWorkspace(docCfg, docPath, conversationId)
  if (!filePath) return notFound(docPath, conversationId)
  if (fs.statSync(filePath).size > MAX_READ_FILE_BYTES) {
    return { isError: true, content: [{ type: 'text', text: `File is larger than the ${(MAX_READ_FILE_BYTES / 1048576).toFixed(0)} MB read limit` }] }
  }

  const text = (await extractText(filePath)).replace(/\r\n/g, '\n')
  const start = Math.max(0, Number.isFinite(+offset) ? Math.trunc(+offset) : 0)
  const slice = text.slice(start, start + MAX_READ_CHARS)

  let out = slice
  if (start > 0) out = `[...continuing from character ${start}]\n` + out
  if (start + MAX_READ_CHARS < text.length) {
    out += `\n\n[Truncated — showing characters ${start}–${start + slice.length} of ${text.length}. Call read_document again with offset=${start + slice.length} for more.]`
  }
  if (!out.trim()) out = '[Document contains no extractable text]'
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
  if (!imgPath || typeof imgPath !== 'string') {
    return { isError: true, content: [{ type: 'text', text: 'Missing required argument: path' }] }
  }
  let filePath
  try {
    filePath = resolveWithinRoot(docCfg.outputDir, imgPath)
  } catch {
    return { isError: true, content: [{ type: 'text', text: 'Path is outside the configured documents folder' }] }
  }
  if (!isFile(filePath)) filePath = inConversationWorkspace(docCfg, imgPath, conversationId)
  if (!filePath) return notFound(imgPath, conversationId)
  const info = inspectImageFile(filePath)
  if (!info.ok) return { isError: true, content: [{ type: 'text', text: `${imgPath}: ${info.reason}` }] }

  const relativePath = path.relative(docCfg.outputDir, filePath).split(path.sep).join('/')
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

function listDocuments(docCfg) {
  const root = path.resolve(docCfg.outputDir)
  const entries = []
  // Recursive walk of the configured folder only — readdirSync never follows
  // the tree outward, and reads of individual files re-check containment.
  const files = fs.readdirSync(root, { recursive: true, withFileTypes: false })
  for (const rel of files) {
    if (entries.length >= MAX_LIST_ENTRIES) break
    const full = path.join(root, String(rel))
    let stat
    try { stat = fs.statSync(full) } catch { continue }
    if (!stat.isFile()) continue
    if (!READABLE_EXTENSIONS.includes(path.extname(full).toLowerCase())) continue
    entries.push(`${String(rel).replace(/\\/g, '/')}  (${(stat.size / 1024).toFixed(1)} KB)`)
  }
  if (entries.length === 0) {
    return { content: [{ type: 'text', text: `No readable documents found (looking for ${READABLE_EXTENSIONS.join(', ')}).` }] }
  }
  let text = entries.join('\n')
  if (entries.length >= MAX_LIST_ENTRIES) text += `\n\n[Showing first ${MAX_LIST_ENTRIES} files]`
  return { content: [{ type: 'text', text }] }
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
        'Create a new document, data file, or script and save it to the local documents folder, where the user can download it. ' +
        'Arguments: title, content, format, and optionally filename. Give filename when the user named the file (e.g. "thanks.md"); otherwise the name comes from title. There is no path argument: the folder is fixed by the server. ' +
        'The documents folder is a SEPARATE store from the File System capability: read it back with read_document, not read_text_file, and do not expect list_directory to show it. ' +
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
      name: 'read_document',
      description: `Read a file in your documents folder on the Redstart server, or attached to this conversation: any text file (notes, data, code, config) plus .pdf, .docx and .xlsx — including anything create_document just wrote. This is a SEPARATE store from the File System capability, so use this rather than read_text_file for documents. Spreadsheets are rendered as one text table per sheet. Long documents are returned in chunks — follow the offset instructions at the end of a truncated result to read more.`,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the documents folder (e.g. "brief.pdf" or "cases/intake-notes.docx"). A file attached to this conversation can be given by its name alone.' },
          offset: { type: 'number', description: 'Character position to continue reading from (from a previous truncated read)' },
        },
        required: ['path'],
      },
    },
    {
      name: 'view_image',
      description: 'Look at an image (PNG, JPEG, WebP or GIF) in your documents folder on the Redstart server or attached to this conversation: a photo, a screenshot, a chart run_python made, a generated picture. The image is shown to you with the result, so you can describe it, read text in it, or check your own work. Only works when the loaded model can read images.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Image path relative to the documents folder (e.g. "photos/receipt.jpg"). A file attached to this conversation, or made in it, can be given by its name alone.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'list_documents',
      // The File System sentence (2026-11-18): asked to delete a file in the
      // File System folder, Ornith listed this folder twice, did not see it,
      // and gave up ("I don't have a tool to delete files"). read_document and
      // create_document already said the stores are separate; this one did not.
      description: `List the files in your documents folder on the Redstart server that read_document can read (text, code, data, .pdf, .docx, .xlsx), with sizes. This is not the File System folder: a file there does not show up here, and reading, writing, moving or deleting it takes the File System tools (list_directory, read_text_file, write_file, delete_file).`,
      inputSchema: { type: 'object', properties: {} },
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
// What this closes: list_documents used to enumerate every readable file in the
// shared root to every caller, and read_document would then read any of them.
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
    }
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Could not open your documents folder: ${err.message}` }] }
  }

  if (name === 'read_document') {
    try {
      return await readDocument(docCfg, args, ctx?.conversationId)
    } catch (err) {
      const hint = /^Unsupported file type/.test(err.message) ? unsupportedTypeHint(args?.path) : ''
      return { isError: true, content: [{ type: 'text', text: `Failed to read document: ${err.message}${hint}` }] }
    }
  }
  if (name === 'view_image') {
    try {
      return await viewImage(docCfg, args, ctx?.conversationId)
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `Failed to open image: ${err.message}` }] }
    }
  }
  if (name === 'list_documents') {
    try {
      return listDocuments(docCfg)
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: `Failed to list documents: ${err.message}` }] }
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
    // The middle line exists because the documents folder and the File System
    // capability are SEPARATE STORES with different roots, and nothing else in
    // the tool surface says so. A model that creates a document and then
    // reaches for read_text_file to check its work gets ENOENT, then burns
    // several calls listing both roots trying to work out where the file went.
    // Naming the right tool at the moment the file is created is what stops
    // that, so it is stated here rather than only in the tool descriptions.
    return {
      content: [{
        type: 'text',
        text:
          `[FILE: ${relativePath}]\n` +
          `Created "${relativePath}" in the documents folder. To read it back, use read_document ` +
          `with path "${relativePath}" — the File System tools (read_text_file, list_directory) ` +
          // No absolute path. This text used to end "Document created:
          // <outputPath>", which gave every account's model the server's
          // folder layout and the owner's OS user name (seen in the agent
          // bench, 2026-11-11, run as a role-user account). The File System
          // provider strips the same thing from its results.
          `use a different root and cannot see documents.`,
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
