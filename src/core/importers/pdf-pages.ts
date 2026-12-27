/**
 * Page-by-page PDF rasterization used by the "按页 OCR" import path.
 *
 * Runs in Node / Electron without a DOM: pdf.js' legacy ESM build is paired
 * with `@napi-rs/canvas` (which pdf.js also picks up for its internal canvas
 * factory) and each selected page is encoded as a PNG for OCR.
 */

import { createCanvas } from '@napi-rs/canvas'
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { errorMessage } from './types.js'

/** Hard cap on the number of pages one OCR request may select. */
export const MAX_PDF_OCR_PAGES = 40

/** Longest edge (in pixels) of a rendered page before the scale is reduced. */
export const MAX_PDF_RENDER_EDGE_PX = 4000

/** Default scale used when the caller does not specify one. */
export const DEFAULT_PDF_RENDER_SCALE = 1.6

export interface PdfPageImage {
  /** 1-based page number in the source PDF. */
  page: number
  /** PNG bytes. */
  data: Uint8Array
  width: number
  height: number
  mimeType: 'image/png'
}

export type PageSelectionErrorCode = 'INVALID_FORMAT' | 'INVALID_PAGE_COUNT' | 'TOO_MANY_PAGES'

/** Error thrown for malformed page selections or selections above the cap. */
export class PageSelectionError extends Error {
  readonly code: PageSelectionErrorCode

  constructor(code: PageSelectionErrorCode, message: string) {
    super(message)
    this.name = 'PageSelectionError'
    this.code = code
  }
}

function invalidFormat(token: string): PageSelectionError {
  return new PageSelectionError(
    'INVALID_FORMAT',
    `PDF 页码格式无效：“${token}”。请使用如 1,3-5,7 的格式`
  )
}

/**
 * Parses a 1-based page selection such as `"1,3-5,7"`.
 *
 * - Blank input (`undefined`, `null`, `""`, whitespace) means "not specified"
 *   and returns `undefined` so the caller can apply its automatic strategy.
 * - Ranges are inclusive; duplicates are removed and the result is ascending.
 * - Pages outside `1..pageCount` are ignored, so `"0,2,999"` on a 10-page PDF
 *   yields `[2]`.
 * - More than {@link MAX_PDF_OCR_PAGES} unique in-range pages throws a
 *   {@link PageSelectionError} with code `TOO_MANY_PAGES`.
 * - Malformed input throws a {@link PageSelectionError} with code
 *   `INVALID_FORMAT`.
 */
export function parsePageSelection(
  input: string | undefined | null,
  pageCount: number
): number[] | undefined {
  if (!Number.isInteger(pageCount) || pageCount < 0) {
    throw new PageSelectionError('INVALID_PAGE_COUNT', `PDF 页数无效：${pageCount}`)
  }
  if (input == null) return undefined
  if (typeof input !== 'string') throw invalidFormat(String(input))
  if (input.trim() === '') return undefined

  const max = BigInt(pageCount)
  // Parsed intervals, clipped to 1..pageCount. Using bigint avoids expanding
  // absurd ranges like "1-99999999999999999999" in memory.
  const intervals: Array<[number, number]> = []

  for (const piece of input.split(',')) {
    const token = piece.trim()
    if (token === '') throw invalidFormat(input)

    let lo: bigint
    let hi: bigint
    const single = /^\d+$/.exec(token)
    if (single) {
      lo = hi = BigInt(single[0])
    } else {
      const range = /^(\d+)\s*-\s*(\d+)$/.exec(token)
      if (!range) throw invalidFormat(token)
      lo = BigInt(range[1])
      hi = BigInt(range[2])
      if (lo > hi) {
        throw new PageSelectionError(
          'INVALID_FORMAT',
          `PDF 页码范围无效：“${token}”（起始页不能大于结束页）`
        )
      }
    }

    const clippedLo = lo < 1n ? 1n : lo
    const clippedHi = hi > max ? max : hi
    if (clippedLo > clippedHi) continue
    intervals.push([Number(clippedLo), Number(clippedHi)])
  }

  // Merge overlapping/adjacent intervals so duplicates only count once.
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number]> = []
  for (const [lo, hi] of intervals) {
    const last = merged[merged.length - 1]
    if (last && lo <= last[1] + 1) {
      if (hi > last[1]) last[1] = hi
    } else {
      merged.push([lo, hi])
    }
  }

  let count = 0
  for (const [lo, hi] of merged) count += hi - lo + 1
  if (count > MAX_PDF_OCR_PAGES) {
    throw new PageSelectionError(
      'TOO_MANY_PAGES',
      `一次最多选择 ${MAX_PDF_OCR_PAGES} 页进行 PDF OCR，当前选择了 ${count} 页；请缩小页码范围`
    )
  }

  const result: number[] = []
  for (const [lo, hi] of merged) {
    for (let page = lo; page <= hi; page++) result.push(page)
  }
  return result
}

/**
 * Computes the effective render scale for a page: the requested scale, reduced
 * if needed so the longest edge does not exceed `maxEdgePx`.
 */
export function computeRenderScale(
  pageWidth: number,
  pageHeight: number,
  scale: number,
  maxEdgePx: number = MAX_PDF_RENDER_EDGE_PX
): number {
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new Error(`PDF 渲染缩放比例无效：${scale}`)
  }
  if (!Number.isFinite(maxEdgePx) || maxEdgePx <= 0) {
    throw new Error(`PDF 渲染像素上限无效：${maxEdgePx}`)
  }
  if (!Number.isFinite(pageWidth) || !Number.isFinite(pageHeight) || pageWidth <= 0 || pageHeight <= 0) {
    throw new Error(`PDF 页面尺寸无效：${pageWidth}x${pageHeight}`)
  }
  const longestEdge = Math.max(pageWidth, pageHeight)
  return Math.min(scale, maxEdgePx / longestEdge)
}

