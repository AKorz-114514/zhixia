import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  HeadingLevel,
  ImageRun,
  LineRuleType,
  Packer,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
  type IBorderOptions,
  type IParagraphOptions,
  type IRunOptions,
  type IStylesOptions
} from 'docx'
import type { Block, BlockData, NoteMetadata, NotePackageData, NoteStatus, SourceRecord } from '../types'
import { normalizeExportTemplate, type ExportTemplate } from './template'

export interface DocxExportOptions {
  title?: string
  includeSources?: boolean
  includeAnswers?: boolean
  /** Built-in layout template; defaults to `standard` for backward compatibility. */
  template?: ExportTemplate
}

/* ------------------------------------------------------------------ */
/* Layout constants                                                     */
/* ------------------------------------------------------------------ */

const PAGE_WIDTH_TWIPS = 11906 // A4: 210mm
const PAGE_HEIGHT_TWIPS = 16838 // A4: 297mm
const PAGE_MARGIN_TWIPS = 1440 // 2.54cm
const CONTENT_WIDTH_TWIPS = PAGE_WIDTH_TWIPS - PAGE_MARGIN_TWIPS * 2 // 9026
const MAX_IMAGE_WIDTH_PX = Math.floor((CONTENT_WIDTH_TWIPS / 1440) * 96) // ~601px, ~16cm at 96dpi
const MAX_IMAGE_HEIGHT_PX = 800
const DEFAULT_IMAGE_WIDTH_PX = 520
const DEFAULT_IMAGE_HEIGHT_PX = 320

const BODY_FONT = '宋体'
const HEADING_FONT = '微软雅黑'
const MONO_FONT = 'Consolas'
const LATIN_FONT = 'Calibri'

const TEXT_COLOR = '1F2328'
const MUTED_COLOR = '595959'

const STATUS_LABELS: Record<NoteStatus, string> = {
  unorganized: '未整理',
  ai_draft: 'AI 草稿',
  needs_review: '待复核',
  approved: '已通过'
}

const CALLOUT_TONES: Record<'info' | 'warning' | 'success', { fill: string; bar: string; label: string }> = {
  info: { fill: 'EBF4FF', bar: '2B6CB0', label: '提示' },
  warning: { fill: 'FFF6E5', bar: 'C05621', label: '注意' },
  success: { fill: 'EAF7EF', bar: '2F855A', label: '要点' }
}

/* ------------------------------------------------------------------ */
/* Template themes                                                      */
/* ------------------------------------------------------------------ */

interface DocxTheme {
  template: ExportTemplate
  margins: { top: number; bottom: number; left: number; right: number }
  contentWidth: number
  bodySize: number
  bodyLine: number
  paragraphAfter: number
  paragraphLine: number
  paragraphFirstLine: number
  listLine: number
  listAfter: number
  cellSize: number
  cellLine: number
  cellMargins: { top: number; bottom: number; left: number; right: number }
  titleSize: number
  titleLine: number
  metaSize: number
  headingSizes: readonly [number, number, number, number]
  headingColors: readonly [string, string, string, string]
  headingSpacing: readonly [
    { before: number; after: number; line: number },
    { before: number; after: number; line: number },
    { before: number; after: number; line: number },
    { before: number; after: number; line: number }
  ]
  captionSize: number
  codeSize: number
  compactSources: boolean
  sourceSize: number
  sourceLine: number
  sourceBefore: number
  /** Extra shading for answers/analyses of quiz blocks (used by all but `standard`). */
  answerFill: string
  answerBorder: string
  questionFill: string
  summaryFill: string
  summaryBorder: string
}

