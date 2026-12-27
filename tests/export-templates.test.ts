import { describe, expect, it } from 'vitest'
import mammoth from 'mammoth'
import { fromBufferPromise } from 'yauzl'
import type { Entry } from 'yauzl'
import { buildDocx } from '../src/core/export/docx'
import { renderNoteHtml } from '../src/main/print-html'
import {
  DEFAULT_EXPORT_TEMPLATE,
  EXPORT_TEMPLATES,
  EXPORT_TEMPLATE_LABELS,
  isExportTemplate,
  normalizeExportTemplate
} from '../src/core/export/template'
import { createNoteManifest, emptyMetadata } from '../src/core/types'
import type { Block, BlockData, NotePackageData, SourceRecord } from '../src/core/types'

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function block(id: string, type: Block['type'], data: BlockData): Block {
  return { id, type, version: 1, data, sourceRefs: [], origin: 'user_edit' }
}

function makeRichPackage(): NotePackageData {
  const manifest = createNoteManifest('note-templates', '导出模板测试笔记', {
    ...emptyMetadata(),
    subjects: ['数学'],
    tags: ['函数', '复习'],
    importance: 4,
    difficulty: 3,
    status: 'approved'
  })
  manifest.summary = '这是用于模板测试的摘要。'

  const blocks: Block[] = [
    block('b1', 'heading', { text: '函数与极限', level: 1 }),
    block('b2', 'heading', { text: '极限的定义', level: 2 }),
    block('b3', 'paragraph', { text: '这是正文段落。\n第二行内容，包含 <b>标签</b> 与 & 符号。' }),
    block('b4', 'list', { ordered: true, items: ['第一项', '第二项'] }),
    block('b5', 'table', { header: ['项目', '说明'], rows: [['A项', '第一行'], ['B项']] }),
    block('b6', 'question', {
      title: '例题 1',
      stem: '1 + 1 等于多少？',
      options: ['一', '二', '三'],
      answer: '正确答案是 B 选项',
      analysis: '一加一等于二。'
    }),
    block('b7', 'image', { assetPath: 'assets/originals/pixel.png', alt: '测试图片', caption: '图 1 测试图片' }),
    block('b8', 'formula', { latex: 'a^2 + b^2 = c^2', display: true, caption: '勾股定理' }),
    block('b9', 'code', { text: 'const a = 1\nconsole.log(a)', language: 'ts' }),
    block('b10', 'quote', { text: '学而时习之。', title: '引用' }),
    block('b11', 'callout', { tone: 'warning', text: '注意复习。', title: '提醒' }),
    block('b12', 'divider', {})
  ]

  const sources: SourceRecord[] = [
    {
      id: 'src-1',
      kind: 'url',
      uri: 'https://example.com/functions',
      title: '函数参考资料',
      author: '佚名',
      retrievedAt: '2026-01-02T03:04:05.000Z',
      contentHash: 'abc123',
      snapshot: 'snapshots/src_1.txt'
    }
  ]

  return {
    manifest,
    blocks,
    sources,
    relations: [],
    assets: { 'assets/originals/pixel.png': new Uint8Array(Buffer.from(PNG_1X1_BASE64, 'base64')) },
    snapshots: { 'snapshots/src_1.txt': '快照内容' }
  }
}

async function rawText(buffer: Buffer): Promise<string> {
  return (await mammoth.extractRawText({ buffer })).value
}

async function readZip(buffer: Buffer): Promise<Record<string, Buffer>> {
  const zip = await fromBufferPromise(buffer, { lazyEntries: true })
  const files: Record<string, Buffer> = {}
  await new Promise<void>((resolve, reject) => {
    zip.on('entry', (entry: Entry) => {
      if (entry.fileName.endsWith('/')) {
        zip.readEntry()
        return
      }
      zip.openReadStream(entry, (error, stream) => {
        if (error) {
          reject(error)
          return
        }
        const chunks: Buffer[] = []
        stream.on('data', (chunk: Buffer) => chunks.push(chunk))
        stream.on('end', () => {
          files[entry.fileName] = Buffer.concat(chunks)
          zip.readEntry()
        })
        stream.on('error', reject)
      })
    })
    zip.on('end', () => resolve())
    zip.on('error', reject)
    zip.readEntry()
  })
  zip.close()
  return files
}

