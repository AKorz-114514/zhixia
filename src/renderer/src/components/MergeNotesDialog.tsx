import { useEffect, useState } from 'react'
import type { NoteSummary } from '../../../shared/api'
import { Icon } from '../ui'

export function MergeNotesDialog({
  notes,
  onClose,
  onOpen,
  onToast
}: {
  notes: NoteSummary[]
  onClose: () => void
  onOpen: (noteId: string) => void
  onToast: (kind: 'ok' | 'error' | 'info', text: string) => void
}) {
  const [title, setTitle] = useState(() => notes.map((note) => note.title).join(' + ').slice(0, 500))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const blockCount = notes.reduce((sum, note) => sum + note.blockCount, 0)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const merge = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await window.zhixia.notes.merge(
        notes.map((note) => note.id),
        title.trim() || undefined
      )
      if (!result.ok || !result.noteId) {
        setError(result.error ?? '合并失败')
        return
      }
      onToast(
        'ok',
        `已合并为新笔记（${result.blockCount ?? blockCount} 块）；原笔记保留${result.warnings?.length ? `；${result.warnings[0]}` : ''}`
      )
      onClose()
      onOpen(result.noteId)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="verify-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="合并笔记"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div className="verify-dialog note-pick-dialog">
        <header className="verify-head">
          <div>
            <div className="eyebrow">合并 / MERGE NOTES</div>
            <h2>合并为新笔记</h2>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={busy} aria-label="关闭合并">×</button>
        </header>

        <p className="verify-note">
          将按下面的顺序把 {notes.length} 篇笔记合并成一篇新笔记（约 {blockCount} 个块）。
          正文、来源、资产和知识点会一并保留，原笔记不会被修改。
        </p>

        <div className="note-pick-list">
          {notes.map((note, index) => (
            <div key={note.id} className="note-pick-row merge-note-row">
              <span className="outline-index">{index + 1}</span>
              <span className="note-pick-main">
                <strong>{note.title}</strong>
                <small>{note.metadata.subjects.slice(0, 3).join('、') || '未设置学科'}</small>
              </span>
              <span className="note-pick-count">{note.blockCount} 块</span>
            </div>
          ))}
        </div>

        <label className="field merge-title-field">
          <span>新笔记标题</span>
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="给合并后的笔记起个标题"
            maxLength={500}
            disabled={busy}
          />
        </label>

        {error ? <p className="verify-note merge-error" role="alert">{error}</p> : null}

        <footer className="verify-foot">
          <button className="btn secondary" onClick={onClose} disabled={busy}>取消</button>
          <button className="btn primary" onClick={() => void merge()} disabled={busy || notes.length < 2}>
            <Icon name="check" size={15} />
            {busy ? '合并中…' : '合并为新笔记'}
          </button>
        </footer>
      </div>
    </div>
  )
}
