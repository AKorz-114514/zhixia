import { describe, expect, it, vi } from 'vitest'

import type { LocalOcrAvailability } from '../src/core/importers/local-ocr.js'
import {
  PDF_MATH_THRESHOLDS,
  analyzePdfMathPageText,
  detectPdfMathPages,
  rescuePdfMathPages,
  type PdfMathLocalOcr
} from '../src/core/importers/pdf-math.js'
import { MAX_PDF_OCR_PAGES, type PdfPageImage } from '../src/core/importers/pdf-pages.js'
import { cleanText, type ParsedImport, type ParsedPage } from '../src/core/importers/types.js'

// ---------------------------------------------------------------------------
// Synthetic fixtures (no real PDFs, no network)
// ---------------------------------------------------------------------------

const ORDINARY_ZH =
  '在教育研究中，教师需要把零散的课堂观察整理成可以检索的笔记。这份文档说明了资料导入、整理与复习的基本流程，并给出了若干实际案例。学生可以按照自己的节奏阅读并补充批注。'

const ORDINARY_EN =
  'Importing a document should preserve the original text while making it searchable. Notes are stored locally, and the reader can review them at any time. This page contains ordinary prose.'

/** Ordinary prose that happens to include one short inline formula. */
const MIXED_PROSE =
  '这一页讨论了能量与质量之间的关系，并给出公式 E = mc^2 作为说明。除此之外，页面主要是关于课程安排、阅读顺序和复习方法的文字说明，请结合上下文理解每个变量的含义并完成课后练习。'

/** Glyph-by-glyph extraction of a formula: 21 single letters and 20 operators. */
const MATH_PAGE =
  'x = y + z = a + b + c = d + e + f = g + h + i = j + k + l = m + n + o = p + q + r'

/** Private-use glyphs copied out of a broken ToUnicode map. */
const GARBLED_PAGE = '公式 \uE000\uE001\uE002\uE003\uE004\uE005\uE006\uE007\uE008\uE009'

/** Single characters plus a few full words, so only "scattered" applies. */
const SCATTERED_PAGE =
  'a b c d e f g h i j k l m n o p q r s t u v w x y z = + - * / ^ _ < > mathematics physics chemistry biology astronomy geology geometry algebra'

/** OCR markup that the provider path must strip before storing text. */
const MARKUP_OCR = '<｜ref｜>识别公式<｜/ref｜><｜box｜>[[0,0,1,1]]<｜/box｜>'

const CHINESE_OCR: LocalOcrAvailability = {
  available: true,
  languages: ['zh-Hans-CN'],
  chineseAvailable: true,
  chineseLanguage: 'zh-Hans-CN'
}

function makeParsed(pages: ParsedPage[]): ParsedImport {
  return {
    kind: 'pdf',
    sourceKind: 'file',
    title: 'test.pdf',
    text: cleanText(pages.map((page) => page.text).join('\n\n')),
    pages,
    pageCount: pages.length,
    mimeType: 'application/pdf',
    images: [],
    warnings: []
  }
}

/** Pages 2 and 4 are flagged; pages 1 and 3 are ordinary prose. */
function flaggedDoc(): ParsedImport {
  return makeParsed([
    { page: 1, text: ORDINARY_ZH },
    { page: 2, text: MATH_PAGE },
    { page: 3, text: ORDINARY_EN },
    { page: 4, text: GARBLED_PAGE }
  ])
}

function makeRenderer() {
  const calls: number[][] = []
  const render = vi.fn(
    async (_data: Uint8Array, pages: number[]): Promise<PdfPageImage[]> => {
      calls.push([...pages])
      return pages.map((page) => ({
        page,
        data: new Uint8Array([1, 2, 3]),
        width: 10,
        height: 10,
        mimeType: 'image/png' as const
      }))
    }
  )
  return { calls, render }
}

function makeLocalOcr(
  availability: LocalOcrAvailability = CHINESE_OCR,
  recognized: (image: PdfPageImage) => string = (image) => `本地识别第 ${image.page} 页`
) {
  const detect = vi.fn(async () => availability)
  const recognize = vi.fn(async (image: PdfPageImage, _language: string | undefined) => recognized(image))
  const localOcr: PdfMathLocalOcr = { detect, recognize }
  return { localOcr, detect, recognize }
}

// ---------------------------------------------------------------------------
// Detection (pure)
// ---------------------------------------------------------------------------

