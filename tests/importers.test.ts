import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { ZipFile } from 'yazl'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ImportError,
  detectImportKind,
  fetchWebPage,
  parseDocx,
  parseFile,
  parseHtml,
  parseImage,
  parsePdf,
  parseText,
  placeholderImport,
  type ParsedImport
} from '../src/core/importers/index.js'

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url))))
}

const encoder = new TextEncoder()

async function expectImportError(promise: Promise<unknown>, code: string): Promise<ImportError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ImportError)
    const importError = error as ImportError
    expect(importError.name).toBe('ImportError')
    expect(importError.code).toBe(code)
    return importError
  }
  throw new Error(`expected ImportError with code ${code}`)
}

// ---------------------------------------------------------------------------
// Synthetic fixtures
// ---------------------------------------------------------------------------

function xmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function paragraph(text: string): string {
  return `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`
}

function heading(text: string): string {
  return `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`
}

async function makeDocx(options: {
  title?: string
  author?: string
  bodyXml: string
  media?: Array<{ name: string; data: Buffer }>
}): Promise<Uint8Array> {
  const zip = new ZipFile()

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`

  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
  </w:style>
</w:styles>`

  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${xmlEscape(options.title ?? '')}</dc:title>
  <dc:creator>${xmlEscape(options.author ?? '')}</dc:creator>
</cp:coreProperties>`

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${options.bodyXml}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
  </w:body>
</w:document>`

  zip.addBuffer(Buffer.from(contentTypes, 'utf8'), '[Content_Types].xml')
  zip.addBuffer(Buffer.from(rootRels, 'utf8'), '_rels/.rels')
  zip.addBuffer(Buffer.from(documentRels, 'utf8'), 'word/_rels/document.xml.rels')
  zip.addBuffer(Buffer.from(styles, 'utf8'), 'word/styles.xml')
  zip.addBuffer(Buffer.from(core, 'utf8'), 'docProps/core.xml')
  zip.addBuffer(Buffer.from(documentXml, 'utf8'), 'word/document.xml')
  for (const media of options.media ?? []) {
    zip.addBuffer(media.data, `word/media/${media.name}`)
  }
  zip.end()

  const chunks: Buffer[] = []
  for await (const chunk of zip.outputStream) {
    chunks.push(Buffer.from(chunk as unknown as Uint8Array))
  }
  return new Uint8Array(Buffer.concat(chunks))
}

/** Builds a minimal valid one-page PDF with no text operators. */
function makeBlankPdf(): Uint8Array {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>'
  ]
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(pdf.length)
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefStart = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  return encoder.encode(pdf)
}

/** Builds a minimal PDF from object bodies; object numbers are index + 1. */
function makePdf(objects: Array<string | Uint8Array>): Uint8Array {
  const chunks: Buffer[] = []
  let length = 0
  const push = (part: string | Uint8Array): void => {
    const buffer = typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part)
    chunks.push(buffer)
    length += buffer.length
  }
  push('%PDF-1.4\n')
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(length)
    push(`${index + 1} 0 obj\n`)
    push(body)
    push('\nendobj\n')
  })
  const xrefStart = length
  push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`)
  for (const offset of offsets) push(`${String(offset).padStart(10, '0')} 00000 n \n`)
  push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`)
  return new Uint8Array(Buffer.concat(chunks))
}

function pdfStream(dict: string, data: Uint8Array): Uint8Array {
  return Buffer.concat([
    Buffer.from(`${dict}\nstream\n`, 'latin1'),
    Buffer.from(data),
    Buffer.from('\nendstream', 'latin1')
  ])
}

function contentStream(operators: string): Uint8Array {
  const data = Buffer.from(operators, 'latin1')
  return pdfStream(`<< /Length ${data.length} >>`, data)
}

/**
 * Four-page PDF: page 1 text, page 2 a 1x1 image with no text, page 3 a
 * genuinely blank page, page 4 text.
 */
