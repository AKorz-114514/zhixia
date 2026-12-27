import { useEffect, useState } from 'react'
import type { Block } from '../../../core/types'
import {
  EXPORT_TEMPLATES,
  EXPORT_TEMPLATE_DESCRIPTIONS,
  EXPORT_TEMPLATE_LABELS,
  isExportTemplate,
  type ExportTemplate
} from '../../../core/export/template'
import { BLOCK_LABELS } from '../lib'

type ExportKind = 'docx' | 'pdf' | 'not'

function blockPreview(block: Block): string {
  const data = block.data as Record<string, unknown>
  if (typeof data.text === 'string' && data.text.trim()) return data.text
  if (typeof data.title === 'string' && data.title.trim()) return data.title
  if (typeof data.stem === 'string' && data.stem.trim()) return data.stem
  if (Array.isArray(data.rows)) return `表格 · ${data.rows.length} 行`
  if (Array.isArray(data.items)) return `列表 · ${data.items.length} 项`
  if (typeof data.caption === 'string' && data.caption.trim()) return data.caption
  if (typeof data.attachedMediaId === 'string') return '图片 / 媒体块'
  return '无可预览文本'
}

export function SelectionExportDialog({
  blocks,
  busy,
  template,
  onTemplateChange,
  onClose,
  onExport
}: {
  blocks: Block[]
  busy: string | null
  template: ExportTemplate
  onTemplateChange: (template: ExportTemplate) => void
  onClose: () => void
  onExport: (kind: ExportKind, blockIds: string[]) => void
}) {
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(blocks.map((block) => block.id))
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClose])

  const toggle = (blockId: string) => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(blockId)) next.delete(blockId)
      else next.add(blockId)
      return next
    })
  }

  const exportSelected = (kind: ExportKind) => {
    const blockIds = blocks.filter((block) => selected.has(block.id)).map((block) => block.id)
    if (blockIds.length > 0) onExport(kind, blockIds)
  }

  const allSelected = selected.size === blocks.length && blocks.length > 0

  return (
    <div className="verify-overlay" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onClose()
    }}>
      <div className="verify-dialog selection-dialog" role="dialog" aria-modal="true" aria-label="按选区导出">
        <div className="verify-head">
          <div>
            <span className="eyebrow">导出 / SELECTION</span>
            <h2>按选区导出</h2>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={busy !== null} aria-label="关闭">×</button>
        </div>
        <p className="verify-note">
          只导出勾选的内容块，标题会标注“（节选）”。来源、附件仍完整保留在 .not 中；Word / PDF 只保留选区块。
        </p>
        <div className="selection-toolbar">
          <span>{selected.size} / {blocks.length} 个块</span>
          <div className="selection-toolbar-actions">
            <label className="export-template-field" title={EXPORT_TEMPLATE_DESCRIPTIONS[template]}>
              <span>版式</span>
              <select
                className="export-template-select"
                aria-label="选区导出模板"
                value={template}
                onChange={(event) => {
                  if (isExportTemplate(event.target.value)) onTemplateChange(event.target.value)
                }}
                disabled={busy !== null}
              >
                {EXPORT_TEMPLATES.map((option) => (
                  <option key={option} value={option} title={EXPORT_TEMPLATE_DESCRIPTIONS[option]}>
                    {EXPORT_TEMPLATE_LABELS[option]}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="btn small"
              onClick={() => setSelected(allSelected ? new Set() : new Set(blocks.map((block) => block.id)))}
              disabled={busy !== null}
            >
              {allSelected ? '清空选择' : '全选'}
            </button>
          </div>
        </div>
        <div className="selection-list">
          {blocks.map((block, index) => (
            <label className="selection-row" key={block.id}>
              <input
                type="checkbox"
                checked={selected.has(block.id)}
                onChange={() => toggle(block.id)}
                disabled={busy !== null}
              />
              <span className="selection-index">{String(index + 1).padStart(2, '0')}</span>
              <span className="selection-type">{BLOCK_LABELS[block.type]}</span>
              <span className="selection-text">{blockPreview(block)}</span>
            </label>
          ))}
        </div>
        <div className="selection-actions">
          <button className="btn small" onClick={() => exportSelected('docx')} disabled={selected.size === 0 || busy !== null}>
            {busy === 'docx' ? '导出中…' : '导出 Word'}
          </button>
          <button className="btn small" onClick={() => exportSelected('pdf')} disabled={selected.size === 0 || busy !== null}>
            {busy === 'pdf' ? '导出中…' : '导出 PDF'}
          </button>
          <button className="btn small" onClick={() => exportSelected('not')} disabled={selected.size === 0 || busy !== null}>
            {busy === 'not' ? '打包中…' : '导出 .not'}
          </button>
          <button className="btn small ghost" onClick={onClose} disabled={busy !== null}>取消</button>
        </div>
      </div>
    </div>
  )
}