describe('analyzePdfMathPageText', () => {
  it('flags a formula-only page with deterministic reasons and metrics', () => {
    const analysis = analyzePdfMathPageText(MATH_PAGE)

    expect(analysis.reasons).toEqual(['math-symbols', 'scattered-characters', 'few-words'])
    expect(analysis.metrics).toMatchObject({
      visibleChars: 41,
      garbledChars: 0,
      mathSymbols: 20,
      lexicalWords: 0,
      tokenCount: 41,
      singleCharTokens: 41
    })
    expect(analysis.metrics.mathSymbolRatio).toBeCloseTo(20 / 41)
    expect(analysis.metrics.singleCharRatio).toBe(1)
  })

  it.each([
    ['private-use characters', '\uE000'.repeat(5)],
    ['replacement characters', '\uFFFD'.repeat(5)],
    ['control characters', '\u0000'.repeat(5)],
    ['zero-width characters', '\u200B'.repeat(5)]
  ])('flags a page with too many %s', (_label, garbage) => {
    const analysis = analyzePdfMathPageText(`x = 1 内容 ${garbage}`)

    expect(analysis.reasons).toEqual(['garbled-characters'])
    expect(analysis.metrics.garbledChars).toBe(5)
    expect(analysis.metrics.visibleChars).toBe(10)
  })

  it('flags scattered single characters without triggering math-symbols', () => {
    const analysis = analyzePdfMathPageText(SCATTERED_PAGE)

    expect(analysis.reasons).toEqual(['scattered-characters'])
    expect(analysis.metrics.tokenCount).toBe(43)
    expect(analysis.metrics.lexicalWords).toBe(8)
    expect(analysis.metrics.mathSymbolRatio).toBeLessThan(PDF_MATH_THRESHOLDS.fewWordSymbolRatio)
  })

  it.each([
    ['Chinese prose', ORDINARY_ZH],
    ['English prose', ORDINARY_EN],
    ['prose with an inline formula', MIXED_PROSE],
    ['a numeric table', '1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20'],
    ['an empty page', ''],
    ['a whitespace-only page', '   \n\t  '],
    ['a short fragment', '12'],
    ['a page-number line', '第 3 页']
  ])('does not flag %s', (_label, text) => {
    expect(analyzePdfMathPageText(text).reasons).toEqual([])
  })

  it('honours threshold overrides', () => {
    const filtered = detectPdfMathPages([{ page: 1, text: MATH_PAGE }], {
      minVisibleChars: PDF_MATH_THRESHOLDS.minVisibleChars * 10_000
    })
    expect(filtered.pageNumbers).toEqual([])

    const relaxed = analyzePdfMathPageText(MATH_PAGE, {
      mathSymbolRatio: 1,
      fewWordSymbolRatio: 1
    })
    expect(relaxed.reasons).not.toContain('math-symbols')
    expect(relaxed.reasons).not.toContain('few-words')
    expect(relaxed.reasons).toContain('scattered-characters')
  })
})