const HTML_CONTENT_MARKERS = [
  '函数与极限',
  '极限的定义',
  '这是正文段落。',
  '第二行内容',
  '第一项',
  '第二项',
  'A项',
  'B项',
  '1 + 1 等于多少？',
  '正确答案是 B 选项',
  '一加一等于二。',
  '测试图片',
  '图 1 测试图片',
  'a^2 + b^2 = c^2',
  'const a = 1',
  '学而时习之。',
  '注意复习。',
  '函数参考资料',
  'https://example.com/functions',
  '佚名',
  '抓取 2026-01-02'
]

const DOCX_CONTENT_MARKERS = [
  '函数与极限',
  '极限的定义',
  '这是正文段落。',
  '第一项',
  '第二项',
  'A项',
  '1 + 1 等于多少？',
  '正确答案是 B 选项',
  '一加一等于二。',
  'a^2 + b^2 = c^2',
  '学而时习之。',
  '注意复习。',
  '函数参考资料',
  'https://example.com/functions'
]

describe('export templates metadata', () => {
  it('exposes three labeled templates with standard as the default', () => {
    expect(EXPORT_TEMPLATES).toEqual(['standard', 'study', 'exam'])
    expect(DEFAULT_EXPORT_TEMPLATE).toBe('standard')
    expect(Object.keys(EXPORT_TEMPLATE_LABELS)).toEqual([...EXPORT_TEMPLATES])
    expect(normalizeExportTemplate(undefined)).toBe('standard')
    expect(normalizeExportTemplate('study')).toBe('study')
    expect(normalizeExportTemplate('exam')).toBe('exam')
    expect(normalizeExportTemplate('unknown')).toBe('standard')
    expect(isExportTemplate('standard')).toBe(true)
    expect(isExportTemplate('poster')).toBe(false)
  })
})

describe('renderNoteHtml templates', () => {
  const pkg = makeRichPackage()

  it('keeps the standard template as the default', () => {
    const html = renderNoteHtml(pkg)
    expect(html).toContain('data-export-template="standard"')
    expect(html).toContain('<body class="template-standard">')
    expect(html).toContain('margin: 0.7in 0.65in;')
    expect(html).toContain('font-size: 10.5pt; line-height: 1.72;')
    expect(html).not.toContain('body.template-study')
    expect(html).not.toContain('body.template-exam')
  })

  it('renders distinct study and exam styles', () => {
    const study = renderNoteHtml(pkg, 'study')
    expect(study).toContain('data-export-template="study"')
    expect(study).toContain('<body class="template-study">')
    expect(study).toContain('body.template-study')
    expect(study).toContain('counter-increment: chapter')
    expect(study).toContain('h3::before { content: counter(chapter) "." counter(section)')
    expect(study).toContain('font-size: 11.5pt; line-height: 2.02;')
    expect(study).toContain('margin: 0.8in 0.72in;')

    const exam = renderNoteHtml(pkg, 'exam')
    expect(exam).toContain('data-export-template="exam"')
    expect(exam).toContain('<body class="template-exam">')
    expect(exam).toContain('body.template-exam')
    expect(exam).toContain('font-size: 9.5pt; line-height: 1.45;')
    expect(exam).toContain('.answer { margin-top: 4px; padding: 3px 6px; background: #eaf7ef;')
    expect(exam).toContain('margin: 0.5in 0.55in;')

    expect(study).not.toBe(exam)
  })

  it('presents identical note content and sources in every template', () => {
    const pageContent = (template: 'standard' | 'study' | 'exam') => {
      const html = renderNoteHtml(pkg, template)
      const start = html.indexOf('<div class="page">')
      expect(start).toBeGreaterThan(0)
      return html.slice(start)
    }
    const standard = pageContent('standard')
    expect(pageContent('study')).toBe(standard)
    expect(pageContent('exam')).toBe(standard)

    for (const template of EXPORT_TEMPLATES) {
      const html = renderNoteHtml(pkg, template)
      for (const marker of HTML_CONTENT_MARKERS) expect(html).toContain(marker)
    }
  })

  it('falls back to standard for unknown runtime values', () => {
    const html = renderNoteHtml(pkg, 'poster' as never)
    expect(html).toContain('data-export-template="standard"')
    expect(html).toBe(renderNoteHtml(pkg))
  })
})

