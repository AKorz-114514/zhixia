import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  MAX_PDF_OCR_PAGES,
  MAX_PDF_RENDER_EDGE_PX,
  PageSelectionError,
  computeRenderScale,
  parsePageSelection,
  renderPdfPagesToPng
} from '../src/core/importers/pdf-pages.js'

const fixturePath = fileURLToPath(new URL('../fixtures/proposal.pdf', import.meta.url))
// fixtures/proposal.pdf ships with the repo. If it is ever removed the render
// tests below are skipped rather than silently replaced by a synthetic PDF.
const hasFixture = existsSync(fixturePath)

function expectPageSelectionError(fn: () => unknown): PageSelectionError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(PageSelectionError)
    return error as PageSelectionError
  }
  throw new Error('expected a PageSelectionError')
}

describe('parsePageSelection', () => {
  it('returns undefined when no selection was specified', () => {
    expect(parsePageSelection(undefined, 10)).toBeUndefined()
    expect(parsePageSelection(null, 10)).toBeUndefined()
    expect(parsePageSelection('', 10)).toBeUndefined()
    expect(parsePageSelection('   \t\n ', 10)).toBeUndefined()
  })

  it('parses single pages and inclusive ranges in ascending order', () => {
    expect(parsePageSelection('1,3-5', 10)).toEqual([1, 3, 4, 5])
    expect(parsePageSelection('7', 10)).toEqual([7])
    expect(parsePageSelection(' 1 , 3 - 5 , 7 ', 10)).toEqual([1, 3, 4, 5, 7])
  })

  it('deduplicates overlapping and repeated page numbers', () => {
    expect(parsePageSelection('5,1,3-4,3,1-2', 10)).toEqual([1, 2, 3, 4, 5])
    expect(parsePageSelection('2,2,2-2', 10)).toEqual([2])
  })

  it('ignores pages outside 1..pageCount', () => {
    expect(parsePageSelection('0,2,11', 10)).toEqual([2])
    expect(parsePageSelection('8-12', 10)).toEqual([8, 9, 10])
    expect(parsePageSelection('100', 10)).toEqual([])
    expect(parsePageSelection('0-0', 10)).toEqual([])
  })

  it('returns an empty list when the PDF has no pages', () => {
    expect(parsePageSelection('1-3', 0)).toEqual([])
  })

  it('allows up to the cap and counts unique pages only', () => {
    expect(MAX_PDF_OCR_PAGES).toBe(40)
    expect(parsePageSelection('1-40', 100)).toHaveLength(MAX_PDF_OCR_PAGES)
    expect(parsePageSelection('1-25,1-25', 100)).toHaveLength(25)
  })

  it('rejects selections above the page cap', () => {
    const error = expectPageSelectionError(() => parsePageSelection('1-41', 100))
    expect(error.name).toBe('PageSelectionError')
    expect(error.code).toBe('TOO_MANY_PAGES')
    expect(error.message).toContain(String(MAX_PDF_OCR_PAGES))

    // Adjacent, non-overlapping intervals are merged before counting.
    const split = expectPageSelectionError(() => parsePageSelection('1-20,21-60', 100))
    expect(split.code).toBe('TOO_MANY_PAGES')
  })

  it('rejects malformed selections with a readable error', () => {
    for (const input of ['abc', '1-', '-1', '1--3', '1,,3', '1,2,x', '1-3-5', '3-1', '1,']) {
      const error = expectPageSelectionError(() => parsePageSelection(input, 10))
      expect(error.code).toBe('INVALID_FORMAT')
      expect(error.message).toContain('页码')
    }
  })

  it('rejects a nonsense pageCount', () => {
    const error = expectPageSelectionError(() => parsePageSelection('1', -1))
    expect(error.code).toBe('INVALID_PAGE_COUNT')
    expect(expectPageSelectionError(() => parsePageSelection('1', 1.5)).code).toBe(
      'INVALID_PAGE_COUNT'
    )
  })
})

