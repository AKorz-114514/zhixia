import type { Block, NotePackageData } from '../core/types'
import { normalizeExportTemplate, type ExportTemplate } from '../core/export/template'

const PAGE_MARGINS: Record<ExportTemplate, string> = {
  standard: '0.7in 0.65in',
  study: '0.8in 0.72in',
  exam: '0.5in 0.55in'
}

/** Page margins (inches) passed to Electron printToPDF, kept in sync with the CSS `@page` rule. */
export const PRINT_PAGE_MARGINS: Record<ExportTemplate, { top: number; bottom: number; left: number; right: number }> = {
  standard: { top: 0.6, bottom: 0.6, left: 0.65, right: 0.65 },
  study: { top: 0.8, bottom: 0.8, left: 0.72, right: 0.72 },
  exam: { top: 0.5, bottom: 0.5, left: 0.55, right: 0.55 }
}

const TEMPLATE_STYLES: Record<ExportTemplate, string> = {
  standard: '',
  study: `
  body.template-study { font-size: 11.5pt; line-height: 2.02; color: #22343a; }
  body.template-study header { border-bottom-color: #b88945; padding-bottom: 14px; margin-bottom: 20px; }
  body.template-study .brand { color: #8a6a3c; }
  body.template-study h1 { font-size: 25pt; letter-spacing: 1px; }
  body.template-study .summary { background: #f6f1e8; border-left-color: #b88945; padding: 14px 18px; margin: 18px 0 26px; font-size: 11pt; }
  body.template-study .chips { margin-top: 10px; }
  body.template-study .chip { font-size: 8pt; padding: 0 7px; margin: 1px 3px 1px 0; background: #f0ece3; color: #6b5737; border-radius: 3px; }
  body.template-study h2 { counter-increment: chapter; counter-reset: section; font-size: 16.5pt; color: #145c5f; border-bottom: 2px solid #d9e4e1; padding-bottom: 5px; margin: 24px 0 10px; }
  body.template-study h2::before { content: counter(chapter) "、"; color: #b88945; margin-right: 2px; }
  body.template-study h3 { counter-increment: section; font-size: 13.5pt; margin: 18px 0 7px; }
  body.template-study h3::before { content: counter(chapter) "." counter(section) " "; color: #8a6a3c; font-weight: 600; }
  body.template-study p { margin: 9px 0; }
  body.template-study li { margin: 4px 0; }
  body.template-study table { font-size: 9.5pt; }
  body.template-study .question { break-inside: avoid; padding: 12px 14px; margin: 14px 0; border-color: #d5e2df; background: #fcfdfc; }
  body.template-study .answer { background: #eef7f2; border-left: 3px solid #7fae97; padding: 4px 9px; margin-top: 8px; }
  body.template-study .analysis { background: #f5f8fb; border-left: 3px solid #9fb9cf; padding: 4px 9px; margin-top: 4px; }
  body.template-study figure { break-inside: avoid; }
  body.template-study .sources { margin-top: 22px; padding-top: 8px; font-size: 8.5pt; line-height: 1.55; }
  body.template-study .sources p { margin: 3px 0; }
  body.template-study .sources + p { margin-bottom: 0; }
  body.template-study .page { counter-reset: chapter section; }
`,
  exam: `
  body.template-exam { font-size: 9.5pt; line-height: 1.45; color: #1e2933; }
  body.template-exam header { border-bottom: 1.5px solid #1f4e79; padding-bottom: 7px; margin-bottom: 10px; }
  body.template-exam .brand { display: none; }
  body.template-exam h1 { font-size: 19pt; margin-bottom: 4px; }
  body.template-exam .meta { font-size: 8.3pt; line-height: 1.45; }
  body.template-exam .chips { margin-top: 4px; }
  body.template-exam .chip { font-size: 7.5pt; padding: 0 6px; margin: 1px 3px 1px 0; background: #f1f4f7; color: #41576b; border-radius: 2px; }
  body.template-exam .summary { background: #f2f6fb; border-left: 3px solid #5b9bd5; padding: 6px 10px; margin: 8px 0 12px; font-size: 8.8pt; line-height: 1.55; color: #2f3d4c; }
  body.template-exam h2 { font-size: 12.5pt; color: #1f4e79; margin: 13px 0 5px; padding-bottom: 2px; border-bottom: 1px solid #c9d6e2; }
  body.template-exam h3 { font-size: 10.8pt; margin: 10px 0 4px; }
  body.template-exam h4 { font-size: 10pt; margin: 8px 0 3px; }
  body.template-exam p { margin: 4px 0; }
  body.template-exam ul, body.template-exam ol { margin: 4px 0 4px 1.3em; }
  body.template-exam li { margin: 2px 0; }
  body.template-exam table { font-size: 8.2pt; margin: 6px 0; }
  body.template-exam th, body.template-exam td { padding: 3px 5px; border-color: #c4d0da; }
  body.template-exam th { background: #e9eff5; color: #1f3f5c; }
  body.template-exam tr { break-inside: avoid; }
  body.template-exam blockquote { margin: 6px 0; padding: 5px 9px; border-left-width: 2px; }
  body.template-exam .callout { margin: 6px 0; padding: 5px 8px; }
  body.template-exam .callout strong { margin-bottom: 1px; }
  body.template-exam .formula { margin: 6px 0; padding: 6px 8px; font-size: 9pt; }
  body.template-exam pre { padding: 7px 9px; margin: 6px 0; }
  body.template-exam figure { margin: 7px 0; break-inside: avoid; }
  body.template-exam figure img { max-height: 560px; }
  body.template-exam figcaption { font-size: 7.8pt; margin-top: 2px; }
  body.template-exam .question { border: 1px solid #ccd8e4; border-left: 3px solid #1f4e79; border-radius: 0; padding: 6px 8px; margin: 7px 0; break-inside: avoid; }
  body.template-exam .stem { font-weight: 700; }
  body.template-exam .option { margin: 1px 0; padding-left: 1.6em; text-indent: -1.6em; }
  body.template-exam .answer { margin-top: 4px; padding: 3px 6px; background: #eaf7ef; border-left: 2px solid #2f855a; color: #1f5c3d; }
  body.template-exam .analysis { margin-top: 3px; padding: 3px 6px; background: #f2f6fb; border-left: 2px solid #5b9bd5; color: #3b4a59; }
  body.template-exam .sources { margin-top: 14px; padding-top: 6px; font-size: 8pt; line-height: 1.45; }
  body.template-exam .sources p { margin: 2px 0; }
  body.template-exam hr { margin: 8px 0; }
`
}