const DOCX_THEMES: Record<ExportTemplate, DocxTheme> = {
  standard: {
    template: 'standard',
    margins: { top: PAGE_MARGIN_TWIPS, bottom: PAGE_MARGIN_TWIPS, left: PAGE_MARGIN_TWIPS, right: PAGE_MARGIN_TWIPS },
    contentWidth: CONTENT_WIDTH_TWIPS,
    bodySize: 21,
    bodyLine: 360,
    paragraphAfter: 120,
    paragraphLine: 360,
    paragraphFirstLine: 420,
    listLine: 320,
    listAfter: 40,
    cellSize: 19,
    cellLine: 280,
    cellMargins: { top: 60, bottom: 60, left: 100, right: 100 },
    titleSize: 40,
    titleLine: 480,
    metaSize: 18,
    headingSizes: [32, 28, 24, 22],
    headingColors: ['1F3864', '1F4E79', '2E5C8A', '374151'],
    headingSpacing: [
      { before: 360, after: 160, line: 400 },
      { before: 280, after: 120, line: 380 },
      { before: 220, after: 100, line: 360 },
      { before: 180, after: 80, line: 340 }
    ],
    captionSize: 18,
    codeSize: 18,
    compactSources: false,
    sourceSize: 19,
    sourceLine: 280,
    sourceBefore: 0,
    answerFill: '',
    answerBorder: '',
    questionFill: '',
    summaryFill: 'F2F6FB',
    summaryBorder: '5B9BD5'
  },
  study: {
    template: 'study',
    margins: { top: 1440, bottom: 1440, left: 1440, right: 1440 },
    contentWidth: CONTENT_WIDTH_TWIPS,
    bodySize: 22,
    bodyLine: 440,
    paragraphAfter: 160,
    paragraphLine: 440,
    paragraphFirstLine: 440,
    listLine: 400,
    listAfter: 80,
    cellSize: 20,
    cellLine: 320,
    cellMargins: { top: 80, bottom: 80, left: 120, right: 120 },
    titleSize: 44,
    titleLine: 520,
    metaSize: 18,
    headingSizes: [34, 30, 25, 22],
    headingColors: ['0E6F73', '14666A', '1F5F5F', '2F4F4F'],
    headingSpacing: [
      { before: 440, after: 200, line: 460 },
      { before: 340, after: 140, line: 420 },
      { before: 260, after: 120, line: 400 },
      { before: 220, after: 100, line: 380 }
    ],
    captionSize: 18,
    codeSize: 18,
    compactSources: true,
    sourceSize: 17,
    sourceLine: 260,
    sourceBefore: 0,
    answerFill: '',
    answerBorder: '',
    questionFill: 'F2F8F7',
    summaryFill: 'F6F1E8',
    summaryBorder: 'B88945'
  },
  exam: {
    template: 'exam',
    margins: { top: 1024, bottom: 1024, left: 1134, right: 1134 },
    contentWidth: PAGE_WIDTH_TWIPS - 1134 * 2,
    bodySize: 19,
    bodyLine: 300,
    paragraphAfter: 60,
    paragraphLine: 300,
    paragraphFirstLine: 360,
    listLine: 280,
    listAfter: 20,
    cellSize: 17,
    cellLine: 240,
    cellMargins: { top: 30, bottom: 30, left: 70, right: 70 },
    titleSize: 34,
    titleLine: 420,
    metaSize: 16,
    headingSizes: [28, 25, 22, 20],
    headingColors: ['1F3864', '1F4E79', '2B4C6F', '374151'],
    headingSpacing: [
      { before: 240, after: 100, line: 320 },
      { before: 200, after: 80, line: 300 },
      { before: 160, after: 60, line: 280 },
      { before: 140, after: 60, line: 280 }
    ],
    captionSize: 16,
    codeSize: 16,
    compactSources: true,
    sourceSize: 17,
    sourceLine: 240,
    sourceBefore: 0,
    answerFill: 'EAF7EF',
    answerBorder: '2F855A',
    questionFill: 'F7F9FC',
    summaryFill: 'F2F6FB',
    summaryBorder: '5B9BD5'
  }
}

/* ------------------------------------------------------------------ */
/* Small pure helpers                                                   */
/* ------------------------------------------------------------------ */

/** Remove characters that are illegal in WordprocessingML XML (keep \t and \n). */
function sanitize(value: string | undefined | null): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
}

function font(eastAsia: string): { ascii: string; hAnsi: string; eastAsia: string; cs: string } {
  return { ascii: LATIN_FONT, hAnsi: LATIN_FONT, eastAsia, cs: LATIN_FONT }
}

function borderLine(color: string, size = 4, space = 4): IBorderOptions {
  return { style: BorderStyle.SINGLE, size, color, space }
}

function firstNonEmpty(values: Array<string | undefined | null>): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

/**
 * Build runs for plain text, converting every newline into an explicit line
 * break (`TextRun.break`). docx does not translate "\n" inside `text` itself.
 */
function textRuns(value: string | undefined, style: IRunOptions = {}, prefix?: string): TextRun[] {
  const parts = sanitize(value).split('\n')
  return parts.map((line, index) => {
    const runStyle: IRunOptions = { ...style, ...(index > 0 ? { break: 1 } : {}) }
    return new TextRun({ ...runStyle, text: index === 0 && prefix ? `${prefix}${line}` : line })
  })
}

function textParagraph(
  value: string | undefined,
  options: IParagraphOptions = {},
  style: IRunOptions = {},
  prefix?: string
): Paragraph {
  return new Paragraph({ ...options, children: textRuns(value, style, prefix) })
}

function captionParagraph(text: string, keepNext: boolean, center: boolean, theme: DocxTheme): Paragraph {
  return new Paragraph({
    alignment: center ? AlignmentType.CENTER : AlignmentType.LEFT,
    keepNext,
    spacing: { before: 40, after: 80, line: 280, lineRule: LineRuleType.AUTO },
    style: 'Caption',
    children: textRuns(text, { size: theme.captionSize, italics: true, color: MUTED_COLOR })
  })
}

