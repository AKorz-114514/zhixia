import { useMemo, useState } from 'react'
import type { Block, NotePackageData } from '../../../core/types'
import type { NoteDetail } from '../../../shared/api'
import { Icon, Spinner } from '../ui'

type ToastKind = 'ok' | 'error' | 'info'

const BLOCK_LABELS: Record<string, string> = {
  heading: '标题',
  paragraph: '正文',
  list: '列表',
  table: '表格',
  formula: '公式',
  image: '图片',
  quote: '引用',
  callout: '提示',
  question: '题目',
  code: '代码',
  divider: '分隔'
}

export function blockTextForDiagram(block: Block): string {
  const d = block.data ?? {}
  if (Array.isArray(d.items) && d.items.length) return d.items.join('\n')
  if (Array.isArray(d.rows) && d.rows.length) {
    return [d.header ?? [], ...d.rows].filter((row) => row.length).map((row) => row.join(' | ')).join('\n')
  }
  if (typeof d.stem === 'string' && d.stem.trim()) {
    return [d.stem, ...(Array.isArray(d.options) ? d.options.map((option) => `- ${option}`) : [])].join('\n')
  }
  for (const key of ['text', 'caption', 'alt', 'latex', 'title'] as const) {
    const value = d[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export function DiagramDialog({
  note,
  onClose,
  onSaved,
  onToast
}: {
  note: NoteDetail
  onClose: () => void
  onSaved: (pkg: NotePackageData) => void
  onToast: (kind: ToastKind, text: string) => void
}) {
  const candidates = useMemo(
    () => note.pkg.blocks.map((block) => ({ block, text: blockTextForDiagram(block) })).filter((item) => item.text.trim()),
    [note.pkg.blocks]
  )
  const [selected, setSelected] = useState<Set<string>>(() => new Set(candidates.map((item) => item.block.id)))
  const [instruction, setInstruction] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const allSelected = candidates.length > 0 && candidates.every((item) => selected.has(item.block.id))
  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(candidates.map((item) => item.block.id)))
  }

  const generate = async () => {
    if (busy) return
    if (!selected.size) {
      setError('请至少选择一个笔记块。')
      return
    }
    setBusy(true)
    setError(null)
    setWarnings([])
    try {
      const result = await window.zhixia.notes.generateDiagram(note.pkg.manifest.noteId, [...selected], instruction.trim())
      if (!result.ok || !result.pkg) {
        setError(result.error ?? 'AI 画图失败，请稍后重试。')
        return
      }
      onSaved(result.pkg)
      onToast('ok', '已生成 AI 图并添加到当前笔记（新版本）')
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="verify-overlay" role="dialog" aria-modal="true" aria-label="AI 画图">
      <div className="verify-dialog organize-dialog diagram-dialog">
        <header className="verify-head">
          <div>
            <div className="eyebrow">AI 画图 / DIAGRAM</div>
            <h2>选几块内容，画成一张图</h2>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={busy} aria-label="关闭 AI 画图">×</button>
        </header>
        <p className="organize-lead">
          从当前笔记中选择作为依据的块（默认全选最多 40 块），可补充绘制要求。生成的 SVG 会作为图片块追加到笔记并保存为新版本；原始块不会被改动。
        </p>
        <div className="diagram-toolbar">
          <span>已选 {selected.size} / {candidates.length} 个可用块</span>
          <button className="btn small ghost" onClick={toggleAll} disabled={busy}>{allSelected ? '清空' : '全选'}</button>
        </div>
        {candidates.length === 0 ? (
          <div className="diagram-empty">当前笔记没有可用来画图的文字块，请先导入或整理内容。</div>
        ) : (
          <div className="diagram-blocks" aria-label="选择笔记块">
            {candidates.map(({ block, text }) => (
              <label key={block.id} className={`diagram-block ${selected.has(block.id) ? 'is-selected' : ''}`}>
                <input
                  type="checkbox"
                  checked={selected.has(block.id)}
                  onChange={() => toggle(block.id)}
                  disabled={busy}
                />
                <span className="diagram-type">{BLOCK_LABELS[block.type] ?? block.type}</span>
                <span className="diagram-preview">{text.replace(/\s+/g, ' ').slice(0, 180)}</span>
              </label>
            ))}
          </div>
        )}
        <label className="diagram-instruction">
          <span>绘制要求（可选）</span>
          <textarea
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            maxLength={800}
            placeholder="例如：画成“概念 → 公式 → 例题”的思维导图，突出易混点。"
            disabled={busy}
          />
        </label>
        {error ? <div className="diagram-error" role="alert"><Icon name="warning" /> {error}</div> : null}
        {warnings.length > 0 ? <ul className="diagram-warnings">{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul> : null}
        <footer className="verify-foot">
          <button className="btn ghost" onClick={onClose} disabled={busy}>取消</button>
          <button className="btn primary" onClick={() => void generate()} disabled={busy || !selected.size || candidates.length === 0}>
            {busy ? <Spinner /> : <Icon name="spark" size={15} />}
            {busy ? '正在画图…' : '生成并插入'}
          </button>
        </footer>
      </div>
    </div>
  )
}
