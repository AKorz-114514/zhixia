/**
 * Detection and page-image OCR rescue for PDF pages whose extracted text is
 * badly garbled or math-poor.
 *
 * Math formulas in PDFs are frequently drawn with embedded subset fonts,
 * Type3 glyphs or vector/image operators. pdf.js then extracts private-use
 * characters, control characters, lone symbols or scattered single glyphs
 * instead of readable text. This module:
 *
 * 1. Scores each page's extracted text with pure heuristics
 *    ({@link analyzePdfMathPageText} / {@link detectPdfMathPages}) and reports
 *    the flagged page numbers with machine-readable reasons.
 * 2. Re-renders only the flagged pages as images and runs OCR on them
 *    ({@link rescuePdfMathPages}): a caller-supplied provider (DeepSeek OCR
 *    etc.) is tried first; when it is absent or fails, the local Windows OCR
 *    engine is used as a fallback. A page whose OCR fails keeps its extracted
 *    text and stays in `remainingPages` with warnings.
 *
 * Ordinary prose, blank pages, whitespace-only pages and short fragments such
 * as page numbers are not flagged. Empty pages that contain images are already
 * handled by the PDF parser (`ocrPageNumbers`) and are intentionally ignored
 * here.
 */

import {
  detectLocalOcr,
  recognizeImageLocal,
  type LocalOcrAvailability
} from './local-ocr.js'
import { stripOcrMarkup } from './media.js'
import {
  MAX_PDF_OCR_PAGES,
  parsePageSelection,
  renderPdfPagesToPng,
  type PdfPageImage
} from './pdf-pages.js'
import { cleanText, errorMessage, type ParsedImport, type ParsedPage } from './types.js'

// ---------------------------------------------------------------------------
// Public detection contracts
// ---------------------------------------------------------------------------

/**
 * Why a page was flagged. A page can have several reasons.
 *
 * - `garbled-characters`: private-use, replacement, control, lone-surrogate or
 *   invisible format characters make up a large share of the text.
 * - `math-symbols`: math operators (`=`, `+`, `∑`, `∫`, arrows, ...) are dense.
 * - `scattered-characters`: the text is mostly isolated single letters,
 *   CJK characters or math symbols (glyph-by-glyph extraction).
 * - `few-words`: there are very few CJK/Latin words while math symbols are
 *   still present (a formula-only or number-heavy page).
 */
export type PdfMathIssueReason =
  | 'garbled-characters'
  | 'math-symbols'
  | 'scattered-characters'
  | 'few-words'

/** Human-readable labels for UI / warning text. */
export const PDF_MATH_REASON_LABELS: Record<PdfMathIssueReason, string> = {
  'garbled-characters': '私有区/控制/替换字符过多',
  'math-symbols': '数学符号密集',
  'scattered-characters': '单字符散落',
  'few-words': 'CJK/拉丁词过少'
}

/**
 * Default thresholds. Exported so callers/tests can reference the exact tuning
 * and pass a partial override in {@link PdfMathDetectionOptions}.
 */
export const PDF_MATH_THRESHOLDS = {
  /** Pages with fewer non-whitespace characters than this are never flagged. */
  minVisibleChars: 8,
  /** `garbled-characters` needs at least this many garbled characters. */
  minGarbledChars: 4,
  /** ...and this share of visible characters. */
  garbledRatio: 0.2,
  /** `math-symbols` needs at least this many math symbols. */
  minMathSymbols: 8,
  /** ...and this share of visible characters. */
  mathSymbolRatio: 0.2,
  /** `scattered-characters` needs at least this many whitespace tokens. */
  minTokens: 16,
  /** ...and this share of single-character tokens. */
  singleCharRatio: 0.5,
  /** `few-words` is only considered from this many visible characters. */
  minFewWordVisibleChars: 24,
  /** `few-words` fires when lexical words are below this count. */
  maxFewWords: 8,
  /** ...while there are at least this many math symbols. */
  minFewWordSymbols: 4,
  /** ...and this share of visible characters. */
  fewWordSymbolRatio: 0.1
} as const

