/**
 * Turning DeepSeek OCR / ASR responses into import snapshots.
 *
 * The tool APIs are optional capabilities: these helpers only change a parsed
 * snapshot once a response has arrived. No network access happens here.
 */
import type { AsrResult, OcrResult } from '../ai/deepseek-tools'
import { cleanText, type ParsedImport, type ParsedPage } from './types'

const OCR_SOURCE_WARNINGS = ['图片仅保存原图，未启用 OCR', '未提取到文本，已保留原始文件']
/** Warnings that describe the pre-OCR state and become stale once text is filled in. */
const OCR_STALE_WARNINGS = [
  ...OCR_SOURCE_WARNINGS,
  '未从 PDF 中提取到文本，可能是扫描件，需要 OCR 处理'
]
const OCR_PAGE_WARNING = /^第 \d+ 页无文本，检测到图像，需要 OCR$/
const ASR_SOURCE_WARNINGS = ['音频仅保存原文件，未启用语音转写']

function isStaleOcrWarning(warning: string): boolean {
  return OCR_STALE_WARNINGS.includes(warning) || OCR_PAGE_WARNING.test(warning)
}

/**
 * Removes the hidden markup tokens DeepSeek returns for OCR text/layout:
 * `<｜ref｜>Title<｜/ref｜><｜box｜>[[52,40,948,96]]<｜/box｜>`.
 *
 * Only ref/box tokens are removed. Page text is kept verbatim otherwise.
 */
export function stripOcrMarkup(input: string): string {
  return input
    .replace(/<｜box｜>[\s\S]*?<｜\/box｜>/g, '')
    .replace(/<｜\/?(?:ref|box)｜>/g, '')
}

/**
 * Applies OCR page text to a parsed snapshot. `index` from the API is 0-based;
 * snapshots and UI page references are 1-based.
 *
 * - Without `ocrPageNumbers` (images, fully scanned PDFs) the OCR pages replace
 *   the snapshot pages, as before.
 * - With `ocrPageNumbers` (mixed PDFs) existing text pages are preserved and
 *   OCR only fills the listed pages that have no text yet. OCR pages outside
 *   the list are ignored.
 */
export function applyOcrPages(parsed: ParsedImport, result: OcrResult, engine = 'DeepSeek OCR'): ParsedImport {
  const ocrPages: ParsedPage[] = result.pages
    .map((page) => ({ page: page.index + 1, text: cleanText(stripOcrMarkup(page.text)) }))
    .filter((page) => page.text !== '')
    .sort((a, b) => (a.page ?? 0) - (b.page ?? 0))

  if (!ocrPages.length) return parsed

  const ocrPageNumbers = parsed.ocrPageNumbers
  const mixed = Array.isArray(ocrPageNumbers) && ocrPageNumbers.length > 0
  let pages: ParsedPage[]
  let filledCount = 0

  if (mixed) {
    const targetPages = new Set(ocrPageNumbers)
    const ocrByPage = new Map<number, string>()
    for (const page of ocrPages) {
      if (page.page !== undefined && targetPages.has(page.page)) {
        ocrByPage.set(page.page, page.text)
      }
    }

    const originals = Array.isArray(parsed.pages) ? parsed.pages : []
    pages = originals.map((page) => {
      if (page.page === undefined) return page
      const ocrText = ocrByPage.get(page.page)
      // Pages that already have text win over the OCR result.
      if (ocrText === undefined || page.text.trim().length > 0) return page
      filledCount += 1
      return { ...page, text: ocrText }
    })

    // OCR pages that were not present in the snapshot at all (e.g. the last
    // page was blank and not listed) are appended when they are targets.
    const knownPages = new Set(
      originals.map((page) => page.page).filter((pageNumber): pageNumber is number => pageNumber !== undefined)
    )
    for (const page of ocrPages) {
      if (page.page === undefined || !targetPages.has(page.page) || knownPages.has(page.page)) continue
      pages.push({ page: page.page, text: page.text })
      filledCount += 1
    }
    pages.sort((a, b) => (a.page ?? 0) - (b.page ?? 0))
  } else {
    pages = ocrPages
  }

  const text = cleanText(pages.map((page) => page.text).join('\n\n'))
  const lastPage = pages.reduce((max, page) => Math.max(max, page.page ?? 0), 0)
  const warning = mixed
    ? `已通过 ${engine} 识别 ${ocrPages.length} 页，已补全 ${filledCount} 页无文本页`
    : `已通过 ${engine} 识别 ${ocrPages.length} 页`
  return {
    ...parsed,
    text,
    pages,
    pageCount: Math.max(parsed.pageCount ?? 0, result.pageCount, lastPage),
    needsOcr: false,
    warnings: [...parsed.warnings.filter((warning) => !isStaleOcrWarning(warning)), warning]
  }
}

/**
 * Applies an ASR transcript to an audio snapshot. DeepSeek returns text only,
 * without word timestamps, so the whole transcript is page 1.
 */
export function applyAsrTranscript(parsed: ParsedImport, result: AsrResult): ParsedImport {
  const text = cleanText(result.text)
  if (!text) return parsed
  const duration = result.durationMs > 0 ? `，${Math.round(result.durationMs / 1000)} 秒` : ''
  return {
    ...parsed,
    text,
    pages: [{ page: 1, text }],
    pageCount: Math.max(parsed.pageCount ?? 0, 1),
    needsOcr: false,
    warnings: [
      ...parsed.warnings.filter((warning) => !ASR_SOURCE_WARNINGS.includes(warning)),
      `已通过 DeepSeek ASR 转写${duration}`
    ]
  }
}