function mapPdfLoadError(error: unknown, passwordProvided: boolean): Error {
  const typed = error as { name?: unknown; code?: unknown } | null
  const name = typeof typed?.name === 'string' ? typed.name : ''
  const code = typeof typed?.code === 'number' ? typed.code : undefined
  const message = errorMessage(error)

  if (name === 'PasswordException' || /password/i.test(message)) {
    // pdf.js PasswordResponses: NEED_PASSWORD = 1, INCORRECT_PASSWORD = 2.
    const text =
      code === 2
        ? 'PDF 已加密，密码不正确'
        : passwordProvided
          ? 'PDF 已加密，无法使用提供的密码打开'
          : 'PDF 已加密，需要密码'
    return new Error(text, { cause: error })
  }

  return new Error(`无法加载 PDF：${message}`, { cause: error })
}

/**
 * Renders the given 1-based pages to PNG images.
 *
 * - Uses `pdfjs-dist/legacy/build/pdf.mjs`, which runs in Node/Electron without
 *   a DOM or web worker.
 * - The input bytes are copied before being handed to pdf.js, so pdf.js cannot
 *   detach the caller's buffer.
 * - Pages are rendered sequentially to bound memory use. Pages are deduplicated
 *   but kept in the caller's order.
 * - `scale` defaults to 1.6; per page the scale is reduced when needed so the
 *   longest edge stays within {@link MAX_PDF_RENDER_EDGE_PX}.
 * - A page that fails to render throws an `Error` whose message names that page
 *   (other pages are not silently dropped).
 */
export async function renderPdfPagesToPng(
  data: Uint8Array,
  pages: number[],
  options: { scale?: number; password?: string } = {}
): Promise<PdfPageImage[]> {
  const { scale = DEFAULT_PDF_RENDER_SCALE, password } = options
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new Error(`PDF 渲染缩放比例无效：${scale}`)
  }

  const requestedPages: number[] = []
  const seen = new Set<number>()
  for (const pageNumber of pages) {
    if (!Number.isInteger(pageNumber) || pageNumber < 1) {
      throw new Error(`PDF 页码无效：${pageNumber}`)
    }
    if (!seen.has(pageNumber)) {
      seen.add(pageNumber)
      requestedPages.push(pageNumber)
    }
  }
  if (requestedPages.length === 0) return []
  if (requestedPages.length > MAX_PDF_OCR_PAGES) {
    throw new PageSelectionError(
      'TOO_MANY_PAGES',
      `一次最多渲染 ${MAX_PDF_OCR_PAGES} 页 PDF，当前选择了 ${requestedPages.length} 页`
    )
  }
  if (!data || data.length === 0) {
    throw new Error('PDF 数据为空，无法渲染页面')
  }

  // Loaded lazily so importing this module does not pay pdf.js startup cost.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const loadingTask = pdfjs.getDocument({
    // Copy into a plain Uint8Array: pdf.js may transfer (detach) the buffer it
    // is given, while the caller's data must stay usable (e.g. to retain the
    // original file). `new Uint8Array(data)` always copies.
    data: new Uint8Array(data),
    password,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
    useSystemFonts: false,
    disableFontFace: true
  })

  try {
    let doc: PDFDocumentProxy
    try {
      doc = await loadingTask.promise
    } catch (error) {
      throw mapPdfLoadError(error, password !== undefined)
    }

    for (const pageNumber of requestedPages) {
      if (pageNumber > doc.numPages) {
        throw new Error(
          `第 ${pageNumber} 页渲染失败：页码超出 PDF 总页数（共 ${doc.numPages} 页）`
        )
      }
    }

    const images: PdfPageImage[] = []
    for (const pageNumber of requestedPages) {
      let page: PDFPageProxy | undefined
      try {
        page = await doc.getPage(pageNumber)
        const baseViewport = page.getViewport({ scale: 1 })
        const effectiveScale = computeRenderScale(baseViewport.width, baseViewport.height, scale)
        const viewport = page.getViewport({ scale: effectiveScale })
        const width = Math.max(1, Math.ceil(viewport.width))
        const height = Math.max(1, Math.ceil(viewport.height))

        const canvas = createCanvas(width, height)
        try {
          await page.render({
            // @napi-rs/canvas implements the subset of HTMLCanvasElement that
            // pdf.js' render path uses (getContext for the 2D context).
            canvas: canvas as unknown as HTMLCanvasElement,
            viewport,
            intent: 'display'
          }).promise
          const png = canvas.toBuffer('image/png')
          images.push({
            page: pageNumber,
            data: new Uint8Array(png),
            width,
            height,
            mimeType: 'image/png'
          })
        } finally {
          try {
            canvas.width = 0
            canvas.height = 0
          } catch {
            // Releasing the backing store is best-effort.
          }
        }
      } catch (error) {
        throw new Error(`第 ${pageNumber} 页渲染失败：${errorMessage(error)}`, { cause: error })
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
    return images
  } finally {
    try {
      await loadingTask.destroy()
    } catch {
      // destroying a failed loading task is best-effort
    }
  }
}