export type PdfMathDetectionOptions = {
  [K in keyof typeof PDF_MATH_THRESHOLDS]?: number
}

export interface PdfMathMetrics {
  /** Non-whitespace code points. */
  visibleChars: number
  /** Private-use, replacement, control, lone-surrogate and invisible format chars. */
  garbledChars: number
  garbledRatio: number
  mathSymbols: number
  mathSymbolRatio: number
  /** Counted as CJK/kana/hangul characters plus Latin letter runs of length >= 2. */
  lexicalWords: number
  tokenCount: number
  /** Single-character tokens that are letters, CJK or math symbols (not digits). */
  singleCharTokens: number
  singleCharRatio: number
}

export interface PdfMathTextAnalysis {
  reasons: PdfMathIssueReason[]
  metrics: PdfMathMetrics
}

export interface PdfMathPageIssue {
  /** 1-based page number. */
  page: number
  reasons: PdfMathIssueReason[]
  metrics: PdfMathMetrics
}

export interface PdfMathDetection {
  /** Flagged pages sorted by page number. */
  issues: PdfMathPageIssue[]
  /** Convenience list of the flagged 1-based page numbers. */
  pageNumbers: number[]
}

type ResolvedThresholds = {
  -readonly [K in keyof typeof PDF_MATH_THRESHOLDS]: number
}

// ---------------------------------------------------------------------------
// Character classification
// ---------------------------------------------------------------------------

const WHITESPACE_RE = /\s/u
const LATIN_LETTER_RE = /\p{Script=Latin}/u
const CJK_LETTER_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const DECIMAL_DIGIT_RE = /\p{Nd}/u

const ASCII_MATH_SYMBOLS: ReadonlySet<string> = new Set('=+-*/^_<>|~'.split(''))
const EXTRA_MATH_SYMBOLS: ReadonlySet<string> = new Set([
  '±', '×', '÷', '−', '·', '⋅', // ± × ÷ − · ⋅
  '＝', '＋', '－', '＊', '／', '＜', '＞', '｜' // full-width variants
])

/**
 * True for characters that usually mean the text layer is broken: private-use
 * area (custom subset fonts), U+FFFD, control characters, lone surrogates,
 * Unicode noncharacters and zero-width / bidi format characters.
 */
function isGarbledCodePoint(codePoint: number): boolean {
  if (codePoint === 0xfffd || codePoint === 0xfffe || codePoint === 0xffff) return true
  if (codePoint === 0x00ad || codePoint === 0x180e) return true
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) return true
  if (
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x206f) ||
    codePoint === 0xfeff
  ) {
    return true
  }
  if (codePoint >= 0xe000 && codePoint <= 0xf8ff) return true // BMP private use
  if (codePoint >= 0xfdd0 && codePoint <= 0xfdef) return true // noncharacters
  if (codePoint >= 0xf0000 && codePoint <= 0x10ffff) return true // supplementary PUA / noncharacters
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return true // lone surrogate
  return false
}

/** True for math operators. Prose punctuation such as `. , ; : ( )` is excluded. */
function isMathSymbol(codePoint: number, char: string): boolean {
  if (ASCII_MATH_SYMBOLS.has(char) || EXTRA_MATH_SYMBOLS.has(char)) return true
  if (codePoint >= 0x2190 && codePoint <= 0x21ff) return true // arrows
  if (codePoint >= 0x2200 && codePoint <= 0x22ff) return true // Mathematical Operators
  if (codePoint >= 0x27c0 && codePoint <= 0x27ef) return true // Miscellaneous Mathematical Symbols-A
  if (codePoint >= 0x2980 && codePoint <= 0x29ff) return true // Miscellaneous Mathematical Symbols-B
  if (codePoint >= 0x2a00 && codePoint <= 0x2aff) return true // Supplemental Mathematical Operators
  return false
}