function placeholderParagraph(text: string, theme: DocxTheme): Paragraph {
  return textParagraph(
    text,
    {
      alignment: AlignmentType.CENTER,
      spacing: { before: 120, after: 80, line: theme.bodyLine, lineRule: LineRuleType.AUTO },
      indent: { left: 240, right: 240 },
      shading: { type: ShadingType.CLEAR, fill: 'F3F4F6', color: 'auto' },
      border: {
        top: borderLine('D1D5DB'),
        bottom: borderLine('D1D5DB'),
        left: borderLine('D1D5DB'),
        right: borderLine('D1D5DB')
      }
    },
    { size: theme.bodySize > 20 ? 20 : 18, color: '6B7280' }
  )
}

/* ------------------------------------------------------------------ */
/* Image helpers                                                        */
/* ------------------------------------------------------------------ */

function readUint32BE(data: Uint8Array, offset: number): number {
  return ((data[offset]! << 24) | (data[offset + 1]! << 16) | (data[offset + 2]! << 8) | data[offset + 3]!) >>> 0
}

function readAscii(data: Uint8Array, offset: number, length: number): string {
  let out = ''
  for (let i = 0; i < length; i++) {
    if (offset + i >= data.length) return out
    out += String.fromCharCode(data[offset + i]!)
  }
  return out
}

function isPng(data: Uint8Array): boolean {
  return (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  )
}

function isJpeg(data: Uint8Array): boolean {
  return data.length >= 2 && data[0] === 0xff && data[1] === 0xd8
}

function isWebp(data: Uint8Array): boolean {
  return data.length >= 12 && readAscii(data, 0, 4) === 'RIFF' && readAscii(data, 8, 4) === 'WEBP'
}

type ImageKind = 'png' | 'jpeg' | 'webp'

function sniffKind(data: Uint8Array): ImageKind | null {
  if (isPng(data)) return 'png'
  if (isJpeg(data)) return 'jpeg'
  if (isWebp(data)) return 'webp'
  return null
}

function normalizeMime(mime: string | undefined | null): ImageKind | null {
  const value = (mime ?? '').toLowerCase().trim()
  if (value === 'image/png' || value === 'png') return 'png'
  if (value === 'image/jpeg' || value === 'image/jpg' || value === 'image/pjpeg' || value === 'jpg' || value === 'jpeg') {
    return 'jpeg'
  }
  if (value === 'image/webp' || value === 'webp') return 'webp'
  return null
}

/** Scan JPEG marker segments for a Start-Of-Frame (SOF) marker and read its dimensions. */
function jpegDimensions(data: Uint8Array): { width: number; height: number } | null {
  if (!isJpeg(data)) return null
  let offset = 2
  while (offset + 3 < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1
      continue
    }
    let marker = data[offset + 1]!
    while (marker === 0xff && offset + 2 < data.length) {
      offset += 1
      marker = data[offset + 1]!
    }
    // Standalone markers without a length field.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xd9 || marker === 0xda) break // EOI or start of scan: no SOF ahead
    if (offset + 4 > data.length) break
    const length = (data[offset + 2]! << 8) | data[offset + 3]!
    if (length < 2) break
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (offset + 9 > data.length) return null
      const height = (data[offset + 5]! << 8) | data[offset + 6]!
      const width = (data[offset + 7]! << 8) | data[offset + 8]!
      return width > 0 && height > 0 ? { width, height } : null
    }
    offset += 2 + length
  }
  return null
}

/**
 * Read pixel dimensions from PNG (IHDR) or JPEG (SOF) headers.
 * Returns null for unsupported formats or truncated/corrupt data.
 */
export function imageDimensions(data: Uint8Array, mime?: string): { width: number; height: number } | null {
  if (!(data instanceof Uint8Array) || data.length === 0) return null
  const kind = normalizeMime(mime) ?? sniffKind(data)
  if (kind === 'png') {
    if (!isPng(data) || data.length < 24) return null
    if (readAscii(data, 12, 4) !== 'IHDR') return null
    const width = readUint32BE(data, 16)
    const height = readUint32BE(data, 20)
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (kind === 'jpeg') return jpegDimensions(data)
  return null
}

function fitImageSize(dimensions: { width: number; height: number } | null): { width: number; height: number } {
  if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) {
    return { width: DEFAULT_IMAGE_WIDTH_PX, height: DEFAULT_IMAGE_HEIGHT_PX }
  }
  const scale = Math.min(1, MAX_IMAGE_WIDTH_PX / dimensions.width, MAX_IMAGE_HEIGHT_PX / dimensions.height)
  return {
    width: Math.max(1, Math.round(dimensions.width * scale)),
    height: Math.max(1, Math.round(dimensions.height * scale))
  }
}

function lookupAsset(assets: Record<string, Uint8Array> | undefined, assetPath: string | undefined): Uint8Array | undefined {
  if (!assetPath || !assets) return undefined
  const normalized = assetPath.replace(/\\/g, '/').replace(/^\.\//, '')
  const candidates = [assetPath, normalized, normalized.replace(/^\//, '')]
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(assets, key)) {
      const value = assets[key]
      if (value instanceof Uint8Array && value.length > 0) return value
    }
  }
  return undefined
}

/* ------------------------------------------------------------------ */
/* Block renderers                                                      */
/* ------------------------------------------------------------------ */

const HEADING_LEVELS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4
] as const

