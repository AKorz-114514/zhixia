import { describe, expect, it } from 'vitest'
import { applyAsrTranscript, applyOcrPages, stripOcrMarkup } from '../src/core/importers/media'
import type { ParsedImport } from '../src/core/importers/types'

function parsed(overrides: Partial<ParsedImport> = {}): ParsedImport {
  return {
    kind: 'pdf',
    sourceKind: 'file',
    title: '扫描资料',
    text: '',
    pages: [],
    mimeType: 'application/pdf',
    images: [],
    warnings: ['未提取到文本，已保留原始文件'],
    needsOcr: true,
    ...overrides
  }
}

describe('OCR markup and snapshot application', () => {
  it('removes ref tags and coordinate boxes but keeps user text', () => {
    const raw =
      '<｜ref｜>第一章<｜/ref｜>\n<｜box｜>[[52, 40, 948, 96]]<｜/box｜>\n函数描述变量关系。'
    expect(stripOcrMarkup(raw)).toBe('第一章\n\n函数描述变量关系。')
  })

  it('converts zero-based page indexes, cleans text, and clears the OCR warning', () => {
    const next = applyOcrPages(parsed(), {
      id: 'ocr_test',
      purpose: 'text_recognition',
      pageCount: 2,
      pages: [
        { index: 0, text: '<｜ref｜>第一页<｜/ref｜>', finishReason: 'stop' },
        { index: 1, text: '第二页', finishReason: 'length' }
      ]
    })
    expect(next.needsOcr).toBe(false)
    expect(next.pageCount).toBe(2)
    expect(next.pages).toEqual([
      { page: 1, text: '第一页' },
      { page: 2, text: '第二页' }
    ])
    expect(next.text).toBe('第一页\n\n第二页')
    expect(next.warnings).toEqual(['已通过 DeepSeek OCR 识别 2 页'])
  })

  it('keeps existing warnings and ignores empty OCR pages', () => {
    const next = applyOcrPages(parsed({ warnings: ['原文件较大'] }), {
      id: 'ocr_test',
      purpose: 'text_recognition',
      pageCount: 2,
      pages: [
        { index: 0, text: '' },
        { index: 1, text: '只有第二页有字' }
      ]
    })
    expect(next.pages).toEqual([{ page: 2, text: '只有第二页有字' }])
    expect(next.pageCount).toBe(2)
    expect(next.warnings).toEqual(['原文件较大', '已通过 DeepSeek OCR 识别 1 页'])
  })

  it('merges OCR pages into a mixed PDF without replacing existing text pages', () => {
    const images = [{ fileName: 'scan.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) }]
    const original = parsed({
      title: '混合文档',
      author: '测试作者',
      text: '第一页原有文本\n\n第三页原有文本',
      pages: [
        { page: 1, text: '第一页原有文本' },
        { page: 2, text: '' },
        { page: 3, text: '第三页原有文本' }
      ],
      pageCount: 3,
      images,
      ocrPageNumbers: [2, 3],
      warnings: ['第 2 页无文本，检测到图像，需要 OCR', '第 3 页无文本，检测到图像，需要 OCR']
    })
    const next = applyOcrPages(original, {
      id: 'ocr_mixed',
      purpose: 'text_recognition',
      pageCount: 3,
      pages: [
        { index: 1, text: '<｜ref｜>OCR 第二页<｜/ref｜>', finishReason: 'stop' },
        { index: 2, text: 'OCR 第三页不应覆盖原文本', finishReason: 'stop' }
      ]
    })

    expect(next.pages).toEqual([
      { page: 1, text: '第一页原有文本' },
      { page: 2, text: 'OCR 第二页' },
      { page: 3, text: '第三页原有文本' }
    ])
    expect(next.text).toBe('第一页原有文本\n\nOCR 第二页\n\n第三页原有文本')
    expect(next.pageCount).toBe(3)
    expect(next.needsOcr).toBe(false)
    expect(next.ocrPageNumbers).toEqual([2, 3])
    // Source metadata and unrelated fields survive the merge.
    expect(next.kind).toBe('pdf')
    expect(next.sourceKind).toBe('file')
    expect(next.title).toBe('混合文档')
    expect(next.author).toBe('测试作者')
    expect(next.mimeType).toBe('application/pdf')
    expect(next.images).toBe(images)
    // Stale per-page OCR warnings are replaced by the result warning.
    expect(next.warnings).toEqual(['已通过 DeepSeek OCR 识别 2 页，已补全 1 页无文本页'])
  })

  it('keeps original pages missing from OCR and ignores OCR pages outside ocrPageNumbers', () => {
    const original = parsed({
      text: '第一页原有文本',
      pages: [
        { page: 1, text: '第一页原有文本' },
        { page: 2, text: '' }
      ],
      pageCount: 2,
      ocrPageNumbers: [2],
      warnings: ['第 2 页无文本，检测到图像，需要 OCR']
    })
    const next = applyOcrPages(original, {
      id: 'ocr_mixed',
      purpose: 'text_recognition',
      pageCount: 2,
      pages: [
        { index: 0, text: 'OCR 第一页', finishReason: 'stop' },
        { index: 2, text: 'OCR 第三页', finishReason: 'stop' }
      ]
    })

    // Page 2 had no OCR result and page 1 is not an OCR target: both stay put.
    expect(next.pages).toEqual([
      { page: 1, text: '第一页原有文本' },
      { page: 2, text: '' }
    ])
    expect(next.text).toBe('第一页原有文本')
    expect(next.needsOcr).toBe(false)
    expect(next.warnings).toEqual(['已通过 DeepSeek OCR 识别 2 页，已补全 0 页无文本页'])
  })
})

describe('ASR snapshot application', () => {
  it('stores the transcript as page 1 and records the duration', () => {
    const next = applyAsrTranscript(
      parsed({
        kind: 'audio',
        sourceKind: 'audio',
        title: '课堂录音',
        mimeType: 'audio/ogg',
        warnings: ['音频仅保存原文件，未启用语音转写']
      }),
      { requestId: 'asr_test', text: '  今天的内容是极限。  ', durationMs: 12_300 }
    )
    expect(next.text).toBe('今天的内容是极限。')
    expect(next.pages).toEqual([{ page: 1, text: '今天的内容是极限。' }])
    expect(next.needsOcr).toBe(false)
    expect(next.warnings).toEqual(['已通过 DeepSeek ASR 转写，12 秒'])
  })

  it('returns the original snapshot when the transcript is empty', () => {
    const original = parsed({ kind: 'audio', sourceKind: 'audio', warnings: ['音频仅保存原文件'] })
    expect(applyAsrTranscript(original, { requestId: '', text: '  ', durationMs: 0 })).toBe(original)
  })
})