function normalizePageNumber(page: number | undefined, index: number): number {
  return typeof page === 'number' && Number.isInteger(page) && page >= 1 ? page : index + 1
}

function resolveThresholds(options: PdfMathDetectionOptions): ResolvedThresholds {
  const resolved = { ...PDF_MATH_THRESHOLDS } as ResolvedThresholds
  for (const key of Object.keys(PDF_MATH_THRESHOLDS) as Array<keyof ResolvedThresholds>) {
    const value = options[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) resolved[key] = value
  }
  return resolved
}

// ---------------------------------------------------------------------------
// Pure text analysis
// ---------------------------------------------------------------------------

/**
 * Analyses one page's extracted text. Pure and deterministic: no I/O, no
 * rendering, no network. Short pages (below `minVisibleChars`) and blank pages
 * always return no reasons; their metrics are still filled in.
 */
export function analyzePdfMathPageText(
  text: string,
  options: PdfMathDetectionOptions = {}
): PdfMathTextAnalysis {
  const thresholds = resolveThresholds(options)
  const source = typeof text === 'string' ? text : ''

  let visibleChars = 0
  let garbledChars = 0
  let mathSymbols = 0
  let lexicalWords = 0
  let latinRun = 0

  const flushLatinRun = (): void => {
    if (latinRun >= 2) lexicalWords += 1
    latinRun = 0
  }

  for (const char of source) {
    const codePoint = char.codePointAt(0) ?? 0
    if (WHITESPACE_RE.test(char)) {
      flushLatinRun()
      continue
    }
    visibleChars += 1
    if (isGarbledCodePoint(codePoint)) {
      garbledChars += 1
      flushLatinRun()
      continue
    }
    if (CJK_LETTER_RE.test(char)) {
      lexicalWords += 1
      flushLatinRun()
      continue
    }
    if (LATIN_LETTER_RE.test(char)) {
      latinRun += 1
      continue
    }
    flushLatinRun()
    if (isMathSymbol(codePoint, char)) mathSymbols += 1
  }
  flushLatinRun()

  // Token statistics are computed on whitespace-delimited tokens. Pure-digit
  // single-character tokens (a numeric table) are deliberately not counted as
  // "scattered text".
  const tokens = source.split(/\s+/u).filter((token) => token.length > 0)
  let singleCharTokens = 0
  for (const token of tokens) {
    const chars = Array.from(token)
    if (chars.length !== 1) continue
    const char = chars[0]
    if (char === undefined) continue
    if (DECIMAL_DIGIT_RE.test(char)) continue
    const codePoint = char.codePointAt(0) ?? 0
    if (
      LATIN_LETTER_RE.test(char) ||
      CJK_LETTER_RE.test(char) ||
      isMathSymbol(codePoint, char)
    ) {
      singleCharTokens += 1
    }
  }
  const tokenCount = tokens.length

  const ratio = (part: number): number => (visibleChars > 0 ? part / visibleChars : 0)
  const garbledRatio = ratio(garbledChars)
  const mathSymbolRatio = ratio(mathSymbols)
  const singleCharRatio = tokenCount > 0 ? singleCharTokens / tokenCount : 0

  const metrics: PdfMathMetrics = {
    visibleChars,
    garbledChars,
    garbledRatio,
    mathSymbols,
    mathSymbolRatio,
    lexicalWords,
    tokenCount,
    singleCharTokens,
    singleCharRatio
  }

  const reasons: PdfMathIssueReason[] = []
  if (visibleChars < thresholds.minVisibleChars) return { reasons, metrics }

  if (garbledChars >= thresholds.minGarbledChars && garbledRatio >= thresholds.garbledRatio) {
    reasons.push('garbled-characters')
  }
  if (mathSymbols >= thresholds.minMathSymbols && mathSymbolRatio >= thresholds.mathSymbolRatio) {
    reasons.push('math-symbols')
  }
  if (tokenCount >= thresholds.minTokens && singleCharRatio >= thresholds.singleCharRatio) {
    reasons.push('scattered-characters')
  }
  if (
    visibleChars >= thresholds.minFewWordVisibleChars &&
    lexicalWords < thresholds.maxFewWords &&
    mathSymbols >= thresholds.minFewWordSymbols &&
    mathSymbolRatio >= thresholds.fewWordSymbolRatio
  ) {
    reasons.push('few-words')
  }

  return { reasons, metrics }
}