function renderHeading(data: BlockData): Paragraph[] {
  const text = data.text ?? ''
  if (!text.trim()) return []
  const rawLevel = typeof data.level === 'number' && Number.isFinite(data.level) ? Math.round(data.level) : 1
  const index = Math.min(4, Math.max(1, rawLevel)) - 1
  return [new Paragraph({ heading: HEADING_LEVELS[index] ?? HeadingLevel.HEADING_1, children: textRuns(text) })]
}

function renderParagraph(data: BlockData, theme: DocxTheme): Paragraph[] {
  return [
    textParagraph(data.text, {
      spacing: { before: 60, after: theme.paragraphAfter, line: theme.paragraphLine, lineRule: LineRuleType.AUTO },
      indent: { firstLine: theme.paragraphFirstLine }
    })
  ]
}

function renderList(data: BlockData, theme: DocxTheme): Paragraph[] {
  const items = Array.isArray(data.items) ? data.items : []
  if (items.length === 0) {
    return data.text?.trim()
      ? [
          textParagraph(data.text, {
            spacing: { before: 60, after: theme.paragraphAfter, line: theme.paragraphLine, lineRule: LineRuleType.AUTO }
          })
        ]
      : []
  }
  return items.map((item, index) => {
    const prefix = data.ordered ? `${index + 1}. ` : '• '
    return textParagraph(
      item,
      {
        indent: { left: 420, hanging: 240 },
        spacing: { before: 0, after: theme.listAfter, line: theme.listLine, lineRule: LineRuleType.AUTO }
      },
      {},
      prefix
    )
  })
}

function cellParagraph(text: string, bold: boolean, theme: DocxTheme): Paragraph {
  return textParagraph(
    text,
    { spacing: { before: 20, after: 20, line: theme.cellLine, lineRule: LineRuleType.AUTO } },
    bold ? { bold: true, color: '1F3864', size: theme.cellSize } : { size: theme.cellSize }
  )
}

function renderTable(block: Block, theme: DocxTheme): (Paragraph | Table)[] {
  const data = block.data
  const header = Array.isArray(data.header) ? data.header : []
  const rawRows = Array.isArray(data.rows) ? data.rows : []
  const bodyRows = rawRows.map(row => (Array.isArray(row) ? row : []))

  const columns = Math.max(
    header.length,
    bodyRows.reduce((max, row) => Math.max(max, row.length), 0)
  )
  if (columns === 0) return []

  // Pad irregular rows so every row has exactly `columns` cells.
  const normalizedHeader = header.map(cell => (cell == null ? '' : String(cell)))
  const normalizedBody = bodyRows.map(row => {
    const cells = row.map(cell => (cell == null ? '' : String(cell)))
    while (cells.length < columns) cells.push('')
    return cells
  })
  if (normalizedHeader.length > 0) {
    while (normalizedHeader.length < columns) normalizedHeader.push('')
  }

  const baseWidth = Math.floor(theme.contentWidth / columns)
  const remainder = theme.contentWidth - baseWidth * columns
  const columnWidths = Array.from({ length: columns }, (_, i) => baseWidth + (i < remainder ? 1 : 0))

  const borders = {
    top: borderLine('A6A6A6'),
    bottom: borderLine('A6A6A6'),
    left: borderLine('A6A6A6'),
    right: borderLine('A6A6A6'),
    insideHorizontal: borderLine('BFBFBF'),
    insideVertical: borderLine('BFBFBF')
  }
  const cellMargins = theme.cellMargins

  const rows: TableRow[] = []
  if (normalizedHeader.length > 0) {
    rows.push(
      new TableRow({
        tableHeader: true,
        cantSplit: true,
        children: columnWidths.map((width, i) =>
          new TableCell({
            width: { size: width, type: WidthType.DXA },
            shading: { type: ShadingType.CLEAR, fill: 'E8EEF7', color: 'auto' },
            verticalAlign: VerticalAlign.CENTER,
            margins: cellMargins,
            children: [cellParagraph(normalizedHeader[i] ?? '', true, theme)]
          })
        )
      })
    )
  }
  for (const row of normalizedBody) {
    rows.push(
      new TableRow({
        cantSplit: true,
        children: columnWidths.map((width, i) =>
          new TableCell({
            width: { size: width, type: WidthType.DXA },
            verticalAlign: VerticalAlign.CENTER,
            margins: cellMargins,
            children: [cellParagraph(row[i] ?? '', false, theme)]
          })
        )
      })
    )
  }

  const table = new Table({
    rows,
    width: { size: theme.contentWidth, type: WidthType.DXA },
    columnWidths,
    borders
  })

  const out: (Paragraph | Table)[] = []
  const caption = data.caption?.trim()
  if (caption) out.push(captionParagraph(caption, true, false, theme))
  out.push(table)
  return out
}