const SHARED_STYLES = `
  body { word-break: break-word; overflow-wrap: anywhere; }
  p, li, td, th { orphans: 3; widows: 3; }
  table, figure, pre { max-width: 100%; }
  tr { break-inside: avoid; }
  figure { break-inside: avoid; }
  .question { break-inside: avoid; }
  img { max-width: 100%; height: auto; }
`

function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function mimeFor(assetPath: string): string {
  const ext = assetPath.toLowerCase().split('.').pop()
  if (ext === 'png') return 'image/png'
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'svg') return 'image/svg+xml'
  return 'application/octet-stream'
}

function dataUri(pkg: NotePackageData, assetPath?: string): string | undefined {
  if (!assetPath) return undefined
  const data = pkg.assets[assetPath]
  if (!data) return undefined
  return `data:${mimeFor(assetPath)};base64,${Buffer.from(data).toString('base64')}`
}

function renderBlock(block: Block, pkg: NotePackageData): string {
  const d = block.data
  switch (block.type) {
    case 'heading': {
      const level = Math.min(Math.max(d.level ?? 2, 1), 4)
      return `<h${level}>${esc(d.text ?? '')}</h${level}>`
    }
    case 'paragraph':
      return `<p>${esc(d.text ?? '').replace(/\n/g, '<br>')}</p>`
    case 'list':
      return `<${d.ordered ? 'ol' : 'ul'}>${(d.items ?? []).map((item) => `<li>${esc(item)}</li>`).join('')}</${d.ordered ? 'ol' : 'ul'}>`
    case 'table': {
      const header = d.header?.length ? `<thead><tr>${d.header.map((cell) => `<th>${esc(cell)}</th>`).join('')}</tr></thead>` : ''
      const rows = (d.rows ?? []).map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('')
      return `<table>${header}<tbody>${rows}</tbody></table>`
    }
    case 'formula':
      return `<div class="formula">${esc(d.latex ?? d.text ?? '')}</div>`
    case 'image': {
      const src = dataUri(pkg, d.assetPath) ?? dataUri(pkg, d.svgPath)
      if (!src) return `<p class="muted">[图片缺失${d.alt ? `：${esc(d.alt)}` : ''}]</p>`
      return `<figure><img src="${src}" alt="${esc(d.alt ?? '')}">${d.caption ? `<figcaption>${esc(d.caption)}</figcaption>` : ''}</figure>`
    }
    case 'quote':
      return `<blockquote>${esc(d.text ?? '')}</blockquote>`
    case 'callout':
      return `<div class="callout"><strong>${esc(d.title ?? '提示')}</strong><div>${esc(d.text ?? '')}</div></div>`
    case 'question': {
      const options = (d.options ?? []).map((option, index) => `<div class="option">${String.fromCharCode(65 + index)}. ${esc(option)}</div>`).join('')
      return `<div class="question"><div class="stem">${esc(d.stem ?? d.text ?? '')}</div>${options}${d.answer ? `<div class="answer"><strong>答案：</strong>${esc(d.answer)}</div>` : ''}${d.analysis ? `<div class="analysis"><strong>解析：</strong>${esc(d.analysis)}</div>` : ''}</div>`
    }
    case 'code':
      return `<pre><code>${esc(d.text ?? '')}</code></pre>`
    case 'divider':
      return '<hr>'
    default:
      return d.text ? `<p>${esc(d.text)}</p>` : ''
  }
}

