import { useEffect, useMemo, useState } from 'react'
import { planNoteSplit } from '../../../core/note-ops'
import type { NotePackageData } from '../../../core/types'

export function SplitNotesDialog({
  pkg,
  onClose,
  onToast
}: {
  pkg: NotePackageData
  onClose: () => void
  onToast: (kind: 'ok' | 'error' | 'info', text: string) => void
}) {
  const sections = useMemo(() => planNoteSplit(pkg), [pkg])
  const [selected, setSelected] = useState<Set<number>>(
    () => new Set(sections.map((_, index) => index))
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const toggle = (index: number) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const split = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const indexes = [...selected].sort((a, b) => a - b)
      const result = await window.zhixia.notes.split(pkg.manifest.noteId, indexes)
      if (!result.ok || !result.notes) {
        setError(result.error ?? '拆分失败')
        return
      }
      onToast('ok', `已拆分为 ${result.notes.length} 篇独立笔记；原笔记保留`)
      onClose()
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
      aria-label="按小节拆分笔记"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div className="verify-dialog note-pick-dialog">
        <header className="verify-head">
          <div>
            <div className="eyebrow">拆分 / SPLIT NOTE</div>
            <h2>按小节拆分为独立笔记</h2>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={busy} aria-label="关闭拆分">×</button>
        </header>

        <p className="verify-note">
          从《{pkg.manifest.title}》中识别到 {sections.length} 个标题小节。每一节会生成一篇新笔记，
          保留该节的正文、来源与资源；原笔记及其版本不会改变。
        </p>

        {sections.length === 0 ? (
          <div className="empty-state compact">
            <h2>没有找到可拆分的小节标题</h2>
            <p>请在笔记正文中为不同知识点添加标题块，然后再使用“拆分”。</p>
          </div>
        ) : (
          <div className="note-pick-list">
            {sections.map((section, index) => {
              const checked = selected.has(index)
              return (
                <label key={index} className={`note-pick-row ${checked ? 'selected' : ''}`}>
                  <input type="checkbox" checked={checked} onChange={() => toggle(index)} />
                  <span className="note-pick-box" aria-hidden="true">{checked ? '✓' : ''}</span>
                  <span className="note-pick-main">
                    <strong>{section.title}</strong>
                    <small>{section.blocks.length} 个内容块</small>
                  </span>
                  <span className="note-pick-count">{index + 1}</span>
                </label>
              )
            })}
          </div>
        )}

        {error ? <p className="verify-note merge-error" role="alert">{error}</p> : null}

        <footer className="verify-foot">
          <button className="btn secondary" onClick={onClose} disabled={busy}>取消</button>
          <button
            className="btn primary"
            onClick={() => void split()}
            disabled={busy || sections.length === 0 || selected.size < 2}
          >
            {busy ? '拆分中…' : `拆分为 ${selected.size} 篇`}
          </button>
        </footer>
      </div>
    </div>
  )
}