/**
 * Detects badly extracted / math-heavy pages among a parsed PDF's pages.
 * Pages keep their order; pages without an explicit `page` number use their
 * 1-based position in the array.
 */
export function detectPdfMathPages(
  pages: readonly ParsedPage[],
  options: PdfMathDetectionOptions = {}
): PdfMathDetection {
  const issues: PdfMathPageIssue[] = []
  pages.forEach((page, index) => {
    const analysis = analyzePdfMathPageText(page.text, options)
    if (analysis.reasons.length === 0) return
    issues.push({
      page: normalizePageNumber(page.page, index),
      reasons: analysis.reasons,
      metrics: analysis.metrics
    })
  })
  issues.sort((a, b) => a.page - b.page)
  return { issues, pageNumbers: issues.map((issue) => issue.page) }
}

// ---------------------------------------------------------------------------
// Page-image OCR rescue
// ---------------------------------------------------------------------------

/**
 * Existing provider OCR path (e.g. DeepSeek OCR). Receives one rendered PDF
 * page and resolves to its recognized text; an empty string means "no text",
 * a rejection means the provider failed and local OCR is tried instead.
 */
export type PdfPageOcrProvider = (image: PdfPageImage) => Promise<string>

/** Local OCR adapter, injectable so tests never spawn PowerShell. */
export interface PdfMathLocalOcr {
  detect(): Promise<LocalOcrAvailability>
  /** `language` is the Chinese recognizer tag picked by `detect()`. */
  recognize(image: PdfPageImage, language: string | undefined): Promise<string>
}

export interface PdfMathRescueOptions {
  /**
   * Optional 1-based page selection (same syntax as OCR page selection, e.g.
   * `"3,5-7"`). Only flagged pages inside this range are OCR'd; flagged pages
   * outside it are left untouched and reported in `remainingPages`.
   */
  pageRange?: string
  /** Provider OCR to try first. Omit to use local OCR directly. */
  providerOcr?: PdfPageOcrProvider
  /** Password for encrypted PDFs. */
  password?: string
  /** Render scale for page images; defaults to pdf-pages' default. */
  scale?: number
  /** Detection thresholds. */
  detection?: PdfMathDetectionOptions
  /** Rendering dependency override (tests). Defaults to `renderPdfPagesToPng`. */
  renderPages?: typeof renderPdfPagesToPng
  /** Local OCR dependency override (tests/production customization). */
  localOcr?: PdfMathLocalOcr
}

export interface PdfMathRescueResult {
  /** Snapshot with OCR text applied and warnings appended; input is not mutated. */
  parsed: ParsedImport
  /** Full-document detection, before any page-range restriction. */
  detection: PdfMathDetection
  /** Flagged pages selected for OCR after applying `pageRange` and the page cap. */
  candidatePages: number[]
  /** Pages that were actually rendered for OCR. */
  attemptedPages: number[]
  /** Pages whose extracted text was replaced by OCR text. */
  rescuedPages: number[]
  /** Flagged pages still without OCR text (range, cap or OCR failure). */
  remainingPages: number[]
  /** Warnings added to `parsed.warnings` by this run. */
  warnings: string[]
  /** Pages whose text came from the provider OCR path. */
  providerPages: number[]
  /** Pages whose text came from local Windows OCR. */
  localPages: number[]
}

const DEFAULT_LOCAL_OCR: PdfMathLocalOcr = {
  detect: () => detectLocalOcr(),
  recognize: async (image, language) => {
    const result = await recognizeImageLocal(image.data, {
      fileName: `page-${image.page}.png`,
      language
    })
    return result.text
  }
}