/**
 * Renders a note package as a self-contained printable HTML document for PDF export.
 * `template` only changes typography/layout; blocks and sources are always identical.
 */
export function renderNoteHtml(pkg: NotePackageData, template: ExportTemplate = 'standard'): string {
  const resolved = normalizeExportTemplate(template)
  const { manifest } = pkg
  const meta = manifest.metadata
  const chips = [
    ...meta.subjects,
    ...meta.types,
    ...meta.tags
  ].filter(Boolean)
  const blockHtml = pkg.blocks.map((block) => renderBlock(block, pkg)).join('\n')
  const sources = pkg.sources.length
    ? `<section class="sources"><h2>来源</h2>${pkg.sources.map((source) => `<p><strong>${esc(source.title ?? source.uri)}</strong><br><span>${esc(source.uri)}${source.author ? ` · ${esc(source.author)}` : ''}${source.retrievedAt ? ` · 抓取 ${esc(source.retrievedAt.slice(0, 10))}` : ''}</span></p>`).join('')}</section>`
    : ''
  return `<!doctype html>
<html lang="zh-CN" data-export-template="${resolved}"><head><meta charset="utf-8"><title>${esc(manifest.title)}</title>
<style>
  @page { size: A4; margin: ${PAGE_MARGINS[resolved]}; }
  * { box-sizing: border-box; }
  body { margin: 0; color: #243447; background: #fff; font-family: "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", Arial, sans-serif; font-size: 10.5pt; line-height: 1.72; }
  .page { padding: 0; }
  header { border-bottom: 2px solid #0e6f73; padding-bottom: 12px; margin-bottom: 18px; }
  .brand { color: #0e6f73; font-size: 9pt; letter-spacing: 2px; margin-bottom: 9px; }
  h1 { font-size: 23pt; margin: 0 0 8px; font-weight: 700; }
  .meta { color: #5d6b76; font-size: 9pt; line-height: 1.7; }
  .chips { margin-top: 8px; }
  .chip { display: inline-block; background: #eef5f5; color: #325b5d; border-radius: 10px; padding: 1px 8px; margin: 2px 4px 2px 0; font-size: 8.5pt; }
  .summary { background: #f6f1e8; border-left: 3px solid #b88945; padding: 10px 14px; margin: 16px 0 22px; color: #4c4a45; }
  h2 { font-size: 15pt; margin: 20px 0 8px; padding-bottom: 4px; border-bottom: 1px solid #dfe7e7; color: #0e6f73; }
  h3 { font-size: 12.5pt; margin: 16px 0 6px; }
  h4 { font-size: 11pt; margin: 12px 0 5px; }
  p { margin: 7px 0; }
  ul, ol { margin: 7px 0 7px 1.4em; padding: 0; }
  li { margin: 3px 0; }
  table { width: 100%; border-collapse: collapse; margin: 10px 0; font-size: 9pt; }
  th, td { border: 1px solid #ccd8d8; padding: 5px 7px; text-align: left; vertical-align: top; }
  th { background: #e8f1f0; color: #1e4c4f; }
  blockquote { margin: 9px 0; padding: 7px 12px; border-left: 3px solid #0e6f73; background: #f3f8f7; }
  .callout { margin: 10px 0; padding: 9px 12px; background: #f6f1e8; border-left: 3px solid #b88945; }
  .callout strong { display: block; margin-bottom: 3px; color: #765b34; }
  .formula { margin: 10px 0; padding: 10px 12px; background: #f4f6f7; font-family: Consolas, "Cambria Math", monospace; white-space: pre-wrap; }
  pre { background: #f4f6f7; padding: 12px; overflow: hidden; white-space: pre-wrap; border-left: 3px solid #9db1b1; }
  code { font-family: Consolas, "Courier New", monospace; font-size: 9pt; }
  figure { margin: 12px 0; text-align: center; }
  figure img { max-width: 100%; max-height: 720px; }
  figcaption { font-size: 8.5pt; color: #6c7a84; margin-top: 4px; }
  .question { border: 1px solid #dbe4e4; border-radius: 4px; padding: 9px 12px; margin: 10px 0; }
  .stem { font-weight: 600; }
  .option { margin: 3px 0; }
  .answer { margin-top: 6px; color: #1f6b4f; }
  .analysis { margin-top: 3px; color: #5d6b76; }
  .sources { margin-top: 26px; padding-top: 10px; border-top: 1px solid #dfe7e7; font-size: 9pt; color: #5d6b76; }
  .sources p { margin: 5px 0; }
  .muted { color: #87939b; }
  hr { border: 0; border-top: 1px solid #dfe7e7; margin: 14px 0; }
${SHARED_STYLES}${TEMPLATE_STYLES[resolved]}</style></head>
<body class="template-${resolved}"><div class="page">
<header>
  <div class="brand">知匣 · 本地知识笔记</div>
  <h1>${esc(manifest.title)}</h1>
  <div class="meta">${meta.primarySubject ? `学科：${esc(meta.primarySubject)} · ` : ''}重要度 ${meta.importance}/5 · 难度 ${meta.difficulty}/5 · 更新于 ${esc(manifest.updatedAt.slice(0, 10))}</div>
  ${chips.length ? `<div class="chips">${chips.map((chip) => `<span class="chip">${esc(chip)}</span>`).join('')}</div>` : ''}
</header>
${manifest.summary ? `<div class="summary">${esc(manifest.summary)}</div>` : ''}
${blockHtml || '<p class="muted">这篇笔记还没有正文。</p>'}
${sources}
</div></body></html>`
}