function makeMixedPdf(): Uint8Array {
  const textPage = (contents: number): string =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 10 0 R >> >> /Contents ${contents} 0 R >>`
  return makePdf([
    '<< /Type /Catalog /Pages 2 0 R >>', // 1
    '<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R 8 0 R] /Count 4 >>', // 2
    textPage(4), // 3: page 1
    contentStream('BT /F1 12 Tf 20 100 Td (Mixed page one) Tj ET'), // 4
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Im1 11 0 R >> >> /Contents 6 0 R >>', // 5: page 2
    contentStream('q 100 0 0 100 20 20 cm /Im1 Do Q'), // 6
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>', // 7: page 3 (blank)
    textPage(9), // 8: page 4
    contentStream('BT /F1 12 Tf 20 100 Td (Last page) Tj ET'), // 9
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', // 10
    pdfStream(
      '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>',
      new Uint8Array([0x80])
    ) // 11
  ])
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const ZIP_SIGNATURE = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
const JPEG_SIGNATURE = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
const GIF_SIGNATURE = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
const WEBP_SIGNATURE = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])

// ---------------------------------------------------------------------------
// detectImportKind
// ---------------------------------------------------------------------------

describe('detectImportKind', () => {
  it('detects PDF by magic bytes or extension', () => {
    expect(detectImportKind('paper.pdf', encoder.encode('%PDF-1.7 ...'))).toBe('pdf')
    expect(detectImportKind('noext', encoder.encode('%PDF-1.4 body'))).toBe('pdf')
    expect(detectImportKind('leading-junk.pdf', encoder.encode('junk junk %PDF-1.5'))).toBe('pdf')
    expect(detectImportKind('renamed.txt', encoder.encode('%PDF-1.4 body'))).toBe('pdf')
    expect(detectImportKind('not-really.pdf', encoder.encode('hello'))).toBe('pdf')
    expect(detectImportKind('x.pdf', new Uint8Array(0))).toBe('pdf')
  })

  it('detects image formats by magic bytes and extension', () => {
    expect(detectImportKind('a.png', PNG_SIGNATURE)).toBe('image')
    expect(detectImportKind('a.bin', PNG_SIGNATURE)).toBe('image')
    expect(detectImportKind('a.jpg', JPEG_SIGNATURE)).toBe('image')
    expect(detectImportKind('a.gif', GIF_SIGNATURE)).toBe('image')
    expect(detectImportKind('a.webp', WEBP_SIGNATURE)).toBe('image')
    expect(detectImportKind('a.txt', JPEG_SIGNATURE)).toBe('image')
    expect(detectImportKind('photo.heic', encoder.encode('whatever'))).toBe('image')
    expect(detectImportKind('icon.svg', encoder.encode('<svg></svg>'))).toBe('image')
  })

  it('detects ZIP containers as DOCX and DOCX by extension', () => {
    expect(detectImportKind('file.zip', ZIP_SIGNATURE)).toBe('docx')
    expect(detectImportKind('doc.bin', ZIP_SIGNATURE)).toBe('docx')
    expect(detectImportKind('doc.docx', encoder.encode('not a zip'))).toBe('docx')
  })

  it('detects HTML, text, audio and video by extension', () => {
    expect(detectImportKind('page.html', encoder.encode('<html></html>'))).toBe('html')
    expect(detectImportKind('page.htm', encoder.encode('<html></html>'))).toBe('html')
    expect(detectImportKind('page.xhtml', encoder.encode('<html></html>'))).toBe('html')
    expect(detectImportKind('notes.md', encoder.encode('# hi'))).toBe('text')
    expect(detectImportKind('notes.txt', encoder.encode('hi'))).toBe('text')
    expect(detectImportKind('data.json', encoder.encode('{}'))).toBe('text')
    expect(detectImportKind('clip.mp3', encoder.encode('ID3'))).toBe('audio')
    expect(detectImportKind('clip.wav', encoder.encode('RIFF'))).toBe('audio')
    expect(detectImportKind('movie.mp4', encoder.encode('ftyp'))).toBe('video')
    expect(detectImportKind('movie.mkv', encoder.encode('1a45'))).toBe('video')
  })

  it('falls back to plain-text sniffing, then unknown', () => {
    expect(detectImportKind('README', encoder.encode('Hello world\r\nsecond line'))).toBe('text')
    expect(detectImportKind('data.unknown', encoder.encode('plain text content'))).toBe('text')
    expect(detectImportKind('data.unknown', new Uint8Array(0))).toBe('unknown')
    expect(detectImportKind('data.bin', new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]))).toBe('unknown')
    expect(detectImportKind('utf16.txt', new Uint8Array([0xff, 0xfe, 0x68, 0x00]))).toBe('text')
  })
})

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

describe('parsePdf', () => {
  it('extracts per-page text, page count, author and title fallback from the fixture', async () => {
    const bytes = fixture('proposal.pdf')
    const result = await parsePdf(bytes, { fileName: 'proposal.pdf' })

    expect(result.kind).toBe('pdf')
    expect(result.sourceKind).toBe('file')
    expect(result.mimeType).toBe('application/pdf')
    expect(result.pageCount).toBe(53)
    expect(result.pages).toHaveLength(53)
    expect(result.pages.map((page) => page.page)).toEqual(Array.from({ length: 53 }, (_, index) => index + 1))
    expect(result.pages[0].text.length).toBeGreaterThan(100)
    expect(result.pages[52].text.length).toBeGreaterThan(0)
    expect(result.text.length).toBeGreaterThan(1000)
    expect(result.text).toContain('决策摘要')
    // The fixture has no document-info Title, so the file name is the fallback.
    expect(result.title).toBe('proposal')
    expect(result.author).toBe('python-docx')
    expect(result.needsOcr).toBeUndefined()
    expect(result.images).toEqual([])
  })

  it('uses 未命名文档 when neither metadata title nor file name is available', async () => {
    const result = await parsePdf(fixture('proposal.pdf'))
    expect(result.title).toBe('未命名文档')
  })

  it('accepts a Node Buffer from the main-process file reader', async () => {
    const bytes = readFileSync(fileURLToPath(new URL('../fixtures/proposal.pdf', import.meta.url)))
    const result = await parsePdf(bytes, { fileName: 'proposal.pdf' })
    expect(result.pageCount).toBe(53)
    expect(result.pages[0].text.length).toBeGreaterThan(100)
  })

  it('does not mutate or detach the caller-owned bytes', async () => {
    const bytes = new Uint8Array(encoder.encode('%PDF-1.4 not really'))
    const snapshot = bytes.slice()
    await expectImportError(parsePdf(bytes), 'INVALID_PDF')
    expect(Array.from(bytes)).toEqual(Array.from(snapshot))
  })

  it('flags blank PDFs as needing OCR instead of throwing', async () => {
    const pdf = makeBlankPdf()
    expect(detectImportKind('scan.pdf', pdf)).toBe('pdf')
    const result = await parsePdf(pdf, { fileName: 'scan.pdf' })
    expect(result.pageCount).toBe(1)
    expect(result.pages).toHaveLength(1)
    expect(result.pages[0].page).toBe(1)
    expect(result.pages[0].text).toBe('')
    expect(result.text).toBe('')
    expect(result.needsOcr).toBe(true)
    expect(result.warnings.some((warning) => warning.includes('OCR'))).toBe(true)
  })

  it('lists only empty pages that paint images in ocrPageNumbers', async () => {
    const result = await parsePdf(makeMixedPdf(), { fileName: 'mixed.pdf' })

    expect(result.pageCount).toBe(4)
    expect(result.pages.map((page) => page.text)).toEqual(['Mixed page one', '', '', 'Last page'])
    expect(result.ocrPageNumbers).toEqual([2])
    expect(result.needsOcr).toBe(true)
    expect(result.warnings).toContain('第 2 页无文本，检测到图像，需要 OCR')
    // The blank page 3 is not an image page and must not be sent to OCR.
    expect(result.warnings.some((warning) => warning.includes('第 3 页'))).toBe(false)
  })

  it('does not add a genuinely blank page to ocrPageNumbers', async () => {
    const result = await parsePdf(makeBlankPdf(), { fileName: 'blank.pdf' })

    expect(result.text).toBe('')
    expect(result.ocrPageNumbers).toBeUndefined()
    // Original behavior for a PDF with no text at all is unchanged.
    expect(result.needsOcr).toBe(true)
    expect(result.warnings).toEqual(['未从 PDF 中提取到文本，可能是扫描件，需要 OCR 处理'])
  })

  it('throws INVALID_PDF for corrupt or non-PDF input', async () => {
    const empty = await expectImportError(parsePdf(new Uint8Array(0)), 'INVALID_PDF')
    expect(empty.code).toBe('INVALID_PDF')
    await expectImportError(parsePdf(encoder.encode('this is not a pdf')), 'INVALID_PDF')
    await expectImportError(parsePdf(encoder.encode('%PDF-1.7 truncated garbage')), 'INVALID_PDF')
  })
})

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

describe('parseDocx', () => {
  it('extracts text, tables, metadata and embedded media from the fixture', async () => {
    const result = await parseDocx(fixture('proposal.docx'), { fileName: 'proposal.docx' })

    expect(result.kind).toBe('docx')
    expect(result.sourceKind).toBe('file')
    expect(result.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    expect(result.text.length).toBeGreaterThan(1000)
    expect(result.text).toContain('PRODUCT PROPOSAL')
    expect(result.text).toContain('知匣')
    expect(result.text).not.toMatch(/\r/)
    // core.xml has no title in the fixture -> file name fallback.
    expect(result.title).toBe('proposal')
    expect(result.author).toBe('python-docx')
    expect(result.pages).toEqual([{ text: result.text }])
    expect(result.needsOcr).toBeUndefined()

    // Two images live under word/media in the fixture; names and MIME types are kept.
    expect(result.images).toHaveLength(2)
    const byName = new Map(result.images.map((image) => [image.fileName, image]))
    expect(Array.from(byName.keys()).sort()).toEqual(['image1.png', 'image2.png'])
    for (const image of result.images) {
      expect(image.mimeType).toBe('image/png')
      expect(image.data.length).toBeGreaterThan(1000)
      expect(Array.from(image.data.slice(0, 8))).toEqual(Array.from(PNG_SIGNATURE.slice(0, 8)))
    }
  })

  it('prefers core properties over the file name and heading', async () => {
    const bytes = await makeDocx({
      title: '合成文档标题',
      author: '测试作者',
      bodyXml: paragraph('第一段正文') + paragraph('第二段正文')
    })
    const result = await parseDocx(bytes, { fileName: '另一个名字.docx' })
    expect(result.title).toBe('合成文档标题')
    expect(result.author).toBe('测试作者')
    expect(result.text).toContain('第一段正文')
    expect(result.text).toContain('第二段正文')
  })

  it('falls back to the file name and keeps plain text when core title is empty', async () => {
    const bytes = await makeDocx({ bodyXml: paragraph('只有正文内容') + paragraph('第二段') })
    const named = await parseDocx(bytes, { fileName: 'renamed-file.docx' })
    expect(named.title).toBe('renamed-file')
    expect(named.author).toBeUndefined()
    expect(named.text).toContain('只有正文内容')
  })

  it('falls back to the first heading when no core title or file name exists', async () => {
    const bytes = await makeDocx({
      bodyXml: paragraph('引言段落，不是标题') + heading('真正的章节标题') + paragraph('章节正文')
    })
    const result = await parseDocx(bytes)
    expect(result.title).toBe('真正的章节标题')
    expect(result.text).toContain('引言段落，不是标题')
    expect(result.text).toContain('章节正文')
  })

  it('extracts custom media entries, keeping file names and MIME types', async () => {
    const imageBytes = Buffer.concat([Buffer.from(PNG_SIGNATURE), Buffer.from('custom-image-payload')])
    const bytes = await makeDocx({
      title: '带图文档',
      bodyXml: paragraph('带图正文'),
      media: [
        { name: 'diagram.png', data: imageBytes },
        { name: 'photo.jpeg', data: Buffer.from(JPEG_SIGNATURE) }
      ]
    })
    const result = await parseDocx(bytes, { fileName: 'with-media.docx' })
    expect(result.title).toBe('带图文档')
    expect(result.images.map((image) => image.fileName)).toEqual(['diagram.png', 'photo.jpeg'])
    const diagram = result.images.find((image) => image.fileName === 'diagram.png')
    const photo = result.images.find((image) => image.fileName === 'photo.jpeg')
    expect(diagram?.mimeType).toBe('image/png')
    expect(diagram?.data.length).toBe(imageBytes.length)
    // JPEG without a recognizable .jpg-style extension is still sniffed by magic.
    expect(photo?.mimeType).toBe('image/jpeg')
  })

  it('throws INVALID_DOCX for empty, non-zip and legacy OLE input', async () => {
    await expectImportError(parseDocx(new Uint8Array(0)), 'INVALID_DOCX')
    await expectImportError(parseDocx(encoder.encode('not a docx')), 'INVALID_DOCX')
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0])
    await expectImportError(parseDocx(ole, { fileName: 'legacy.doc' }), 'INVALID_DOCX')
    // ZIP container without a Word document: mammoth cannot convert it.
    await expectImportError(parseDocx(ZIP_SIGNATURE, { fileName: 'broken.docx' }), 'INVALID_DOCX')
  })
})

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

describe('parseText', () => {
  it('strips BOM, normalizes CRLF, and takes the title from a Markdown heading', () => {
    const bytes = encoder.encode('\uFEFF# 我的笔记\r\n\r\n第一行\r\n第二行')
    const result = parseText(bytes, { fileName: 'note.md' })
    expect(result.kind).toBe('text')
    expect(result.sourceKind).toBe('file')
    expect(result.title).toBe('我的笔记')
    expect(result.text).toBe('# 我的笔记\n\n第一行\n第二行')
    expect(result.mimeType).toBe('text/markdown')
    expect(result.pages).toEqual([{ text: result.text }])
    expect(result.images).toEqual([])
    expect(result.warnings).toEqual([])
  })

  it('falls back to the file name when there is no heading', () => {
    const result = parseText(encoder.encode('hello\r\nworld\r\n'), { fileName: 'notes.txt' })
    expect(result.title).toBe('notes')
    expect(result.text).toBe('hello\nworld\n')
    expect(result.mimeType).toBe('text/plain')
  })

  it('ignores headings inside fenced code blocks and supports setext headings', () => {
    const fenced = parseText(encoder.encode('```\n# not a title\n```\n\n# Real Title\n\nbody'), {
      fileName: 'doc.md'
    })
    expect(fenced.title).toBe('Real Title')

    const setext = parseText(encoder.encode('Setext Heading\n==============\n\ncontent'), {
      fileName: 'doc.md'
    })
    expect(setext.title).toBe('Setext Heading')
  })

  it('falls back to 未命名文档 and reports empty content', () => {
    const result = parseText(encoder.encode('   \n\n'), {})
    expect(result.title).toBe('未命名文档')
    expect(result.text.trim()).toBe('')
    expect(result.warnings.length).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// HTML (offline parsing)
// ---------------------------------------------------------------------------

const ARTICLE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>示例文章标题 - 示例站点</title>
  <meta name="author" content="李四">
  <meta property="og:site_name" content="示例站点">
  <meta property="og:title" content="示例文章标题">
  <meta property="article:published_time" content="2025-12-31T08:00:00Z">
  <link rel="canonical" href="/posts/hello?utm=1&amp;ref=canonical">
  <style>.hidden { display: none; }</style>
  <script>document.write('INLINE_SCRIPT_SHOULD_NOT_APPEAR')</script>
</head>
<body>
  <nav><a href="/">首页</a></nav>
  <article>
    <h1>示例文章标题</h1>
    <time datetime="2026-01-02T03:04:05Z">2026年1月2日</time>
    <p>这是文章正文的第一段。它介绍知匣如何保存网页内容，并把网页提取为可检索的纯文本，方便后续的检索与问答。</p>
    <p>第二段继续说明：导入流程不会执行网页脚本，也不会加载外部资源，因此解析过程是离线且可预测的。</p>
    <p>第三段补充一些细节，让正文长度足够，便于可读性算法稳定识别出文章主体内容。知匣聚焦于本地知识库。</p>
    <script>window.__should_not_run__ = true</script>
    <noscript>NOSCRIPT_SHOULD_NOT_APPEAR</noscript>
  </article>
</body>
</html>`

describe('parseHtml', () => {
  it('extracts article text and metadata without scripts or styles', async () => {
    const result = await parseHtml(ARTICLE_HTML, 'https://example.com/posts/hello')

    expect(result.kind).toBe('html')
    expect(result.sourceKind).toBe('url')
    expect(result.mimeType).toBe('text/html')
    expect(result.title).toContain('示例文章标题')
    expect(result.author).toBe('李四')
    expect(result.siteName).toBe('示例站点')
    expect(result.publishedAt).toBe('2026-01-02T03:04:05Z')
    expect(result.canonicalUrl).toBe('https://example.com/posts/hello?utm=1&ref=canonical')
    expect(result.finalUrl).toBe('https://example.com/posts/hello')
    expect(result.text).toContain('这是文章正文的第一段')
    expect(result.text).toContain('第二段继续说明')
    expect(result.text).not.toContain('INLINE_SCRIPT_SHOULD_NOT_APPEAR')
    expect(result.text).not.toContain('NOSCRIPT_SHOULD_NOT_APPEAR')
    expect(result.text).not.toContain('.hidden')
    expect(result.text).not.toContain('window.__should_not_run__')
    expect(result.warnings).toEqual([])
    expect(result.pages).toEqual([{ text: result.text }])
    expect(result.images).toEqual([])
  })

  it('never executes inline scripts', async () => {
    const flag = '__zhixia_importer_script_ran__'
    const globalRecord = globalThis as unknown as Record<string, unknown>
    globalRecord[flag] = undefined
    const html = `<html><head><title>安全</title></head><body><article><p>正文内容够长，用于测试脚本不会被执行，也不会影响宿主环境。</p></article><script>globalThis.${flag} = true</script></body></html>`
    const result = await parseHtml(html)
    expect(result.text).toContain('正文内容够长')
    expect(globalRecord[flag]).toBeUndefined()
    delete globalRecord[flag]
  })

  it('marks URL-less HTML as a file source and resolves absolute canonical links', async () => {
    const result = await parseHtml(ARTICLE_HTML, undefined)
    expect(result.sourceKind).toBe('file')
    expect(result.finalUrl).toBeUndefined()
    // Relative canonical cannot be resolved without a base URL.
    expect(result.canonicalUrl).toBeUndefined()
    expect(result.siteName).toBe('示例站点')

    const absolute = await parseHtml(
      '<html><head><title>绝对链接</title><link rel="canonical" href="https://example.org/canonical"></head><body><article><p>正文内容足够长，用来验证没有传入 URL 时绝对 canonical 链接仍然会被保留下来。</p></article></body></html>'
    )
    expect(absolute.canonicalUrl).toBe('https://example.org/canonical')
  })

  it('truncates long text to maxChars and records a warning', async () => {
    const result = await parseHtml(ARTICLE_HTML, 'https://example.com/posts/hello', { maxChars: 20 })
    expect(result.text.length).toBe(20)
    expect(result.warnings.some((warning) => warning.includes('截断'))).toBe(true)
  })

  it('keeps text that lives directly in the body element', async () => {
    const result = await parseHtml('<html><head><title>只有文本</title></head><body>直接位于 body 的文本内容</body></html>')
    expect(result.title).toContain('只有文本')
    expect(result.text).toContain('直接位于 body 的文本内容')
  })

  it('handles a completely empty body with warnings but without throwing', async () => {
    const result = await parseHtml('<html><head><title>空页面</title></head><body><script>var x = 1</script></body></html>')
    expect(result.text).toBe('')
    expect(result.warnings.some((warning) => warning.includes('回退'))).toBe(true)
    expect(result.warnings.some((warning) => warning.includes('未能从网页中提取到正文'))).toBe(true)
  })

  it('rejects non-http(s) document URLs', async () => {
    await expectImportError(parseHtml('<p>x</p>', 'file:///C:/temp/page.html'), 'UNSUPPORTED_PROTOCOL')
    await expectImportError(parseHtml('<p>x</p>', 'not a url'), 'INVALID_URL')
  })
})

// ---------------------------------------------------------------------------
// fetchWebPage (local HTTP server, offline)
// ---------------------------------------------------------------------------

describe('fetchWebPage', () => {
  let server: Server
  let port = 0
  const pendingTimers: NodeJS.Timeout[] = []

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      switch (url.pathname) {
        case '/article': {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(ARTICLE_HTML)
          return
        }
        case '/redirect': {
          res.writeHead(302, { location: '/article' })
          res.end()
          return
        }
        case '/redirect-file': {
          res.writeHead(302, { location: 'file:///C:/Windows/win.ini' })
          res.end()
          return
        }
        case '/loop': {
          res.writeHead(302, { location: '/loop' })
          res.end()
          return
        }
        case '/text': {
          res.writeHead(200, { 'content-type': 'text/plain; charset=iso-8859-1' })
          res.end(Buffer.from('caf\xe9\nsecond', 'latin1'))
          return
        }
        case '/binary': {
          res.writeHead(200, { 'content-type': 'application/pdf' })
          res.end('%PDF-1.4')
          return
        }
        case '/huge': {
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end('<html><body><article>' + 'x'.repeat(4096) + '</article></body></html>')
          return
        }
        case '/missing': {
          res.writeHead(404, { 'content-type': 'text/html' })
          res.end('<html><body>not found</body></html>')
          return
        }
        case '/slow': {
          const timer = setTimeout(() => {
            if (res.destroyed || res.writableEnded) return
            res.writeHead(200, { 'content-type': 'text/html' })
            res.end('<html><body><article><p>慢速响应正文</p></article></body></html>')
          }, 400)
          timer.unref()
          pendingTimers.push(timer)
          return
        }
        default: {
          res.writeHead(404, { 'content-type': 'text/plain' })
          res.end('not found')
        }
      }
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    for (const timer of pendingTimers) clearTimeout(timer)
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const base = (): string => `http://127.0.0.1:${port}`

  it('fetches and parses HTML from the local server (allowPrivate)', async () => {
    const result = await fetchWebPage(`${base()}/article`, { allowPrivate: true })

    expect(result.kind).toBe('html')
    expect(result.sourceKind).toBe('url')
    expect(result.mimeType).toBe('text/html')
    expect(result.title).toContain('示例文章标题')
    expect(result.author).toBe('李四')
    expect(result.siteName).toBe('示例站点')
    expect(result.publishedAt).toBe('2026-01-02T03:04:05Z')
    expect(result.canonicalUrl).toBe(`${base()}/posts/hello?utm=1&ref=canonical`)
    expect(result.finalUrl).toBe(`${base()}/article`)
    expect(result.text).toContain('这是文章正文的第一段')
    expect(result.text).not.toContain('INLINE_SCRIPT_SHOULD_NOT_APPEAR')
  })

  it('follows redirects and reports the final URL', async () => {
    const result = await fetchWebPage(`${base()}/redirect`, { allowPrivate: true })
    expect(result.kind).toBe('html')
    expect(result.finalUrl).toBe(`${base()}/article`)
    expect(result.title).toContain('示例文章标题')
    expect(result.text).toContain('这是文章正文的第一段')
  })

  it('decodes plain text using the content-type charset', async () => {
    const result = await fetchWebPage(`${base()}/text`, { allowPrivate: true })
    expect(result.kind).toBe('text')
    expect(result.sourceKind).toBe('url')
    expect(result.mimeType).toBe('text/plain')
    expect(result.text).toBe('café\nsecond')
    expect(result.title).toBe('text')
    expect(result.finalUrl).toBe(`${base()}/text`)
    expect(result.siteName).toBe('127.0.0.1')
    expect(result.pages).toEqual([{ text: 'café\nsecond' }])
  })

  it('rejects non-HTML/text content types', async () => {
    await expectImportError(fetchWebPage(`${base()}/binary`, { allowPrivate: true }), 'UNSUPPORTED_CONTENT_TYPE')
  })

  it('rejects responses larger than maxBytes', async () => {
    await expectImportError(fetchWebPage(`${base()}/huge`, { allowPrivate: true, maxBytes: 256 }), 'TOO_LARGE')
  })

  it('times out slow responses', async () => {
    await expectImportError(fetchWebPage(`${base()}/slow`, { allowPrivate: true, timeoutMs: 50 }), 'TIMEOUT')
  })

  it('stops redirect loops', async () => {
    await expectImportError(fetchWebPage(`${base()}/loop`, { allowPrivate: true }), 'TOO_MANY_REDIRECTS')
  })

  it('rejects redirects to non-http(s) schemes', async () => {
    await expectImportError(fetchWebPage(`${base()}/redirect-file`, { allowPrivate: true }), 'UNSUPPORTED_PROTOCOL')
  })

  it('reports HTTP error statuses', async () => {
    await expectImportError(fetchWebPage(`${base()}/missing`, { allowPrivate: true }), 'HTTP_ERROR')
  })

  it('validates URLs and schemes before fetching', async () => {
    await expectImportError(fetchWebPage('not a url'), 'INVALID_URL')
    await expectImportError(fetchWebPage('file:///C:/Windows/win.ini'), 'UNSUPPORTED_PROTOCOL')
    await expectImportError(fetchWebPage('ftp://example.com/file'), 'UNSUPPORTED_PROTOCOL')
    await expectImportError(fetchWebPage('data:text/html,<p>x</p>'), 'UNSUPPORTED_PROTOCOL')
  })

  it('blocks loopback, private, numeric and IPv4-mapped IPv6 addresses by default', async () => {
    await expectImportError(fetchWebPage(`${base()}/article`), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage(`http://localhost:${port}/article`), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage(`http://foo.localhost:${port}/article`), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage(`http://2130706433:${port}/article`), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage(`http://[::1]:${port}/article`), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage(`http://[::ffff:127.0.0.1]:${port}/article`), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage(`http://[::ffff:7f00:1]:${port}/article`), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage('http://169.254.169.254/latest/meta-data/'), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage('http://10.0.0.1/'), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage('http://192.168.1.1/'), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage('http://172.16.0.1/'), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage('http://[fd00::1]/'), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage('http://[fe80::1]/'), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage('http://[64:ff9b::7f00:1]/'), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage('http://[2002:7f00:1::]/'), 'BLOCKED_ADDRESS')
    await expectImportError(fetchWebPage('http://metadata.google.internal/'), 'BLOCKED_ADDRESS')
  })

  it('allows private addresses when allowPrivate is true', async () => {
    const result = await fetchWebPage(`http://localhost:${port}/article`, { allowPrivate: true })
    expect(result.kind).toBe('html')
    expect(result.text).toContain('这是文章正文的第一段')
  })
})

