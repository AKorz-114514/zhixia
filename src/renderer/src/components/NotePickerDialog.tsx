import { useEffect, useMemo, useState } from 'react'
import type { NoteSummary } from '../../../shared/api'
import { STATUS_LABELS, typeLabel } from '../lib'

export function NotePickerDialog({
  notes,
  onClose,
  onConfirm,
  mode = 'quiz',
  maxSelectable
}: {
  notes: NoteSummary[]
  onClose: () => void
  onConfirm: (noteIds: string[]) => void
  mode?: 'quiz' | 'verify' | 'merge'
  maxSelectable?: number
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const verifyMode = mode === 'verify'
  const mergeMode = mode === 'merge'
  const selectionLimit = maxSelectable ?? (verifyMode ? 20 : mergeMode ? 10 : undefined)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const targetCount = selectionLimit ? Math.min(notes.length, selectionLimit) : notes.length
  const allSelected = notes.length > 0 && selected.size === targetCount
  const minSelected = mergeMode ? 2 : 1
  const summary = useMemo(
    () =>
      verifyMode
        ? `${notes.length} 篇笔记可纳入本次核验${selectionLimit ? `（最多 ${selectionLimit} 篇）` : ''}`
        : mergeMode
          ? `${notes.length} 篇笔记可合并（按勾选顺序合并，最多 ${selectionLimit ?? 10} 篇）`
          : `${notes.length} 篇笔记可纳入本次组卷`,
    [mergeMode, notes.length, selectionLimit, verifyMode]
  )

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else {
        if (selectionLimit && next.size >= selectionLimit) return current
        next.add(id)
      }
      return next
    })
  }

  return (
    <div
      className="verify-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={verifyMode ? '选择批量核验笔记' : mergeMode ? '选择要合并的笔记' : '选择组卷笔记'}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="verify-dialog note-pick-dialog">
        <header className="verify-head">
          <div>
            <div className="eyebrow">
              {verifyMode ? '核验 / VERIFY SCOPE' : mergeMode ? '合并 / MERGE NOTES' : '测验 / QUIZ SCOPE'}
            </div>
            <h2>
              {verifyMode
                ? '选择要批量核验的笔记'
                : mergeMode
                  ? '选择要合并的笔记'
                  : '选择要一起测验的笔记'}
            </h2>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="关闭选择">×</button>
        </header>

        <p className="verify-note">
          {verifyMode
            ? '当前资料库结果中最多可选 20 篇笔记批量核验。核验会逐篇依据笔记自身的块，调用当前配置的模型服务；发现矛盾只给出建议，不会自动改写笔记。'
            : mergeMode
              ? '选择两篇或以上笔记合并为一篇新笔记。合并会保留每篇笔记的正文、来源、资产与知识点，原笔记不会被修改。'
              : '可以在当前资料库里选 1 篇或多篇笔记组卷。题目会引用所选笔记的块并回到来源；内容总量较大时会按上限截断并给出提示。测验不会改动原笔记。'}
        </p>

        <div className="pick-tools">
          <span>
            {summary}
            {selected.size > 0 ? ` · 已选 ${selected.size} 篇` : ''}
            {selectionLimit && selected.size >= selectionLimit ? '（已选满）' : ''}
          </span>
          <div>
            <button
              className="btn small ghost"
              onClick={() =>
                setSelected((current) =>
                  current.size === targetCount
                    ? new Set()
                    : new Set(notes.slice(0, targetCount).map((note) => note.id))
                )
              }
              disabled={notes.length === 0}
            >
              {allSelected
                ? '清空选择'
                : selectionLimit && notes.length > selectionLimit
                  ? `全选前 ${selectionLimit} 篇`
                  : '全选当前结果'}
            </button>
          </div>
        </div>

        {notes.length === 0 ? (
          <div className="empty-state compact">
            <h2>当前结果里没有可用的笔记</h2>
            <p>
              先导入或调整筛选条件，再回来
              {verifyMode ? '核验' : mergeMode ? '合并' : '组卷'}。
            </p>
          </div>
        ) : (
          <div className="note-pick-list">
            {notes.map((note) => {
              const checked = selected.has(note.id)
              return (
                <label key={note.id} className={`note-pick-row ${checked ? 'selected' : ''}`}>
                  <input type="checkbox" checked={checked} onChange={() => toggle(note.id)} />
                  <span className="note-pick-box" aria-hidden="true">{checked ? '✓' : ''}</span>
                  <span className="note-pick-main">
                    <strong>{note.title}</strong>
                    <small>
                      {typeLabel(note.metadata.types[0] ?? 'other')}
                      {' · '}
                      {STATUS_LABELS[note.metadata.status] ?? note.metadata.status}
                      {note.metadata.subjects.length ? ` · ${note.metadata.subjects.slice(0, 3).join('、')}` : ''}
                    </small>
                  </span>
                  <span className="note-pick-count">{note.blockCount} 块</span>
                </label>
              )
            })}
          </div>
        )}

        <footer className="verify-foot">
          <button className="btn secondary" onClick={onClose}>取消</button>
          <button
            className="btn primary"
            disabled={selected.size < minSelected}
            onClick={() => onConfirm([...selected])}
          >
            {verifyMode ? '开始核验' : mergeMode ? '下一步：合并' : '生成测验'}（{selected.size} 篇）
          </button>
        </footer>
      </div>
    </div>
  )
}
