import {
  ImportError,
  baseName,
  decodeTextBytes,
  extensionOf,
  isZipMagic,
  mimeTypeFromExtension,
  sniffImageMimeType,
  titleFromFileName,
  type ParsedImport
} from './types.js'
import { parsePdf } from './pdf.js'
import { parseDocx } from './docx.js'
import { parseText } from './text.js'
import { parseHtml, fetchWebPage } from './html.js'

export * from './types.js'
export { parsePdf, type ParsePdfOptions } from './pdf.js'
export { parseDocx, type ParseDocxOptions } from './docx.js'
export { parseText, type ParseTextOptions } from './text.js'
export { parseHtml, fetchWebPage, type ParseHtmlOptions, type FetchWebPageOptions } from './html.js'

export type ImportKind = ParsedImport['kind']

const PDF_LIMIT = 1024
const TEXT_EXTENSIONS = new Set([
  'txt',
  'text',
  'md',
  'markdown',
  'mdx',
  'log',
  'csv',
  'tsv',
  'json',
  'yaml',
  'yml',
  'toml',
  'ini',
  'xml'
])
const HTML_EXTENSIONS = new Set(['html', 'htm', 'xhtml'])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'svg', 'heic', 'heif', 'avif', 'ico'])
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'opus', 'wma', 'amr', 'mid', 'midi'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', '3gp'])

function hasPdfMagic(data: Uint8Array): boolean {
  const limit = Math.min(data.length, PDF_LIMIT)
  for (let i = 0; i + 5 <= limit; i++) {
    if (
      data[i] === 0x25 && // %
      data[i + 1] === 0x50 && // P
      data[i + 2] === 0x44 && // D
      data[i + 3] === 0x46 && // F
      data[i + 4] === 0x2d // -
    ) {
      return true
    }
  }
  return false
}

function hasUtf16Bom(data: Uint8Array): boolean {
  return (
    data.length >= 2 &&
    ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff))
  )
}

function hasUtf8Bom(data: Uint8Array): boolean {
  return data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf
}

/** Heuristic: does the buffer look like decodable UTF-8 text with few control bytes? */
function looksLikeText(data: Uint8Array): boolean {
  if (data.length === 0) return false
  if (hasUtf8Bom(data) || hasUtf16Bom(data)) return true

  const sample = data.subarray(0, 8192)
  let text: string
  try {
    // stream: true tolerates a multi-byte sequence cut at the sample boundary.
    text = new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: true })
  } catch {
    return false
  }
  if (text.length === 0) return false

  let control = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code === 0) return false
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c) control++
  }
  return control <= Math.max(1, Math.floor(text.length * 0.02))
}

function kindFromExtension(extension: string): ImportKind | undefined {
  if (!extension) return undefined
  if (extension === 'pdf') return 'pdf'
  if (extension === 'docx') return 'docx'
  if (HTML_EXTENSIONS.has(extension)) return 'html'
  if (TEXT_EXTENSIONS.has(extension)) return 'text'
  if (IMAGE_EXTENSIONS.has(extension)) return 'image'
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio'
  if (VIDEO_EXTENSIONS.has(extension)) return 'video'
  return undefined
}

/**
 * Detects the import kind using magic bytes first, then the file extension,
 * and finally a plain-text heuristic. ZIP containers are reported as `docx`
 * (the only ZIP-based format this importer understands).
 */
export function detectImportKind(fileName: string, data: Uint8Array): ImportKind {
  const bytes = data ?? new Uint8Array(0)

  if (hasPdfMagic(bytes)) return 'pdf'
  if (sniffImageMimeType(bytes)) return 'image'
  if (isZipMagic(bytes)) return 'docx'

  const byExtension = kindFromExtension(extensionOf(fileName ?? ''))
  if (byExtension) return byExtension

  if (looksLikeText(bytes)) return 'text'
  return 'unknown'
}

/**
 * Placeholder for imports that are retained as original files only.
 * Images keep no inline copies here (the caller attaches the original file).
 */
export function parseImage(data: Uint8Array, options: { fileName: string }): ParsedImport {
  const fileName = options?.fileName ?? ''
  const resolvedName = baseName(fileName) || 'image'
  const mimeType = sniffImageMimeType(data) ?? mimeTypeFromExtension(resolvedName) ?? 'application/octet-stream'
  return {
    kind: 'image',
    sourceKind: 'image',
    title: titleFromFileName(resolvedName, '未命名图片'),
    text: '',
    pages: [],
    mimeType,
    images: [],
    warnings: ['图片仅保存原图，未启用 OCR'],
    needsOcr: true
  }
}

/**
 * Returns a placeholder ParsedImport for audio / video / unknown files:
 * empty text, no pages or inline images, a clear warning, and `needsOcr`
 * for media that would need transcription / recognition.
 */
export function placeholderImport(
  kind: 'audio' | 'video' | 'unknown',
  fileName?: string
): ParsedImport {
  const resolvedName = fileName ? baseName(fileName) : ''
  const mimeType = resolvedName ? mimeTypeFromExtension(resolvedName) : undefined
  const fallbackTitle = kind === 'audio' ? '未命名音频' : kind === 'video' ? '未命名视频' : '未命名文件'
  const warning =
    kind === 'audio'
      ? '音频仅保存原文件，未启用语音转写'
      : kind === 'video'
        ? '视频仅保存原文件，未启用语音转写与画面识别'
        : '暂不支持解析该文件类型，仅保留原文件'

  const result: ParsedImport = {
    kind,
    sourceKind: kind === 'audio' ? 'audio' : kind === 'video' ? 'video' : 'file',
    title: titleFromFileName(resolvedName, fallbackTitle),
    text: '',
    pages: [],
    mimeType: mimeType ?? 'application/octet-stream',
    images: [],
    warnings: [warning]
  }
  if (kind !== 'unknown') result.needsOcr = true
  return result
}

export interface ParseFileOptions {
  fileName?: string
  /** Password for encrypted PDFs. */
  password?: string
}

/**
 * Dispatches bytes to the right parser based on {@link detectImportKind}.
 * Unsupported (non-corrupt) types return placeholders instead of throwing;
 * corrupt PDF/DOCX content throws an {@link ImportError}.
 */
export async function parseFile(data: Uint8Array, options: ParseFileOptions = {}): Promise<ParsedImport> {
  const fileName = options.fileName ?? ''
  const kind = detectImportKind(fileName, data)

  switch (kind) {
    case 'pdf':
      return parsePdf(data, { fileName: options.fileName, password: options.password })
    case 'docx':
      return parseDocx(data, { fileName: options.fileName })
    case 'html': {
      const html = decodeTextBytes(data)
      const parsed = await parseHtml(html)
      if (!parsed.title || parsed.title === '未命名网页') {
        parsed.title = titleFromFileName(fileName, '未命名网页')
      }
      return parsed
    }
    case 'text':
      return parseText(data, { fileName: options.fileName })
    case 'image':
      return parseImage(data, { fileName })
    case 'audio':
      return placeholderImport('audio', fileName)
    case 'video':
      return placeholderImport('video', fileName)
    default:
      return placeholderImport('unknown', fileName)
  }
}

export { ImportError }
