import { useEffect, useState } from 'react'
import type { SimilarNoteView, SimilarResponse } from '../../../shared/api'
import { Icon } from '../ui'
import { formatDate } from '../lib'

/**
 * Local recommendations computed from the note's summary and metadata.
 * Nothing is sent to a model; the scores are an editorial hint, not a claim.
 */
export function SimilarPanel({
  noteId,
  onOpen
}: {
  noteId: string
  onOpen: (noteId: string) => void
}) {
  const [data, setData] = useState<SimilarResponse | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    setData(null)
    setError('')
    if (!window.zhixia) {
      setError('未检测到应用桥接')
      return () => {
        alive = false
      }
    }
    window.zhixia.notes
      .similar(noteId, 5)
      .then((result) => {
        if (alive) setData(result)
      })
      .catch((cause: unknown) => {
        if (alive) setError((cause as Error).message || '关联笔记计算失败')
      })
    return () => {
      alive = false
    }
  }, [noteId])

  const renderList = (items: SimilarNoteView[], empty: string) => {
    if (items.length === 0) return <p className="side-empty">{empty}</p>
    return (
      <ul className="similar-list">
        {items.map((item) => (
          <li key={item.id}>
            <button type="button" className="similar-item" onClick={() => onOpen(item.id)}>
              <span className="similar-title">{item.title}</span>
              <span className="similar-meta">
                <span>{Math.round(item.score * 100)}% 相关</span>
                {item.subjects.length > 0 ? <span>{item.subjects.slice(0, 2).join('、')}</span> : null}
                <span>{formatDate(item.updatedAt)}</span>
              </span>
              {item.shared.length > 0 ? (
                <span className="similar-shared">共同点：{item.shared.join('、')}</span>
              ) : null}
            </button>
          </li>
        ))}
      </ul>
    )
  }

  return (
    <section className="side-card similar-card">
      <div className="side-card-head">
        <h2>相关笔记</h2>
        <Icon name="spark" size={15} />
      </div>
      {error ? (
        <p className="side-empty">{error}</p>
      ) : !data ? (
        <p className="side-empty">正在本地计算…</p>
      ) : (
        <>
          {renderList(data.related, '暂时没有找到字面或元数据相近的笔记。')}
          {data.mistakes.length > 0 ? (
            <>
              <div className="similar-section-head">相似错题</div>
              {renderList(data.mistakes, '')}
            </>
          ) : null}
          <p className="similar-note">仅根据本地标题、摘要、学科、知识点、标签与正文摘要计算，不会上传笔记。</p>
        </>
      )}
    </section>
  )
}
