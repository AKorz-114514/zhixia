import mammoth from 'mammoth'
import yauzl, { type Entry, type ZipFile } from 'yauzl'
import {
  ImportError,
  baseName,
  cleanText,
  errorMessage,
  isZipMagic,
  mimeTypeFromExtension,
  normalizeLineEndings,
  sniffImageMimeType,
  stripExtension,
  type ParsedImage,
  type ParsedImport
} from './types.js'

export interface ParseDocxOptions {
  fileName?: string
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
/** Per-image size guard; larger media entries are skipped with a warning. */
const MAX_IMAGE_BYTES = 64 * 1024 * 1024
const MEDIA_PREFIX = 'word/media/'

interface DocxParts {
  images: ParsedImage[]
  title?: string
  author?: string
  warnings: string[]
}

function messageOf(error: unknown): string {
  return errorMessage(error)
}

async function readEntry(zip: ZipFile, entry: Entry): Promise<Buffer> {
  const stream = await zip.openReadStreamPromise(entry)
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    const part: Buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    chunks.push(part)
  }
  return Buffer.concat(chunks)
}

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0'
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const codePoint = Number.parseInt(entity.slice(2), 16)
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match
    }
    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10)
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match
    }
    return XML_ENTITIES[entity] ?? match
  })
}

function readXmlTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`).exec(xml)
  if (!match) return undefined
  const value = decodeXmlEntities(match[1]).trim()
  return value || undefined
}

function imageMimeType(fileName: string, bytes: Uint8Array): string {
  return mimeTypeFromExtension(fileName) ?? sniffImageMimeType(bytes) ?? 'application/octet-stream'
}

/**
 * Reads core properties and `word/media/*` entries straight from the OOXML zip.
 * Any failure here only produces warnings so a damaged media entry can never
 * fail the whole document import.
 */
async function extractDocxParts(buffer: Buffer): Promise<DocxParts> {
  const parts: DocxParts = { images: [], warnings: [] }
  let zip: ZipFile | undefined
  try {
    zip = await yauzl.fromBufferPromise(buffer, {})
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName
      if (!name || name.endsWith('/')) continue

      if (name === 'docProps/core.xml') {
        try {
          const xml = (await readEntry(zip, entry)).toString('utf8')
          parts.title = readXmlTag(xml, 'dc:title')
          parts.author = readXmlTag(xml, 'dc:creator')
        } catch (error) {
          parts.warnings.push(`读取 DOCX 文档属性失败：${messageOf(error)}`)
        }
        continue
      }

      if (name.startsWith(MEDIA_PREFIX)) {
        const imageName = baseName(name.slice(MEDIA_PREFIX.length))
        if (!imageName) continue
        if (entry.uncompressedSize > MAX_IMAGE_BYTES) {
          parts.warnings.push(`跳过过大的 DOCX 内嵌图片：${imageName}`)
          continue
        }
        try {
          const bytes = await readEntry(zip, entry)
          parts.images.push({
            fileName: imageName,
            mimeType: imageMimeType(imageName, bytes),
            data: new Uint8Array(bytes)
          })
        } catch (error) {
          parts.warnings.push(`提取 DOCX 内嵌图片失败：${imageName}（${messageOf(error)}）`)
        }
      }
    }
  } catch (error) {
    parts.warnings.push(`读取 DOCX 内嵌资源失败：${messageOf(error)}`)
  }
  return parts
}

function firstHtmlHeading(html: string): string | undefined {
  const match = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(html)
  if (!match) return undefined
  const text = decodeXmlEntities(match[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
  return text || undefined
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed) return trimmed.length > 120 ? trimmed.slice(0, 120) : trimmed
  }
  return undefined
}

/** Used only when neither core properties nor a file name can provide a title. */
async function titleFromFirstHeading(buffer: Buffer, rawText: string): Promise<string | undefined> {
  try {
    const result = await mammoth.convertToHtml({ buffer })
    const heading = firstHtmlHeading(result.value)
    if (heading) return heading
  } catch {
    // fall through to the raw text heuristic
  }
  return firstNonEmptyLine(rawText)
}

/**
 * Extracts text (including tables) from a DOCX via mammoth, plus embedded
 * images from `word/media/*` via yauzl. Document title / author come from
 * `docProps/core.xml` when present.
 *
 * Invalid or legacy `.doc` content throws `ImportError` with code
 * `INVALID_DOCX`. Embedded image failures are reported as warnings only.
 */
export async function parseDocx(data: Uint8Array, options: ParseDocxOptions = {}): Promise<ParsedImport> {
  const { fileName } = options

  if (!data || data.length === 0) {
    throw new ImportError('INVALID_DOCX', 'DOCX 文件为空或已损坏')
  }
  // OLE compound file: legacy .doc (or an encrypted OOXML package) is not supported.
  if (data.length >= 4 && data[0] === 0xd0 && data[1] === 0xcf && data[2] === 0x11 && data[3] === 0xe0) {
    throw new ImportError('INVALID_DOCX', '不支持旧版 .doc 或加密的 Office 文档，请先转换为未加密的 .docx')
  }
  if (!isZipMagic(data)) {
    throw new ImportError('INVALID_DOCX', '无效的 DOCX 文件：缺少 ZIP/OOXML 文件头')
  }

  const buffer = Buffer.from(data)

  let rawText: string
  const warnings: string[] = []
  try {
    const result = await mammoth.extractRawText({ buffer })
    rawText = normalizeLineEndings(result.value)
    for (const message of result.messages) {
      if (message.message) warnings.push(`DOCX 转换提示：${message.message}`)
    }
  } catch (error) {
    throw new ImportError('INVALID_DOCX', `无法解析 DOCX 文件：${messageOf(error)}`, error)
  }

  const parts = await extractDocxParts(buffer)
  // Media entries in a DOCX ZIP are not guaranteed to follow document order;
  // natural-sort numbered images so OCR output and image blocks stay page-ordered.
  parts.images.sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }))
  warnings.push(...parts.warnings)

  const text = cleanText(rawText)

  const nameTitle = fileName ? stripExtension(baseName(fileName)).trim() : ''
  const title =
    parts.title ??
    (nameTitle || (await titleFromFirstHeading(buffer, rawText)) || '未命名文档')
  const author = parts.author

  if (text.length === 0) {
    warnings.push(
      parts.images.length > 0
        ? 'DOCX 中未提取到文本，文档可能由图片构成，需要 OCR 处理'
        : 'DOCX 中未提取到文本'
    )
  }

  const result: ParsedImport = {
    kind: 'docx',
    sourceKind: 'file',
    title,
    text,
    pages: [{ text }],
    mimeType: DOCX_MIME,
    images: parts.images,
    warnings
  }
  if (author) result.author = author
  if (text.length === 0) result.needsOcr = true
  return result
}