function pageListLabel(pages: readonly number[]): string {
  return pages.map((page) => `第 ${page} 页`).join('、')
}

/**
 * Rescues flagged math-poor PDF pages by rendering them and running OCR.
 *
 * - Detection runs over `parsed.pages`. If nothing is flagged, the snapshot is
 *   returned unchanged with no warnings and no rendering.
 * - `pageRange` restricts which flagged pages are rescued.
 * - At most {@link MAX_PDF_OCR_PAGES} pages are OCR'd per call; extra flagged
 *   pages stay in `remainingPages` with a warning.
 * - For each rendered page the provider (`providerOcr`) is tried first when
 *   supplied; an absent/failing/empty provider result falls back to local
 *   Windows OCR. Local OCR requires the Chinese recognizer, matching the
 *   existing PDF/image OCR path.
 * - Only pages with non-empty recognized text are replaced; `parsed.text` is
 *   rebuilt from the pages. Failed pages keep their original extracted text,
 *   are listed in `remainingPages`, and produce warnings.
 * - The input snapshot is never mutated.
 */
export async function rescuePdfMathPages(
  parsed: ParsedImport,
  data: Uint8Array,
  options: PdfMathRescueOptions = {}
): Promise<PdfMathRescueResult> {
  const warnings: string[] = []
  const detection = detectPdfMathPages(parsed.pages, options.detection)
  const detected = detection.pageNumbers
  const providerPages: number[] = []
  const localPages: number[] = []
  const attemptedPages: number[] = []
  const replaced = new Map<number, string>()
  let candidatePages: number[] = []

  if (detected.length > 0) {
    warnings.push(`检测到 ${pageListLabel(detected)} 疑似数学公式提取不完整`)

    let selected: number[] | undefined
    let rangeValid = true
    if (options.pageRange !== undefined && options.pageRange.trim() !== '') {
      try {
        selected = parsePageSelection(options.pageRange, parsed.pageCount ?? parsed.pages.length)
      } catch (error) {
        rangeValid = false
        warnings.push(`PDF 数学公式页 OCR 页码范围无效，已保留提取文本：${errorMessage(error)}`)
      }
    }

    if (rangeValid) {
      const rangeSet = selected ? new Set(selected) : undefined
      const rangeExcluded = rangeSet ? detected.filter((page) => !rangeSet.has(page)) : []
      const candidateAll = rangeSet ? detected.filter((page) => rangeSet.has(page)) : detected
      candidatePages = candidateAll.slice(0, MAX_PDF_OCR_PAGES)
      const overCap = candidateAll.slice(MAX_PDF_OCR_PAGES)

      if (rangeExcluded.length > 0) {
        warnings.push(
          `以下疑似数学公式页不在本次 OCR 页码范围内，已保留提取文本：${pageListLabel(rangeExcluded)}`
        )
      }
      if (overCap.length > 0) {
        warnings.push(
          `疑似数学公式页超过单次 OCR 上限 ${MAX_PDF_OCR_PAGES} 页，已优先处理前 ${MAX_PDF_OCR_PAGES} 页，其余已保留提取文本`
        )
      }

      if (candidatePages.length > 0) {
        if (!data || data.byteLength === 0) {
          warnings.push('PDF 数据为空，无法渲染数学公式页，已保留提取文本')
        } else {
          let images: PdfPageImage[] = []
          try {
            const renderPages = options.renderPages ?? renderPdfPagesToPng
            images = await renderPages(data, candidatePages, {
              scale: options.scale,
              password: options.password
            })
          } catch (error) {
            warnings.push(`PDF 数学公式页渲染失败，已保留提取文本：${errorMessage(error)}`)
          }

          const candidateSet = new Set(candidatePages)
          const rendered = images.filter((image) => candidateSet.has(image.page))
          for (const image of rendered) attemptedPages.push(image.page)

          if (rendered.length > 0) {
            const localOcr = options.localOcr ?? DEFAULT_LOCAL_OCR
            let localAvailability: LocalOcrAvailability | undefined
            let localChecked = false
            let localUnavailableReported = false

            for (const image of rendered) {
              let text = ''
              let engine: 'provider' | 'local' | undefined

              if (options.providerOcr) {
                try {
                  const recognized = await options.providerOcr(image)
                  text = cleanText(stripOcrMarkup(recognized ?? ''))
                  if (text) engine = 'provider'
                  else warnings.push(`第 ${image.page} 页 AI OCR 没有返回可用文本，已尝试本地 OCR`)
                } catch (error) {
                  warnings.push(
                    `第 ${image.page} 页 AI OCR 未完成，已尝试本地 OCR：${errorMessage(error)}`
                  )
                }
              }

              if (!engine) {
                if (!localChecked) {
                  localChecked = true
                  try {
                    localAvailability = await localOcr.detect()
                  } catch (error) {
                    localAvailability = {
                      available: false,
                      languages: [],
                      chineseAvailable: false,
                      reason: `本地 OCR 探测失败：${errorMessage(error)}`
                    }
                  }
                }

                if (!localAvailability?.available) {
                  if (!localUnavailableReported) {
                    warnings.push(localAvailability?.reason || '本机未启用本地 OCR，已保留提取文本')
                    localUnavailableReported = true
                  }
                } else if (!localAvailability.chineseAvailable || !localAvailability.chineseLanguage) {
                  if (!localUnavailableReported) {
                    warnings.push('本机未安装中文 OCR 语言包，已保留提取文本')
                    localUnavailableReported = true
                  }
                } else {
                  try {
                    const recognized = await localOcr.recognize(
                      image,
                      localAvailability.chineseLanguage
                    )
                    text = cleanText(stripOcrMarkup(recognized ?? ''))
                    if (text) engine = 'local'
                    else warnings.push(`第 ${image.page} 页本地 OCR 没有返回可用文本，已保留提取文本`)
                  } catch (error) {
                    warnings.push(
                      `第 ${image.page} 页本地 OCR 未完成，已保留提取文本：${errorMessage(error)}`
                    )
                  }
                }
              }

              if (engine === 'provider' && text) {
                providerPages.push(image.page)
                replaced.set(image.page, text)
              } else if (engine === 'local' && text) {
                localPages.push(image.page)
                replaced.set(image.page, text)
              }
            }

            const failedAttempts = attemptedPages.filter((page) => !replaced.has(page))
            if (failedAttempts.length > 0) {
              warnings.push(`${pageListLabel(failedAttempts)}的数学公式 OCR 未完成，已保留提取文本`)
            }
            if (providerPages.length > 0) {
              warnings.push(`已通过 AI OCR 补全 ${providerPages.length} 页数学公式文本`)
            }
            if (localPages.length > 0) {
              warnings.push(`已通过本地 OCR 补全 ${localPages.length} 页数学公式文本`)
            }
          }
        }
      }
    }
  }

  let nextParsed = parsed
  const rescuedPages: number[] = []
  if (replaced.size > 0) {
    const pages = parsed.pages.map((page, index) => {
      const replacement = replaced.get(normalizePageNumber(page.page, index))
      return replacement === undefined ? page : { ...page, text: replacement }
    })
    rescuedPages.push(...candidatePages.filter((page) => replaced.has(page)))
    nextParsed = {
      ...parsed,
      pages,
      text: cleanText(pages.map((page) => page.text).join('\n\n')),
      warnings: warnings.length > 0 ? [...parsed.warnings, ...warnings] : parsed.warnings
    }
  } else if (warnings.length > 0) {
    nextParsed = { ...parsed, warnings: [...parsed.warnings, ...warnings] }
  }

  return {
    parsed: nextParsed,
    detection,
    candidatePages,
    attemptedPages,
    rescuedPages,
    remainingPages: detected.filter((page) => !replaced.has(page)),
    warnings,
    providerPages,
    localPages
  }
}
