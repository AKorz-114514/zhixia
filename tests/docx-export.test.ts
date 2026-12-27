import { describe, expect, it } from 'vitest'
import mammoth from 'mammoth'
import { fromBufferPromise } from 'yauzl'
import type { Entry } from 'yauzl'
import { buildDocx, imageDimensions } from '../src/core/export/docx'
import { createNoteManifest, emptyMetadata } from '../src/core/types'
import type { Block, BlockData, NotePackageData, SourceRecord } from '../src/core/types'

/* A real 1x1 transparent PNG. */
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function png1x1(): Uint8Array {
  return new Uint8Array(Buffer.from(PNG_1X1_BASE64, 'base64'))
}

function block(id: string, type: Block['type'], data: BlockData): Block {
  return { id, type, version: 1, data, sourceRefs: [], origin: 'user_edit' }
}

function makeRichPackage(): NotePackageData {
  const manifest = createNoteManifest('note-rich', '函数与极限笔记', {
    ...emptyMetadata(),
    subjects: ['数学'],
    tags: ['函数', '练习'],
    importance: 4,
    difficulty: 3,
    status: 'needs_review'
  })
  manifest.summary = '这是摘要内容。'

  const blocks: Block[] = [
    block('b1', 'heading', { text: '函数与极限', level: 1 }),
    block('b2', 'paragraph', { text: '这是正文段落。\n第二行内容。' }),
    block('b3', 'list', { ordered: false, items: ['第一项', '第二项'] }),
    block('b4', 'list', { ordered: true, items: ['有序一', '有序二'] }),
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
    block('b12', 'divider', {}),
    block('b13', 'paragraph', { text: '文字包含 <b>标签</b> 和 & 符号。' })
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
    assets: { 'assets/originals/pixel.png': png1x1() },
    snapshots: { 'snapshots/src_1.txt': '快照内容' }
  }
}

async function rawText(buffer: Buffer): Promise<string> {
  const result = await mammoth.extractRawText({ buffer })
  return result.value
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

function fakePng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8) // chunk length 13 + "IHDR"
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