// ---------------------------------------------------------------------------
// Image / media placeholders
// ---------------------------------------------------------------------------

describe('parseImage', () => {
  it('keeps an empty placeholder that needs OCR and retains no inline copy', () => {
    const result = parseImage(PNG_SIGNATURE, { fileName: 'scan.png' })
    expect(result.kind).toBe('image')
    expect(result.sourceKind).toBe('image')
    expect(result.title).toBe('scan')
    expect(result.text).toBe('')
    expect(result.pages).toEqual([])
    expect(result.images).toEqual([])
    expect(result.mimeType).toBe('image/png')
    expect(result.needsOcr).toBe(true)
    expect(result.warnings).toEqual(['图片仅保存原图，未启用 OCR'])
  })

  it('prefers magic bytes over a misleading extension and strips directories', () => {
    const result = parseImage(JPEG_SIGNATURE, { fileName: 'C:\\pictures\\photo.png' })
    expect(result.title).toBe('photo')
    expect(result.mimeType).toBe('image/jpeg')
  })

  it('falls back to the extension for formats without a magic sniff', () => {
    const result = parseImage(encoder.encode('<svg></svg>'), { fileName: 'diagram.svg' })
    expect(result.mimeType).toBe('image/svg+xml')
    expect(result.warnings).toEqual(['图片仅保存原图，未启用 OCR'])
  })
})

