import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import {
  ImportError,
  cleanText,
  errorMessage,
  titleFromFileName,
  type ParsedImport,
  type ParsedPage
} from './types.js'

export interface ParsePdfOptions {
  fileName?: string
  /** Password for encrypted PDFs. */
  password?: string
}

type PdfTextItems = Awaited<ReturnType<PDFPageProxy['getTextContent']>>['items']

/**
 * pdf.js operator names that paint an image onto the page. Scanned pages
 * usually emit `paintImageXObject` (or an inline/mask variant) without any
 * text-showing operators.
 */
const IMAGE_OPERATOR_KEYS = [
  'paintImageXObject',
  'paintInlineImageXObject',
  'paintImageMaskXObject',
  'paintImageMaskXObjectGroup',
  'paintInlineImageXObjectGroup',
  'paintImageXObjectRepeat',
  'paintImageMaskXObjectRepeat'
] as const

function imageOperators(ops: Record<string, unknown>): Set<number> {
  const values = new Set<number>()
  for (const key of IMAGE_OPERATOR_KEYS) {
    const value = ops[key]
    if (typeof value === 'number') values.add(value)
  }
  return values
}

function extractPageText(items: PdfTextItems): string {
  let text = ''
  for (const item of items) {
    if ('str' in item && typeof item.str === 'string') text += item.str
    if ('hasEOL' in item && item.hasEOL) text += '\n'
  }
  return cleanText(text)
}

function metadataString(info: Record<string, unknown>, key: string): string | undefined {
  const value = info[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function mapPdfError(error: unknown, passwordProvided: boolean): ImportError {
  if (error instanceof ImportError) return error
  const typed = error as { name?: unknown; code?: unknown; message?: unknown } | null
  const name = typeof typed?.name === 'string' ? typed.name : ''
  const code = typeof typed?.code === 'number' ? typed.code : undefined
  const message = errorMessage(error)

  if (name === 'PasswordException' || /password/i.test(message)) {
    // pdf.js PasswordResponses: NEED_PASSWORD = 1, INCORRECT_PASSWORD = 2.
    const wrong = code === 2
    const text = wrong
      ? 'PDF 已加密，密码不正确'
      : passwordProvided
        ? 'PDF 已加密，无法使用提供的密码打开'
        : 'PDF 已加密，需要密码'
    return new ImportError('PASSWORD_REQUIRED', text, error)
  }

  if (
    name === 'InvalidPDFException' ||
    name === 'FormatError' ||
    name === 'MissingPDFException' ||
    /invalid pdf|format error|missing pdf|pdf header|corrupt|xref/i.test(message)
  ) {
    return new ImportError('INVALID_PDF', `PDF 文件无效或已损坏：${message}`, error)
  }

  return new ImportError('PDF_PARSE_FAILED', `无法解析 PDF：${message}`, error)
}

/**
 * Extracts per-page text from a PDF without rendering pages or requiring a
 * canvas. Uses the legacy ESM build of pdf.js, which runs in Node / Electron
 * without a DOM worker.
 *
 * - Encrypted PDFs throw `ImportError` with code `PASSWORD_REQUIRED`.
 * - Corrupt / non-PDF input throws `ImportError` with code `INVALID_PDF`.
 * - A PDF with no extractable text resolves with `needsOcr: true` and a warning.
 * - Mixed PDFs list the empty pages that still contain images in
 *   `ocrPageNumbers`, set `needsOcr: true` and add a per-page warning.
 * - Embedded images are not extracted; the caller retains the original file.
 */
export async function parsePdf(data: Uint8Array, options: ParsePdfOptions = {}): Promise<ParsedImport> {
  const { fileName, password } = options

  if (!data || data.length === 0) {
    throw new ImportError('INVALID_PDF', 'PDF 文件为空或已损坏')
  }

  const warnings: string[] = []
  const pages: ParsedPage[] = []
  const ocrPageNumbers: number[] = []
  let pageCount = 0
  let info: Record<string, unknown> = {}

  // Loaded lazily so non-PDF imports do not pay pdf.js startup cost.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const imageOps = imageOperators(pdfjs.OPS as unknown as Record<string, unknown>)

  // Copy the bytes: pdf.js may transfer (detach) the buffer it is given and the
  // caller's data must stay usable (e.g. to retain the original file).
  const loadingTask = pdfjs.getDocument({
    // Buffer#slice() returns another Buffer, which pdf.js rejects; copy into a
    // plain Uint8Array so both Node Buffers and browser byte arrays work.
    data: new Uint8Array(data),
    password,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
    useSystemFonts: false,
    disableFontFace: true
  })

  let doc: PDFDocumentProxy | undefined
  try {
    doc = await loadingTask.promise
    pageCount = doc.numPages

    try {
      const metadata = await doc.getMetadata()
      info = (metadata?.info ?? {}) as unknown as Record<string, unknown>
    } catch {
      // Metadata is optional; a missing/invalid info dictionary is not fatal.
    }

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      let page: PDFPageProxy | undefined
      try {
        page = await doc.getPage(pageNumber)
        const content = await page.getTextContent()
        const pageText = extractPageText(content.items)
        pages.push({ page: pageNumber, text: pageText })
        if (pageText.length === 0) {
          // A page without text may be a scanned image or a genuinely blank
          // page. Inspect the drawing operators to tell them apart.
          try {
            const operatorList = await page.getOperatorList()
            if (operatorList.fnArray.some((fn) => imageOps.has(fn))) {
              ocrPageNumbers.push(pageNumber)
            }
          } catch {
            // Operator-list inspection is best-effort; fall back to a plain
            // empty page when pdf.js cannot resolve the page operations.
          }
        }
      } catch (error) {
        warnings.push(`第 ${pageNumber} 页文本提取失败：${errorMessage(error)}`)
        pages.push({ page: pageNumber, text: '' })
      } finally {
        if (page) {
          try {
            page.cleanup()
          } catch {
            // cleanup is best-effort
          }
        }
      }
    }
  } catch (error) {
    throw mapPdfError(error, password !== undefined)
  } finally {
    try {
      await loadingTask.destroy()
    } catch {
      // destroying a failed loading task is best-effort
    }
  }

  const text = cleanText(pages.map((page) => page.text).join('\n\n'))
  const title = metadataString(info, 'Title') ?? titleFromFileName(fileName)
  const author = metadataString(info, 'Author')

  if (text.length === 0) {
    warnings.push('未从 PDF 中提取到文本，可能是扫描件，需要 OCR 处理')
  } else if (ocrPageNumbers.length > 0) {
    // Mixed PDF: keep the text pages and flag only the scanned ones.
    for (const pageNumber of ocrPageNumbers) {
      warnings.push(`第 ${pageNumber} 页无文本，检测到图像，需要 OCR`)
    }
  }

  const result: ParsedImport = {
    kind: 'pdf',
    sourceKind: 'file',
    title,
    text,
    pages,
    pageCount,
    mimeType: 'application/pdf',
    images: [],
    warnings
  }
  if (author) result.author = author
  if (ocrPageNumbers.length > 0) {
    result.ocrPageNumbers = ocrPageNumbers
    result.needsOcr = true
  }
  if (text.length === 0) result.needsOcr = true
  return result
}