describe('buildDocx', () => {
  it('builds a real docx with title, metadata, summary, blocks and sources in order', async () => {
    const buffer = await buildDocx(makeRichPackage())
    expect(buffer.subarray(0, 2).toString('latin1')).toBe('PK')

    const raw = await rawText(buffer)
    const expected = [
      '函数与极限笔记',
      '学科：数学',
      '标签：函数、练习',
      '重要度：4/5',
      '难度：3/5',
      '状态：待复核',
      '这是摘要内容。',
      '函数与极限',
      '这是正文段落。',
      '第二行内容。',
      '• 第一项',
      '• 第二项',
      '1. 有序一',
      '2. 有序二',
      '项目',
      '说明',
      'A项',
      '第一行',
      'B项',
      '例题 1',
      '1 + 1 等于多少？',
      'A. 一',
      'B. 二',
      'C. 三',
      'a^2 + b^2 = c^2',
      '勾股定理',
      'const a = 1',
      'console.log(a)',
      '学而时习之。',
      '提醒：注意复习。',
      '文字包含 <b>标签</b> 和 & 符号。',
      '参考来源',
      '函数参考资料',
      'https://example.com/functions',
      '2026-01-02T03:04:05.000Z',
      'snapshots/src_1.txt'
    ]
    for (const value of expected) expect(raw).toContain(value)

    // Answers and analysis are hidden by default.
    expect(raw).not.toContain('正确答案是 B 选项')
    expect(raw).not.toContain('一加一等于二。')
  })

  it('includes answers and analysis only when includeAnswers is true', async () => {
    const withAnswers = await buildDocx(makeRichPackage(), { includeAnswers: true })
    const raw = await rawText(withAnswers)
    expect(raw).toContain('答案：正确答案是 B 选项')
    expect(raw).toContain('解析：一加一等于二。')
  })

  it('omits the source appendix when includeSources is false', async () => {
    const buffer = await buildDocx(makeRichPackage(), { includeSources: false })
    const raw = await rawText(buffer)
    expect(raw).not.toContain('参考来源')
    expect(raw).not.toContain('函数参考资料')
    expect(raw).not.toContain('https://example.com/functions')
    expect(raw).not.toContain('snapshots/src_1.txt')
    expect(raw).toContain('函数与极限')
  })

  it('honors the title option and writes core properties, footer and media', async () => {
    const files = await readZip(await buildDocx(makeRichPackage(), { title: '自定义导出标题' }))
    const core = files['docProps/core.xml']?.toString('utf8') ?? ''
    expect(core).toContain('自定义导出标题')
    expect(core).not.toContain('函数与极限笔记')
    expect(core).toContain('知匣')
    expect(core).toContain('这是摘要内容。')

    const documentXml = files['word/document.xml']?.toString('utf8') ?? ''
    expect(documentXml).toContain('自定义导出标题')
    // Paragraph newlines are emitted as explicit Word line breaks.
    expect(documentXml).toMatch(/<w:br\s*\/>/)
    // Block text stays plain text (markup characters are XML-escaped, not interpreted).
    expect(documentXml).toContain('&lt;b&gt;标签&lt;/b&gt;')

    const stylesXml = files['word/styles.xml']?.toString('utf8') ?? ''
    expect(stylesXml).toContain('微软雅黑')
    expect(stylesXml).toContain('宋体')
    expect(stylesXml).toContain('Consolas')
    expect(stylesXml).toContain('w:styleId="CodeBlock"')
    expect(stylesXml).toContain('w:styleId="Normal"')

    const footerNames = Object.keys(files).filter(name => /^word\/footer\d*\.xml$/.test(name))
    expect(footerNames.length).toBeGreaterThan(0)
    const footerXml = footerNames.map(name => files[name]?.toString('utf8') ?? '').join('\n')
    expect(footerXml).toContain('PAGE')
    expect(footerXml).toContain('NUMPAGES')

    const mediaName = Object.keys(files).find(name => name.startsWith('word/media/'))
    expect(mediaName).toBeTruthy()
    expect(files[mediaName as string]?.equals(Buffer.from(png1x1()))).toBe(true)

    const raw = await rawText(await buildDocx(makeRichPackage(), { title: '自定义导出标题' }))
    expect(raw).toContain('自定义导出标题')
  })

  it('does not throw for missing, corrupt or unsupported assets and emits placeholders with alt text', async () => {
    const pkg = makeRichPackage()
    pkg.blocks = [
      block('m1', 'image', { assetPath: 'assets/missing.png', alt: '缺失图片' }),
      block('m2', 'image', { assetPath: 'assets/corrupt.png', alt: '损坏图片' }),
      block('m3', 'image', { assetPath: 'assets/photo.webp', alt: '网页图片' }),
      block('m4', 'image', { alt: '没有路径' }),
      block('m5', 'image', { assetPath: 'assets/truncated.png', alt: '无尺寸图片' })
    ]
    pkg.assets = {
      'assets/corrupt.png': new Uint8Array(Buffer.from('this is not an image', 'latin1')),
      'assets/photo.webp': new Uint8Array(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1')),
      // PNG signature only, no readable IHDR dimensions.
      'assets/truncated.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    }

    const buffer = await buildDocx(pkg)
    expect(buffer.subarray(0, 2).toString('latin1')).toBe('PK')
    const raw = await rawText(buffer)
    expect(raw).toContain('[图片无法显示] 缺失图片')
    expect(raw).toContain('资源文件缺失')
    expect(raw).toContain('[图片无法显示] 损坏图片')
    expect(raw).toContain('[图片无法显示] 网页图片')
    expect(raw).toContain('WebP 图片暂不支持嵌入')
    expect(raw).toContain('[图片无法显示] 没有路径')

    // An embeddable PNG without readable dimensions falls back to 520x320 px.
    const files = await readZip(buffer)
    const documentXml = files['word/document.xml']?.toString('utf8') ?? ''
    expect(documentXml).toContain('cx="4953000"') // 520px * 9525 EMU/px
    expect(documentXml).toContain('cy="3048000"') // 320px * 9525 EMU/px
  })

  it('handles a plain package without blocks, sources or assets', async () => {
    const manifest = createNoteManifest('note-plain', '纯文本笔记')
    const pkg: NotePackageData = {
      manifest,
      blocks: [],
      sources: [],
      relations: [],
      assets: {},
      snapshots: {}
    }

    const buffer = await buildDocx(pkg)
    expect(buffer.subarray(0, 2).toString('latin1')).toBe('PK')
    const raw = await rawText(buffer)
    expect(raw).toContain('纯文本笔记')
    expect(raw).toContain('状态：未整理')
    expect(raw).not.toContain('参考来源')
    expect(raw).not.toContain('摘要')
  })
})

describe('imageDimensions', () => {
  it('reads PNG IHDR dimensions', () => {
    expect(imageDimensions(fakePng(100, 60), 'image/png')).toEqual({ width: 100, height: 60 })
    expect(imageDimensions(fakePng(1, 1), 'image/png')).toEqual({ width: 1, height: 1 })
    expect(imageDimensions(png1x1())).toEqual({ width: 1, height: 1 })
  })

  it('reads JPEG SOF dimensions', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80])
    expect(imageDimensions(jpeg, 'image/jpeg')).toEqual({ width: 640, height: 480 })
    expect(imageDimensions(jpeg)).toEqual({ width: 640, height: 480 })
  })

  it('returns null for unknown, mismatched or malformed data', () => {
    expect(imageDimensions(new Uint8Array(0), 'image/png')).toBeNull()
    expect(imageDimensions(new Uint8Array([1, 2, 3, 4]), 'image/png')).toBeNull()
    expect(imageDimensions(new Uint8Array([1, 2, 3, 4]), 'image/webp')).toBeNull()
    expect(imageDimensions(fakePng(100, 60), 'image/jpeg')).toBeNull()
    expect(imageDimensions(fakePng(0, 60), 'image/png')).toBeNull()
  })
})