function renderFormula(data: BlockData, theme: DocxTheme): (Paragraph | Table)[] {
  const latex = data.latex ?? data.text ?? ''
  const caption = data.caption?.trim()
  if (!latex.trim() && !caption) return []
  const out: (Paragraph | Table)[] = []
  if (caption) out.push(captionParagraph(caption, true, true, theme))
  if (latex.trim()) {
    out.push(
      textParagraph(
        latex,
        {
          alignment: AlignmentType.CENTER,
          spacing: { before: 80, after: 140, line: 320, lineRule: LineRuleType.AUTO },
          shading: { type: ShadingType.CLEAR, fill: 'F5F5F5', color: 'auto' },
          border: {
            top: borderLine('E0E0E0'),
            bottom: borderLine('E0E0E0'),
            left: borderLine('E0E0E0'),
            right: borderLine('E0E0E0')
          }
        },
        { font: font(MONO_FONT), size: Math.max(18, theme.bodySize - 1), color: '1F2937' }
      )
    )
  }
  return out
}

function renderImage(block: Block, pkg: NotePackageData, theme: DocxTheme): (Paragraph | Table)[] {
  const data = block.data
  const explicitAlt = data.alt?.trim() ?? ''
  const caption = data.caption?.trim() ?? ''
  const alt = sanitize(explicitAlt || caption || '图片')
  const assetPath = data.assetPath
  const asset = lookupAsset(pkg.assets, assetPath)

  const out: (Paragraph | Table)[] = []
  let imageParagraph: Paragraph

  if (!asset) {
    imageParagraph = placeholderParagraph(
      `[图片无法显示] ${alt}${assetPath ? `（资源文件缺失：${assetPath}）` : '（资源文件缺失）'}`,
      theme
    )
  } else {
    const kind = sniffKind(asset)
    if (kind === 'png' || kind === 'jpeg') {
      // docx 9.18 supports PNG/JPEG embedding. Header dimensions may be unreadable
      // (e.g. truncated exotic files): fall back to the default 520x320 display size
      // rather than refusing to embed an otherwise recognizable image.
      const size = fitImageSize(imageDimensions(asset, kind))
      imageParagraph = new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 100, after: 60 },
        children: [
          new ImageRun({
            type: kind === 'png' ? 'png' : 'jpg',
            data: Buffer.from(asset),
            transformation: { width: size.width, height: size.height },
            altText: { name: alt.slice(0, 120) || 'image', title: alt, description: alt }
          })
        ]
      })
    } else if (kind === 'webp') {
      imageParagraph = placeholderParagraph(`[图片无法显示] ${alt}（WebP 图片暂不支持嵌入）`, theme)
    } else {
      imageParagraph = placeholderParagraph(`[图片无法显示] ${alt}（图片格式不受支持或数据已损坏）`, theme)
    }
  }

  out.push(imageParagraph)
  if (caption) out.push(captionParagraph(caption, false, true, theme))
  return out
}

function renderQuote(data: BlockData, theme: DocxTheme): Paragraph[] {
  const label = data.title?.trim() ?? ''
  const text = data.text ?? ''
  if (!text.trim() && !label) return []
  return [
    textParagraph(
      text,
      {
        spacing: { before: 100, after: theme.paragraphAfter, line: theme.bodyLine, lineRule: LineRuleType.AUTO },
        indent: { left: 360, right: 240 },
        shading: { type: ShadingType.CLEAR, fill: 'F7FAFC', color: 'auto' },
        border: { left: borderLine('A0AEC0', 18, 8) }
      },
      { italics: true, color: '4A5568' },
      label ? `${label}：` : undefined
    )
  ]
}

function renderCallout(data: BlockData, theme: DocxTheme): Paragraph[] {
  const text = data.text ?? ''
  const title = data.title?.trim() ?? ''
  if (!text.trim() && !title) return []
  const toneKey = data.tone === 'warning' || data.tone === 'success' ? data.tone : 'info'
  const tone = CALLOUT_TONES[toneKey]
  const label = title || tone.label
  return [
    new Paragraph({
      spacing: { before: 120, after: theme.paragraphAfter + 20, line: theme.bodyLine, lineRule: LineRuleType.AUTO },
      indent: { left: 200, right: 120 },
      shading: { type: ShadingType.CLEAR, fill: tone.fill, color: 'auto' },
      border: {
        top: borderLine(tone.fill),
        bottom: borderLine(tone.fill),
        right: borderLine(tone.fill),
        left: borderLine(tone.bar, 24, 8)
      },
      children: [
        new TextRun({ text: `${label}：`, bold: true, color: tone.bar }),
        ...textRuns(text, { color: '2D3748' })
      ]
    })
  ]
}

