/**
 * Shared contracts for the Zhixia import parsers (M0/M2).
 *
 * Every parser returns a {@link ParsedImport} snapshot that can be stored as a
 * source snapshot and later turned into `.not` source records. Parsers never
 * execute remote code and never render pages.
 */

export interface ParsedPage {
  page?: number
  text: string
}

export interface ParsedImage {
  /** Base file name as stored inside the original document, e.g. `image1.png`. */
  fileName: string
  mimeType: string
  data: Uint8Array
}

export interface ParsedImport {
  kind: 'pdf' | 'docx' | 'text' | 'html' | 'image' | 'audio' | 'video' | 'unknown'
  sourceKind: 'file' | 'url' | 'image' | 'audio' | 'video'
  title: string
  text: string
  pages: ParsedPage[]
  author?: string
  siteName?: string
  publishedAt?: string
  pageCount?: number
  mimeType: string
  images: ParsedImage[]
  warnings: string[]
  needsOcr?: boolean
  /**
   * 1-based page numbers of a PDF that need OCR. Only set when a PDF has
   * pages without extractable text that still contain images (mixed PDFs).
   */
  ocrPageNumbers?: number[]
  /**
   * Final URL after redirects. Only set for URL sources (`parseHtml` when a URL
   * is given and `fetchWebPage`).
   */
  finalUrl?: string
  /** `<link rel="canonical">` resolved against the document URL, if present. */
  canonicalUrl?: string
  /** Raw HTML for URL imports, used by the bounded site crawler. Never persisted. */
  rawHtml?: string
}

/**
 * Error thrown by importers for corrupt named formats, encrypted PDFs and
 * failed web fetches. `code` is stable and safe to branch on:
 *
 * - PDF: `PASSWORD_REQUIRED`, `INVALID_PDF`, `PDF_PARSE_FAILED`
 * - DOCX: `INVALID_DOCX`
 * - web: `INVALID_URL`, `UNSUPPORTED_PROTOCOL`, `BLOCKED_ADDRESS`,
 *   `FETCH_FAILED`, `TIMEOUT`, `HTTP_ERROR`, `AUTH_REQUIRED`, `AUTH_EXPIRED`,
 *   `TOO_LARGE`, `UNSUPPORTED_CONTENT_TYPE`, `TOO_MANY_REDIRECTS`
 *
 * Unsupported (but not corrupt) types never throw; see `placeholderImport`.
 */
export class ImportError extends Error {
  readonly code: string

  constructor(code: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'ImportError'
    this.code = code
  }
}

/** Returns the last path segment of a file name (accepts Windows and POSIX separators). */
export function baseName(fileName: string): string {
  const normalized = fileName.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

/** Lower-cased extension without the dot, or an empty string when there is none. */
export function extensionOf(fileName: string): string {
  const base = baseName(fileName)
  const index = base.lastIndexOf('.')
  if (index <= 0 || index === base.length - 1) return ''
  return base.slice(index + 1).toLowerCase()
}

/** File name without its extension (directory and extension stripped). */
export function stripExtension(fileName: string): string {
  const base = baseName(fileName)
  const index = base.lastIndexOf('.')
  return index > 0 ? base.slice(0, index) : base
}

/** Human-friendly title derived from a file name, or `fallback` when there is none. */
export function titleFromFileName(fileName: string | undefined, fallback = '未命名文档'): string {
  if (!fileName) return fallback
  const title = stripExtension(fileName).trim()
  return title || fallback
}

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  txt: 'text/plain',
  text: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  mdx: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  toml: 'application/toml',
  ini: 'text/plain',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  xhtml: 'application/xhtml+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  ico: 'image/x-icon',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  flac: 'audio/flac',
  opus: 'audio/opus',
  wma: 'audio/x-ms-wma',
  amr: 'audio/amr',
  mid: 'audio/midi',
  midi: 'audio/midi',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  '3gp': 'video/3gpp'
}

/** Best-effort MIME type from the file name extension. */
export function mimeTypeFromExtension(fileName: string): string | undefined {
  return MIME_BY_EXTENSION[extensionOf(fileName)]
}

/** Detects common image signatures (PNG / JPEG / GIF / WEBP / BMP / TIFF). */
export function sniffImageMimeType(data: Uint8Array): string | undefined {
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (
    data.length >= 6 &&
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38 &&
    (data[4] === 0x37 || data[4] === 0x39) &&
    data[5] === 0x61
  ) {
    return 'image/gif'
  }
  if (
    data.length >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) return 'image/bmp'
  if (
    data.length >= 4 &&
    ((data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0x00) ||
      (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0x00 && data[3] === 0x2a))
  ) {
    return 'image/tiff'
  }
  return undefined
}

/** ZIP local file header / empty archive / spanned archive signatures. */
export function isZipMagic(data: Uint8Array): boolean {
  return (
    data.length >= 4 &&
    data[0] === 0x50 &&
    data[1] === 0x4b &&
    ((data[2] === 0x03 && data[3] === 0x04) ||
      (data[2] === 0x05 && data[3] === 0x06) ||
      (data[2] === 0x07 && data[3] === 0x08))
  )
}

/** Replaces CRLF / lone CR with LF. */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * Normalizes extracted text: LF line endings, non-breaking spaces to spaces,
 * trailing spaces removed per line, runs of 3+ newlines collapsed to 2, trimmed.
 */
export function cleanText(input: string): string {
  return normalizeLineEndings(input)
    .replace(/\u00a0/g, ' ')
    .replace(/[\t ]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Decodes bytes to text. For unknown encodings it sniffs UTF-8 / UTF-16 BOMs
 * and otherwise falls back to UTF-8. A leading BOM is always stripped.
 */
export function decodeTextBytes(data: Uint8Array, charset?: string): string {
  const requested = charset?.trim().replace(/^["']|["']$/g, '').toLowerCase() ?? ''
  let encoding = requested
  if (!encoding) {
    if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) encoding = 'utf-8'
    else if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) encoding = 'utf-16le'
    else if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) encoding = 'utf-16be'
    else encoding = 'utf-8'
  }
  let text: string
  try {
    text = new TextDecoder(encoding).decode(data)
  } catch {
    text = new TextDecoder('utf-8').decode(data)
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** Returns a short human-readable message for unknown thrown values. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return typeof error === 'string' ? error : String(error)
}