describe('placeholderImport', () => {
  it('returns a clear audio placeholder', () => {
    const result = placeholderImport('audio', 'voice.mp3')
    expect(result.kind).toBe('audio')
    expect(result.sourceKind).toBe('audio')
    expect(result.title).toBe('voice')
    expect(result.mimeType).toBe('audio/mpeg')
    expect(result.text).toBe('')
    expect(result.pages).toEqual([])
    expect(result.images).toEqual([])
    expect(result.needsOcr).toBe(true)
    expect(result.warnings).toEqual(['音频仅保存原文件，未启用语音转写'])
  })

  it('returns a clear video placeholder', () => {
    const result = placeholderImport('video', 'demo.mp4')
    expect(result.kind).toBe('video')
    expect(result.sourceKind).toBe('video')
    expect(result.title).toBe('demo')
    expect(result.mimeType).toBe('video/mp4')
    expect(result.text).toBe('')
    expect(result.needsOcr).toBe(true)
    expect(result.warnings).toEqual(['视频仅保存原文件，未启用语音转写与画面识别'])
  })

  it('returns a clear unknown placeholder without needsOcr', () => {
    const result = placeholderImport('unknown', 'archive.xyz')
    expect(result.kind).toBe('unknown')
    expect(result.sourceKind).toBe('file')
    expect(result.title).toBe('archive')
    expect(result.mimeType).toBe('application/octet-stream')
    expect(result.text).toBe('')
    expect(result.needsOcr).toBeUndefined()
    expect(result.warnings).toEqual(['暂不支持解析该文件类型，仅保留原文件'])
  })
})