describe('buildDocx templates', () => {
  const pkg = makeRichPackage()

  it('uses the standard theme by default and for unknown values', async () => {
    const files = await readZip(await buildDocx(pkg))
    const xml = files['word/document.xml'].toString('utf8')
    const styles = files['word/styles.xml'].toString('utf8')
    expect(xml).toContain('w:top="1440"')
    expect(xml).toContain('w:left="1440"')
    expect(styles).toContain('w:sz w:val="21"')
    expect(styles).toContain('1F4E79')

    const fallback = await readZip(await buildDocx(pkg, { template: 'poster' as never }))
    expect(fallback['word/document.xml'].toString('utf8')).toBe(xml)
    expect(fallback['word/styles.xml'].toString('utf8')).toBe(styles)
  })

  it('applies study and exam themes while preserving all content', async () => {
    const standard = await buildDocx(pkg, { includeAnswers: true })
    const studyZip = await readZip(await buildDocx(pkg, { includeAnswers: true, template: 'study' }))
    const examZip = await readZip(await buildDocx(pkg, { includeAnswers: true, template: 'exam' }))
    const studyText = await rawText(await buildDocx(pkg, { includeAnswers: true, template: 'study' }))
    const examText = await rawText(await buildDocx(pkg, { includeAnswers: true, template: 'exam' }))
    const standardText = await rawText(standard)

    expect(studyText).toBe(standardText)
    expect(examText).toBe(standardText)
    for (const marker of DOCX_CONTENT_MARKERS) {
      expect(standardText).toContain(marker)
      expect(studyText).toContain(marker)
      expect(examText).toContain(marker)
    }

    const studyStyles = studyZip['word/styles.xml'].toString('utf8')
    const studyXml = studyZip['word/document.xml'].toString('utf8')
    expect(studyStyles).toContain('0E6F73')
    expect(studyStyles).toContain('w:sz w:val="22"')
    expect(studyXml).toContain('w:line="440"')
    // Compact sources: smaller runs than standard (19).
    expect(studyXml).toContain('w:sz w:val="17"')

    const examXml = examZip['word/document.xml'].toString('utf8')
    const examStyles = examZip['word/styles.xml'].toString('utf8')
    expect(examXml).toContain('w:top="1024"')
    expect(examXml).toContain('w:left="1134"')
    expect(examXml).toContain('w:right="1134"')
    expect(examStyles).toContain('w:sz w:val="19"')
    expect(examStyles).toContain('w:line="300"')
    // Exam boxes answers and analyses with shading; standard/study do not.
    expect(examXml).toContain('EAF7EF')
    expect(examXml).toContain('F7F9FC')
    const standardXml = (await readZip(standard))['word/document.xml'].toString('utf8')
    expect(standardXml).not.toContain('EAF7EF')
    expect(studyXml).not.toContain('EAF7EF')
  })

  it('keeps sources in study/exam compact themes and respects includeSources', async () => {
    for (const template of EXPORT_TEMPLATES) {
      const withSources = await rawText(await buildDocx(pkg, { template }))
      expect(withSources).toContain('函数参考资料')
      const withoutSources = await rawText(await buildDocx(pkg, { template, includeSources: false }))
      expect(withoutSources).not.toContain('函数参考资料')
    }
  })
})