describe('detectPdfMathPages', () => {
  it('reports flagged page numbers and reasons, falling back to array position', () => {
    const detection = detectPdfMathPages([
      { page: 1, text: ORDINARY_ZH },
      { text: MATH_PAGE }, // no page number -> index + 1 = 2
      { page: 3, text: '' },
      { page: 4, text: GARBLED_PAGE }
    ])

    expect(detection.pageNumbers).toEqual([2, 4])
    expect(detection.issues.map((issue) => issue.page)).toEqual([2, 4])
    expect(detection.issues[0]?.reasons).toEqual([
      'math-symbols',
      'scattered-characters',
      'few-words'
    ])
    expect(detection.issues[0]?.metrics.visibleChars).toBe(41)
    expect(detection.issues[1]?.reasons).toEqual(['garbled-characters'])
  })

  it('returns no issues for an empty document or an ordinary document', () => {
    expect(detectPdfMathPages([])).toEqual({ issues: [], pageNumbers: [] })
    expect(
      detectPdfMathPages([
        { page: 1, text: '' },
        { page: 2, text: ORDINARY_ZH },
        { page: 3, text: ORDINARY_EN }
      ]).pageNumbers
    ).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Rescue flow (fake rendering + fake OCR, no I/O)
// ---------------------------------------------------------------------------

describe('rescuePdfMathPages', () => {
  it('does nothing and returns the same snapshot when no page is flagged', async () => {
    const parsed = makeParsed([{ page: 1, text: ORDINARY_ZH }])
    const { calls, render } = makeRenderer()
    const { localOcr, detect } = makeLocalOcr()

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      renderPages: render,
      localOcr
    })

    expect(calls).toEqual([])
    expect(detect).not.toHaveBeenCalled()
    expect(result.parsed).toBe(parsed)
    expect(result.warnings).toEqual([])
    expect(result.detection.pageNumbers).toEqual([])
    expect(result.candidatePages).toEqual([])
    expect(result.attemptedPages).toEqual([])
    expect(result.rescuedPages).toEqual([])
    expect(result.remainingPages).toEqual([])
  })

  it('replaces flagged pages with provider OCR text, strips markup, and leaves input untouched', async () => {
    const parsed = makeParsed([
      { page: 1, text: ORDINARY_ZH },
      { page: 2, text: MATH_PAGE },
      { page: 3, text: ORDINARY_EN }
    ])
    const { calls, render } = makeRenderer()
    const { localOcr, detect, recognize } = makeLocalOcr()
    const provider = vi.fn(async (_image: PdfPageImage) => MARKUP_OCR)

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      renderPages: render,
      providerOcr: provider,
      localOcr
    })

    expect(calls).toEqual([[2]])
    expect(provider).toHaveBeenCalledTimes(1)
    expect(provider.mock.calls[0]?.[0]?.page).toBe(2)
    expect(detect).not.toHaveBeenCalled()
    expect(recognize).not.toHaveBeenCalled()

    expect(result.detection.pageNumbers).toEqual([2])
    expect(result.candidatePages).toEqual([2])
    expect(result.attemptedPages).toEqual([2])
    expect(result.rescuedPages).toEqual([2])
    expect(result.providerPages).toEqual([2])
    expect(result.localPages).toEqual([])
    expect(result.remainingPages).toEqual([])

    expect(result.parsed.pages[1]?.text).toBe('识别公式')
    expect(result.parsed.pages[0]?.text).toBe(ORDINARY_ZH)
    expect(result.parsed.pages[2]?.text).toBe(ORDINARY_EN)
    expect(result.parsed.text).toBe(cleanText([ORDINARY_ZH, '识别公式', ORDINARY_EN].join('\n\n')))
    expect(result.parsed.text).not.toContain('ref｜')
    expect(result.parsed.warnings).toEqual(result.warnings)
    expect(result.warnings).toContain('已通过 AI OCR 补全 1 页数学公式文本')

    // The input snapshot is not mutated.
    expect(parsed.pages[1]?.text).toBe(MATH_PAGE)
    expect(parsed.text).toContain(MATH_PAGE)
    expect(parsed.warnings).toEqual([])
  })

  it('falls back to local OCR when the provider throws', async () => {
    const parsed = flaggedDoc()
    const { calls, render } = makeRenderer()
    const { localOcr, detect, recognize } = makeLocalOcr(CHINESE_OCR, (image) =>
      `本地识别第 ${image.page} 页`
    )
    const provider = vi.fn(async () => {
      throw new Error('network down')
    })

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      renderPages: render,
      providerOcr: provider,
      localOcr
    })

    expect(calls).toEqual([[2, 4]])
    expect(provider).toHaveBeenCalledTimes(2)
    expect(detect).toHaveBeenCalledTimes(1)
    expect(recognize).toHaveBeenCalledTimes(2)
    expect(recognize.mock.calls[0]?.[1]).toBe('zh-Hans-CN')

    expect(result.providerPages).toEqual([])
    expect(result.localPages).toEqual([2, 4])
    expect(result.rescuedPages).toEqual([2, 4])
    expect(result.remainingPages).toEqual([])
    expect(result.parsed.pages[1]?.text).toBe('本地识别第 2 页')
    expect(result.parsed.pages[3]?.text).toBe('本地识别第 4 页')
    expect(result.parsed.pages[0]?.text).toBe(ORDINARY_ZH)

    const warnings = result.warnings.join('\n')
    expect(warnings).toContain('第 2 页 AI OCR 未完成')
    expect(warnings).toContain('第 4 页 AI OCR 未完成')
    expect(warnings).toContain('network down')
    expect(warnings).toContain('已通过本地 OCR 补全 2 页数学公式文本')
  })

  it('uses local OCR directly when no provider is supplied', async () => {
    const parsed = flaggedDoc()
    const { render } = makeRenderer()
    const { localOcr, detect, recognize } = makeLocalOcr()

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      renderPages: render,
      localOcr
    })

    expect(detect).toHaveBeenCalledTimes(1)
    expect(recognize).toHaveBeenCalledTimes(2)
    expect(result.providerPages).toEqual([])
    expect(result.localPages).toEqual([2, 4])
    expect(result.rescuedPages).toEqual([2, 4])
    expect(result.remainingPages).toEqual([])
    expect(result.parsed.pages[1]?.text).toBe('本地识别第 2 页')
    expect(result.parsed.pages[3]?.text).toBe('本地识别第 4 页')
  })

  it('keeps extracted text and flags pages when provider and local OCR both return nothing', async () => {
    const parsed = flaggedDoc()
    const { render } = makeRenderer()
    const { localOcr, detect, recognize } = makeLocalOcr(CHINESE_OCR, () => '   ')
    const provider = vi.fn(async () => '   ')

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      renderPages: render,
      providerOcr: provider,
      localOcr
    })

    expect(detect).toHaveBeenCalledTimes(1)
    expect(recognize).toHaveBeenCalledTimes(2)
    expect(result.providerPages).toEqual([])
    expect(result.localPages).toEqual([])
    expect(result.rescuedPages).toEqual([])
    expect(result.remainingPages).toEqual([2, 4])
    expect(result.parsed.pages[1]?.text).toBe(MATH_PAGE)
    expect(result.parsed.pages[3]?.text).toBe(GARBLED_PAGE)
    expect(result.parsed.text).toBe(parsed.text)

    const warnings = result.warnings.join('\n')
    expect(warnings).toContain('第 2 页 AI OCR 没有返回可用文本，已尝试本地 OCR')
    expect(warnings).toContain('第 4 页本地 OCR 没有返回可用文本，已保留提取文本')
    expect(warnings).toContain('第 2 页、第 4 页的数学公式 OCR 未完成，已保留提取文本')
    expect(result.parsed.warnings).toEqual(result.warnings)
    expect(parsed.warnings).toEqual([])
  })

  it('keeps extracted text and reports when local OCR is unavailable', async () => {
    const parsed = flaggedDoc()
    const { render } = makeRenderer()
    const { localOcr, detect, recognize } = makeLocalOcr({
      available: false,
      languages: [],
      chineseAvailable: false,
      reason: '本机未启用 Windows OCR'
    })

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      renderPages: render,
      localOcr
    })

    expect(detect).toHaveBeenCalledTimes(1)
    expect(recognize).not.toHaveBeenCalled()
    expect(result.rescuedPages).toEqual([])
    expect(result.remainingPages).toEqual([2, 4])
    expect(result.parsed.pages[1]?.text).toBe(MATH_PAGE)
    expect(result.parsed.pages[3]?.text).toBe(GARBLED_PAGE)
    expect(result.warnings.join('\n')).toContain('本机未启用 Windows OCR')
    expect(result.warnings.join('\n')).toContain('已保留提取文本')
    expect(result.parsed.warnings).toEqual(result.warnings)
  })

  it('keeps extracted text and reports when local OCR lacks a Chinese language pack', async () => {
    const parsed = flaggedDoc()
    const { render } = makeRenderer()
    const { localOcr, recognize } = makeLocalOcr({
      available: true,
      languages: ['en-US'],
      chineseAvailable: false,
      defaultLanguage: 'en-US'
    })

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      renderPages: render,
      localOcr
    })

    expect(recognize).not.toHaveBeenCalled()
    expect(result.rescuedPages).toEqual([])
    expect(result.remainingPages).toEqual([2, 4])
    expect(result.parsed.pages[1]?.text).toBe(MATH_PAGE)
    expect(result.warnings.join('\n')).toContain('本机未安装中文 OCR 语言包，已保留提取文本')
  })

  it('restricts rescue to the requested page range and reports excluded pages', async () => {
    const parsed = flaggedDoc()
    const { calls, render } = makeRenderer()
    const provider = vi.fn(async (image: PdfPageImage) => `OCR 第 ${image.page} 页`)

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      pageRange: '4',
      renderPages: render,
      providerOcr: provider
    })

    expect(calls).toEqual([[4]])
    expect(result.detection.pageNumbers).toEqual([2, 4])
    expect(result.candidatePages).toEqual([4])
    expect(result.attemptedPages).toEqual([4])
    expect(result.rescuedPages).toEqual([4])
    expect(result.remainingPages).toEqual([2])
    expect(result.providerPages).toEqual([4])
    expect(result.parsed.pages[1]?.text).toBe(MATH_PAGE)
    expect(result.parsed.pages[3]?.text).toBe('OCR 第 4 页')
    expect(result.warnings.join('\n')).toContain(
      '以下疑似数学公式页不在本次 OCR 页码范围内，已保留提取文本：第 2 页'
    )
  })

  it('reports an invalid page range without rendering or changing text', async () => {
    const parsed = flaggedDoc()
    const { calls, render } = makeRenderer()
    const provider = vi.fn(async () => '不应被调用')

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      pageRange: 'abc',
      renderPages: render,
      providerOcr: provider
    })

    expect(calls).toEqual([])
    expect(provider).not.toHaveBeenCalled()
    expect(result.candidatePages).toEqual([])
    expect(result.attemptedPages).toEqual([])
    expect(result.rescuedPages).toEqual([])
    expect(result.remainingPages).toEqual([2, 4])
    expect(result.parsed.pages[1]?.text).toBe(MATH_PAGE)
    expect(result.parsed.pages[3]?.text).toBe(GARBLED_PAGE)
    expect(result.warnings.join('\n')).toContain('PDF 数学公式页 OCR 页码范围无效')
    expect(result.parsed.warnings).toEqual(result.warnings)
  })

  it(`caps rescue at ${MAX_PDF_OCR_PAGES} pages per call and reports the rest`, async () => {
    const pages = Array.from({ length: MAX_PDF_OCR_PAGES + 1 }, (_, index) => ({
      page: index + 1,
      text: MATH_PAGE
    }))
    const parsed = makeParsed(pages)
    const { calls, render } = makeRenderer()
    const provider = vi.fn(async (image: PdfPageImage) => `OCR-${image.page}`)

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      renderPages: render,
      providerOcr: provider
    })

    expect(calls).toEqual([Array.from({ length: MAX_PDF_OCR_PAGES }, (_, index) => index + 1)])
    expect(result.detection.pageNumbers).toHaveLength(MAX_PDF_OCR_PAGES + 1)
    expect(result.candidatePages).toEqual(
      Array.from({ length: MAX_PDF_OCR_PAGES }, (_, index) => index + 1)
    )
    expect(result.attemptedPages).toHaveLength(MAX_PDF_OCR_PAGES)
    expect(result.rescuedPages).toHaveLength(MAX_PDF_OCR_PAGES)
    expect(result.remainingPages).toEqual([MAX_PDF_OCR_PAGES + 1])
    expect(result.providerPages).toHaveLength(MAX_PDF_OCR_PAGES)
    expect(provider).toHaveBeenCalledTimes(MAX_PDF_OCR_PAGES)
    expect(result.parsed.pages[0]?.text).toBe('OCR-1')
    expect(result.parsed.pages[MAX_PDF_OCR_PAGES]?.text).toBe(MATH_PAGE)
    expect(result.warnings.join('\n')).toContain(`超过单次 OCR 上限 ${MAX_PDF_OCR_PAGES} 页`)
    expect(result.parsed.warnings).toEqual(result.warnings)
  })

  it('keeps extracted text and warns when rendering fails', async () => {
    const parsed = flaggedDoc()
    const render = vi.fn(async () => {
      throw new Error('canvas exploded')
    })
    const provider = vi.fn(async () => '不应被调用')

    const result = await rescuePdfMathPages(parsed, new Uint8Array([1, 2, 3]), {
      renderPages: render,
      providerOcr: provider
    })

    expect(provider).not.toHaveBeenCalled()
    expect(result.candidatePages).toEqual([2, 4])
    expect(result.attemptedPages).toEqual([])
    expect(result.rescuedPages).toEqual([])
    expect(result.remainingPages).toEqual([2, 4])
    expect(result.parsed.pages[1]?.text).toBe(MATH_PAGE)
    expect(result.parsed.pages[3]?.text).toBe(GARBLED_PAGE)
    const warnings = result.warnings.join('\n')
    expect(warnings).toContain('PDF 数学公式页渲染失败，已保留提取文本：canvas exploded')
    expect(result.parsed.warnings).toEqual(result.warnings)
  })

  it('keeps extracted text and warns when the PDF data is empty', async () => {
    const parsed = flaggedDoc()
    const { calls, render } = makeRenderer()
    const provider = vi.fn(async () => '不应被调用')

    const result = await rescuePdfMathPages(parsed, new Uint8Array(0), {
      renderPages: render,
      providerOcr: provider
    })

    expect(calls).toEqual([])
    expect(provider).not.toHaveBeenCalled()
    expect(result.rescuedPages).toEqual([])
    expect(result.remainingPages).toEqual([2, 4])
    expect(result.parsed.pages[1]?.text).toBe(MATH_PAGE)
    expect(result.warnings.join('\n')).toContain('PDF 数据为空，无法渲染数学公式页，已保留提取文本')
  })
})