// ---------------------------------------------------------------------------
// parseFile dispatch
// ---------------------------------------------------------------------------

describe('parseFile', () => {
  it('dispatches PDF, DOCX, text, HTML, image and unknown inputs', async () => {
    const pdf = await parseFile(fixture('proposal.pdf'), { fileName: 'proposal.pdf' })
    expect(pdf.kind).toBe('pdf')
    expect(pdf.pageCount).toBe(53)

    const docx = await parseFile(fixture('proposal.docx'), { fileName: 'proposal.docx' })
    expect(docx.kind).toBe('docx')
    expect(docx.images.length).toBe(2)

    const text = parseText(encoder.encode('# 标题\n正文'), { fileName: 'note.md' })
    expect(text.title).toBe('标题')

    const htmlBytes = encoder.encode(
      '<html><head></head><body><article><p>网页导入的正文内容足够长，用来验证 parseFile 会走 HTML 解析分支，并且在缺少标题时回退到文件名。</p></article></body></html>'
    )
    const html = await parseFile(htmlBytes, { fileName: 'saved-page.html' })
    expect(html.kind).toBe('html')
    expect(html.sourceKind).toBe('file')
    expect(html.title).toBe('saved-page')
    expect(html.text).toContain('网页导入的正文内容足够长')

    const image = await parseFile(PNG_SIGNATURE, { fileName: 'picture.png' })
    expect(image.kind).toBe('image')
    expect(image.needsOcr).toBe(true)

    const unknown = await parseFile(new Uint8Array([0x00, 0x01, 0x02, 0xff, 0xfe]), { fileName: 'blob.bin' }) as ParsedImport
    expect(unknown.kind).toBe('unknown')
    expect(unknown.warnings[0]).toContain('暂不支持')
  })

  it('propagates ImportError for corrupt named formats', async () => {
    await expectImportError(parseFile(encoder.encode('broken'), { fileName: 'broken.pdf' }), 'INVALID_PDF')
    await expectImportError(parseFile(encoder.encode('broken'), { fileName: 'broken.docx' }), 'INVALID_DOCX')
  })
})