describe('computeRenderScale', () => {
  it('keeps the requested scale when the page fits under the pixel cap', () => {
    expect(computeRenderScale(612, 792, 1.6)).toBeCloseTo(1.6)
    expect(computeRenderScale(100, 200, 3, 4000)).toBe(3)
  })

  it('shrinks the scale so the longest edge stays within the cap', () => {
    const scale = computeRenderScale(1000, 2000, 4)
    expect(scale).toBeCloseTo(MAX_PDF_RENDER_EDGE_PX / 2000)
    expect(2000 * scale).toBeLessThanOrEqual(MAX_PDF_RENDER_EDGE_PX)
    expect(1000 * scale).toBeLessThanOrEqual(MAX_PDF_RENDER_EDGE_PX)
  })

  it('rejects invalid scale, size and cap values', () => {
    expect(() => computeRenderScale(100, 100, 0)).toThrow(/缩放比例/)
    expect(() => computeRenderScale(100, 100, Number.NaN)).toThrow(/缩放比例/)
    expect(() => computeRenderScale(0, 100, 1)).toThrow(/页面尺寸/)
    expect(() => computeRenderScale(100, 100, 1, 0)).toThrow(/像素上限/)
  })
})

describe('renderPdfPagesToPng validation', () => {
  it('returns an empty list when no pages are requested', async () => {
    await expect(renderPdfPagesToPng(new Uint8Array([1]), [])).resolves.toEqual([])
  })

  it('rejects invalid page numbers before loading the PDF', async () => {
    await expect(renderPdfPagesToPng(new Uint8Array([1]), [0])).rejects.toThrow(/页码无效/)
    await expect(renderPdfPagesToPng(new Uint8Array([1]), [1.5])).rejects.toThrow(/页码无效/)
  })

  it('rejects more pages than the OCR cap', async () => {
    const pages = Array.from({ length: MAX_PDF_OCR_PAGES + 1 }, (_, index) => index + 1)
    await expect(renderPdfPagesToPng(new Uint8Array([1]), pages)).rejects.toThrow(
      PageSelectionError
    )
  })

  it('rejects an empty PDF payload', async () => {
    await expect(renderPdfPagesToPng(new Uint8Array(), [1])).rejects.toThrow(/为空/)
  })

  it('rejects an invalid scale', async () => {
    await expect(renderPdfPagesToPng(new Uint8Array([1]), [1], { scale: 0 })).rejects.toThrow(
      /缩放比例/
    )
  })
})

const describeWithFixture = hasFixture ? describe : describe.skip

describeWithFixture('renderPdfPagesToPng (fixtures/proposal.pdf)', () => {
  it('renders page 1 to a PNG and leaves the input buffer untouched', async () => {
    const input = new Uint8Array(readFileSync(fixturePath))
    const lengthBefore = input.byteLength

    const images = await renderPdfPagesToPng(input, [1])

    // pdf.js may transfer the buffer it is given; the caller's copy must survive.
    expect(input.byteLength).toBe(lengthBefore)

    expect(images).toHaveLength(1)
    const image = images[0]
    expect(image.page).toBe(1)
    expect(image.mimeType).toBe('image/png')
    expect(image.width).toBeGreaterThan(0)
    expect(image.height).toBeGreaterThan(0)
    expect(image.width).toBeLessThanOrEqual(MAX_PDF_RENDER_EDGE_PX)
    expect(image.height).toBeLessThanOrEqual(MAX_PDF_RENDER_EDGE_PX)
    expect(Array.from(image.data.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect(image.data.length).toBeGreaterThan(8)
  })

  it('names the page when a requested page is out of range', async () => {
    const input = new Uint8Array(readFileSync(fixturePath))
    await expect(renderPdfPagesToPng(input, [999999])).rejects.toThrow(/第 999999 页渲染失败/)
  })
})
