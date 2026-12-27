import type { NotePackageData, NoteType, SourceRecord } from '../../core/types'

export const TYPE_LABELS: Record<string, string> = {
  detail_note: '细节笔记',
  mistake: '错题',
  knowledge_map: '知识图谱',
  concept_card: '概念卡',
  summary: '摘要',
  other: '其他',
  all: '全部'
}

export const STATUS_LABELS: Record<string, string> = {
  unorganized: '未整理',
  ai_draft: 'AI 草稿',
  needs_review: '待核对',
  approved: '已核对'
}

export const BLOCK_LABELS: Record<string, string> = {
  heading: '标题',
  paragraph: '段落',
  list: '列表',
  table: '表格',
  formula: '公式',
  image: '图片',
  quote: '引用',
  callout: '提示',
  question: '题目',
  code: '代码',
  divider: '分隔线'
}

export const ORIGIN_LABELS: Record<string, string> = {
  source_excerpt: '来源原文',
  normalized: '规则整理',
  ai_paraphrase: 'AI 转述',
  ai_inference: 'AI 推断',
  image_redraw: '图像重绘',
  user_edit: '用户编辑'
}

export function typeLabel(type: NoteType | string): string {
  return TYPE_LABELS[type] ?? type
}

export function formatDate(iso: string | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10)
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' })
}

export function formatTime(iso: string | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

export function mimeForAsset(assetPath: string): string {
  const ext = assetPath.toLowerCase().split('.').pop()
  if (ext === 'png') return 'image/png'
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'svg') return 'image/svg+xml'
  return 'application/octet-stream'
}

export function sourceLabel(source: SourceRecord): string {
  if (source.kind === 'url') {
    try {
      return new URL(source.uri).hostname.replace(/^www\./, '')
    } catch {
      return source.uri
    }
  }
  return source.uri.replace(/^.*[\\/]/, '')
}

export function buildAssetUrls(pkg: NotePackageData): Record<string, string> {
  const urls: Record<string, string> = {}
  for (const [path, bytes] of Object.entries(pkg.assets)) {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const blob = new Blob([copy], { type: mimeForAsset(path) })
    urls[path] = URL.createObjectURL(blob)
  }
  return urls
}

export function truncate(text: string, max = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}