function renderCode(data: BlockData, theme: DocxTheme): (Paragraph | Table)[] {
  const code = data.text ?? ''
  const caption = data.caption?.trim()
  if (!code.trim() && !caption) return []
  const out: (Paragraph | Table)[] = []
  if (caption) out.push(captionParagraph(caption, true, false, theme))
  if (code.trim()) {
    out.push(
      new Paragraph({
        style: 'CodeBlock',
        spacing: { before: 60, after: 160, line: 260, lineRule: LineRuleType.AUTO },
        shading: { type: ShadingType.CLEAR, fill: 'F6F8FA', color: 'auto' },
        border: {
          top: borderLine('D0D7DE'),
          bottom: borderLine('D0D7DE'),
          left: borderLine('D0D7DE'),
          right: borderLine('D0D7DE')
        },
        children: textRuns(code, { font: font(MONO_FONT), size: theme.codeSize, color: '24292F' })
      })
    )
  }
  return out
}

function optionLabel(index: number): string {
  let n = index
  let label = ''
  do {
    label = String.fromCharCode(65 + (n % 26)) + label
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return label
}

function labeledRuns(label: string, text: string, labelStyle: IRunOptions, textStyle: IRunOptions = {}): TextRun[] {
  return [
    new TextRun({ ...labelStyle, text: `${label}：` }),
    ...textRuns(text, textStyle)
  ]
}

function renderQuestion(data: BlockData, includeAnswers: boolean, theme: DocxTheme): Paragraph[] {
  const out: Paragraph[] = []
  const boxedAnswers = theme.answerFill !== ''
  const title = data.title?.trim()
  if (title) {
    out.push(
      textParagraph(
        data.title,
        {
          spacing: { before: theme.template === 'exam' ? 160 : 180, after: theme.template === 'exam' ? 60 : 80, line: theme.bodyLine, lineRule: LineRuleType.AUTO },
          keepNext: true
        },
        { bold: true, color: theme.headingColors[1], size: theme.template === 'exam' ? 21 : 22 }
      )
    )
  }

  const stem = data.stem ?? data.text ?? ''
  if (stem.trim()) {
    out.push(
      textParagraph(stem, {
        spacing: { before: 60, after: theme.template === 'exam' ? 60 : 80, line: theme.bodyLine, lineRule: LineRuleType.AUTO },
        indent: { left: 0 }
      })
    )
  }

  const options = Array.isArray(data.options) ? data.options : []
  options.forEach((option, index) => {
    out.push(
      textParagraph(
        option,
        {
          indent: { left: 420 },
          spacing: { before: 0, after: theme.template === 'exam' ? 20 : 40, line: theme.template === 'exam' ? 280 : 320, lineRule: LineRuleType.AUTO }
        },
        {},
        `${optionLabel(index)}. `
      )
    )
  })

  if (includeAnswers) {
    if (data.answer?.trim()) {
      out.push(
        new Paragraph({
          spacing: { before: boxedAnswers ? 60 : 80, after: boxedAnswers ? 30 : 40, line: theme.template === 'exam' ? 280 : 320, lineRule: LineRuleType.AUTO },
          indent: boxedAnswers ? { left: 140, right: 80 } : { left: 0 },
          ...(boxedAnswers
            ? {
                shading: { type: ShadingType.CLEAR, fill: theme.answerFill, color: 'auto' },
                border: { left: borderLine(theme.answerBorder, 18, 6) }
              }
            : {}),
          children: labeledRuns('答案', data.answer, { bold: true, color: '2F855A' }, { color: '22543D' })
        })
      )
    }
    if (data.analysis?.trim()) {
      out.push(
        new Paragraph({
          spacing: { before: 40, after: boxedAnswers ? 80 : 100, line: theme.template === 'exam' ? 280 : 320, lineRule: LineRuleType.AUTO },
          indent: boxedAnswers ? { left: 140, right: 80 } : { left: 0 },
          ...(boxedAnswers
            ? {
                shading: { type: ShadingType.CLEAR, fill: theme.questionFill, color: 'auto' },
                border: { left: borderLine('2B6CB0', 18, 6) }
              }
            : {}),
          children: labeledRuns('解析', data.analysis, { bold: true, color: '2B6CB0' }, { color: '2D3748' })
        })
      )
    }
  }

  return out
}

function renderDivider(): Paragraph[] {
  return [
    new Paragraph({
      spacing: { before: 80, after: 160 },
      border: { bottom: borderLine('BFBFBF', 6, 1) },
      children: []
    })
  ]
}

function renderBlock(block: Block, pkg: NotePackageData, includeAnswers: boolean, theme: DocxTheme): (Paragraph | Table)[] {
  const data: BlockData = block.data ?? {}
  switch (block.type) {
    case 'heading':
      return renderHeading(data)
    case 'paragraph':
      return renderParagraph(data, theme)
    case 'list':
      return renderList(data, theme)
    case 'table':
      return renderTable(block, theme)
    case 'formula':
      return renderFormula(data, theme)
    case 'image':
      return renderImage(block, pkg, theme)
    case 'quote':
      return renderQuote(data, theme)
    case 'callout':
      return renderCallout(data, theme)
    case 'code':
      return renderCode(data, theme)
    case 'question':
      return renderQuestion(data, includeAnswers, theme)
    case 'divider':
      return renderDivider()
    default:
      return data.text?.trim()
        ? [
            textParagraph(data.text, {
              spacing: { before: 60, after: theme.paragraphAfter, line: theme.paragraphLine, lineRule: LineRuleType.AUTO }
            })
          ]
        : []
  }
}

/* ------------------------------------------------------------------ */
/* Summary, sources, footer                                              */
/* ------------------------------------------------------------------ */

function formatRating(value: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return `${value}/5`
}

function buildMetadataLine(metadata: NoteMetadata): string {
  const parts: string[] = []
  const subjects = Array.isArray(metadata.subjects) ? metadata.subjects.filter(item => item && item.trim()) : []
  const tags = Array.isArray(metadata.tags) ? metadata.tags.filter(item => item && item.trim()) : []
  if (subjects.length > 0) parts.push(`学科：${subjects.join('、')}`)
  if (tags.length > 0) parts.push(`标签：${tags.join('、')}`)
  parts.push(`重要度：${formatRating(metadata.importance)}`)
  parts.push(`难度：${formatRating(metadata.difficulty)}`)
  const status = metadata.status ? STATUS_LABELS[metadata.status] ?? metadata.status : '未整理'
  parts.push(`状态：${status}`)
  return parts.join(' · ')
}

function summaryParagraphs(summary: string | undefined, theme: DocxTheme): (Paragraph | Table)[] {
  const text = summary?.trim()
  if (!text) return []
  return [
    new Paragraph({
      spacing: {
        before: theme.template === 'study' ? 300 : 240,
        after: 80,
        line: Math.max(320, theme.bodyLine - 20),
        lineRule: LineRuleType.AUTO
      },
      keepNext: true,
      children: [
        new TextRun({
          text: '摘要',
          bold: true,
          size: Math.max(22, theme.bodySize + 3),
          color: theme.headingColors[1],
          font: font(HEADING_FONT)
        })
      ]
    }),
    new Paragraph({
      spacing: {
        before: 0,
        after: theme.template === 'study' ? 240 : theme.template === 'exam' ? 160 : 200,
        line: Math.max(300, theme.bodyLine - 20),
        lineRule: LineRuleType.AUTO
      },
      indent: theme.template === 'exam' ? { left: 120, right: 80 } : { left: 160, right: 120 },
      shading: { type: ShadingType.CLEAR, fill: theme.summaryFill, color: 'auto' },
      border: { left: borderLine(theme.summaryBorder, 18, 6) },
      children: textRuns(summary, { color: '333F50', size: theme.bodySize })
    })
  ]
}

function sourceMetaLine(label: string, value: string, theme: DocxTheme): Paragraph {
  return new Paragraph({
    indent: { left: 240 },
    spacing: {
      before: 0,
      after: theme.compactSources ? 10 : 20,
      line: theme.sourceLine,
      lineRule: LineRuleType.AUTO
    },
    children: [
      new TextRun({ text: `${label}：`, bold: true, size: theme.sourceSize, color: '404040' }),
      ...textRuns(value, { size: theme.sourceSize, color: MUTED_COLOR })
    ]
  })
}

function renderSources(sources: readonly SourceRecord[], theme: DocxTheme): (Paragraph | Table)[] {
  const list = Array.isArray(sources) ? sources : []
  if (list.length === 0) return []
  const out: (Paragraph | Table)[] = [
    new Paragraph({ heading: HeadingLevel.HEADING_1, children: textRuns('参考来源') })
  ]
  list.forEach((source, index) => {
    const title = sanitize(source.title?.trim() || source.uri?.trim() || source.id || `来源 ${index + 1}`)
    out.push(
      new Paragraph({
        spacing: {
          before: theme.compactSources ? 80 : 120,
          after: theme.compactSources ? 10 : 20,
          line: theme.sourceLine + (theme.compactSources ? 0 : 20),
          lineRule: LineRuleType.AUTO
        },
        keepNext: true,
        children: [
          new TextRun({ text: `${index + 1}. `, bold: true, color: theme.headingColors[0], size: theme.sourceSize + 2 }),
          new TextRun({ text: title, bold: true, color: theme.headingColors[0], size: theme.sourceSize + 2 })
        ]
      })
    )
    out.push(sourceMetaLine('链接', source.uri?.trim() || '无', theme))
    out.push(sourceMetaLine('类型', source.kind || '未知', theme))
    out.push(sourceMetaLine('获取时间', source.retrievedAt?.trim() || '未知', theme))
    out.push(sourceMetaLine('快照', source.snapshot?.trim() || '无', theme))
  })
  return out
}

function buildFooter(): Footer {
  return new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 0, after: 0 },
        children: [
          new TextRun({ text: '第 ', size: 18, color: '8C8C8C' }),
          new TextRun({ children: [PageNumber.CURRENT], size: 18, color: '595959' }),
          new TextRun({ text: ' 页 / 共 ', size: 18, color: '8C8C8C' }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 18, color: '595959' }),
          new TextRun({ text: ' 页', size: 18, color: '8C8C8C' })
        ]
      })
    ]
  })
}

/* ------------------------------------------------------------------ */
/* Document styles                                                       */
/* ------------------------------------------------------------------ */

function headingStyle(theme: DocxTheme, index: 0 | 1 | 2 | 3) {
  const spacing = theme.headingSpacing[index]
  return {
    run: { font: font(HEADING_FONT), size: theme.headingSizes[index], bold: true, color: theme.headingColors[index] },
    paragraph: {
      spacing: { before: spacing.before, after: spacing.after, line: spacing.line, lineRule: LineRuleType.AUTO },
      keepNext: true,
      keepLines: true
    }
  }
}

function createStyles(theme: DocxTheme): IStylesOptions {
  return {
    default: {
      document: {
        run: {
          font: font(BODY_FONT),
          size: theme.bodySize,
          color: TEXT_COLOR,
          language: { value: 'zh-CN', eastAsia: 'zh-CN' }
        },
        paragraph: {
          spacing: { before: 0, after: theme.paragraphAfter, line: theme.bodyLine, lineRule: LineRuleType.AUTO }
        }
      },
      title: {
        run: { font: font(HEADING_FONT), size: theme.titleSize, bold: true, color: '111827' },
        paragraph: {
          alignment: AlignmentType.CENTER,
          spacing: { before: 0, after: 120, line: theme.titleLine, lineRule: LineRuleType.AUTO },
          keepNext: true
        }
      },
      heading1: headingStyle(theme, 0),
      heading2: headingStyle(theme, 1),
      heading3: headingStyle(theme, 2),
      heading4: headingStyle(theme, 3),
      caption: {
        run: { font: font(BODY_FONT), size: theme.captionSize, italics: true, color: MUTED_COLOR },
        paragraph: { spacing: { before: 40, after: 80, line: 280, lineRule: LineRuleType.AUTO } }
      }
    },
    paragraphStyles: [
      {
        id: 'CodeBlock',
        name: 'Code Block',
        basedOn: 'Normal',
        next: 'Normal',
        quickFormat: true,
        run: { font: font(MONO_FONT), size: theme.codeSize, color: '24292F' },
        paragraph: { spacing: { before: 60, after: 160, line: 260, lineRule: LineRuleType.AUTO } }
      }
    ]
  }
}

/* ------------------------------------------------------------------ */
/* Public API                                                            */
/* ------------------------------------------------------------------ */

export async function buildDocx(pkg: NotePackageData, options: DocxExportOptions = {}): Promise<Buffer> {
  const manifest = pkg.manifest
  const title = sanitize(firstNonEmpty([options.title, manifest?.title, '未命名笔记']))
  const summary = sanitize(manifest?.summary ?? '')
  const includeAnswers = options.includeAnswers ?? false
  const includeSources = options.includeSources ?? true
  const template = normalizeExportTemplate(options.template)
  const theme = DOCX_THEMES[template]

  const children: (Paragraph | Table)[] = [
    new Paragraph({ heading: HeadingLevel.TITLE, children: textRuns(title) })
  ]

  const metadata = manifest?.metadata
  if (metadata) {
    const metaLine = buildMetadataLine(metadata)
    if (metaLine) {
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: {
            before: 0,
            after: theme.template === 'study' ? 200 : theme.template === 'exam' ? 160 : 240,
            line: theme.template === 'exam' ? 260 : 300,
            lineRule: LineRuleType.AUTO
          },
          children: [new TextRun({ text: metaLine, size: theme.metaSize, color: MUTED_COLOR })]
        })
      )
    }
  }

  children.push(...summaryParagraphs(summary, theme))

  const blocks = Array.isArray(pkg.blocks) ? pkg.blocks : []
  for (const block of blocks) {
    if (!block || !block.type) continue
    children.push(...renderBlock(block, pkg, includeAnswers, theme))
  }

  if (includeSources) {
    children.push(...renderSources(pkg.sources ?? [], theme))
  }

  const description = summary.trim() || `${title} — 由知匣导出的笔记文档`
  const subject = Array.isArray(metadata?.subjects) ? metadata.subjects.join('、') : ''
  const keywords = Array.isArray(metadata?.tags) ? metadata.tags.join(',') : ''
  const revision = Math.max(1, Math.trunc(typeof manifest?.revision === 'number' ? manifest.revision : 1))

  const document = new Document({
    title,
    creator: '知匣',
    lastModifiedBy: '知匣',
    description,
    subject,
    keywords,
    revision,
    styles: createStyles(theme),
    sections: [
      {
        properties: {
          page: {
            size: { width: PAGE_WIDTH_TWIPS, height: PAGE_HEIGHT_TWIPS },
            margin: theme.margins
          }
        },
        footers: { default: buildFooter() },
        children
      }
    ]
  })

  return Packer.toBuffer(document)
}
