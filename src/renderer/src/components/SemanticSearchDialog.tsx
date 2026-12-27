import { useEffect, useRef, useState } from 'react'
import type { SmartSearchResponse } from '../../../shared/api'
import { Icon, Spinner } from '../ui'
import { formatDate, typeLabel } from '../lib'

export function SemanticSearchDialog({
  initialQuery,
  onClose,
  onOpen,
  onToast
}: {
  initialQuery: string
  onClose: () => void
  onOpen: (noteId: string) => void
  onToast: (kind: 'ok' | 'error' | 'info', text: string) => void
}) {
  const [query, setQuery] = useState(initialQuery)
  const [result, setResult] = useState<SmartSearchResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const run = async (value = query) => {
    const text = value.trim()
    if (!text) {
      setError('请输入想找的主题或一句话描述')
      return
    }
    setLoading(true)
    setError('')
    try {
      const next = await window.zhixia.notes.smartSearch({ query: text, limit: 50 })
      setResult(next)
      if (next.warning) onToast('info', next.warning)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    inputRef.current?.focus()
    if (initialQuery.trim()) void run(initialQuery)
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !loading) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // Run once for the query that opened this dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="verify-overlay semantic-overlay" role="dialog" aria-modal="true" aria-label="AI 语义扩展检索">
      <div className="verify-dialog semantic-dialog">
        <header className="verify-head">
          <div>
            <div className="eyebrow">检索 / SEMANTIC SEARCH</div>
            <h2>用意思找，不只找原词</h2>
            <p className="verify-note">
              当前模型只根据你的检索词生成同义/相关词，再在本地原文中查找；不会上传笔记正文。失败时会自动回退本地关键词检索。会消耗少量模型 token。
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={loading} aria-label="关闭语义检索">×</button>
        </header>

        <div className="semantic-query-row">
          <label className="search-box">
            <Icon name="search" />
            <input
              ref={inputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !loading) void run()
              }}
              placeholder="例如：导数描述的是变化快慢"
              aria-label="语义检索输入"
            />
          </label>
          <button className="btn primary" onClick={() => void run()} disabled={loading}>
            {loading ? '正在扩展检索…' : result ? '重新语义检索' : '语义检索'}
          </button>
        </div>

        {error ? <p className="semantic-error" role="alert">{error}</p> : null}
        {loading ? <div className="loading-block"><Spinner label="AI 正在生成相关检索词，再查本地资料库…" /></div> : null}

        {result ? (
          <>
            <div className="semantic-summary">
              <span>{result.total} 篇笔记</span>
              <span>{result.ai ? 'AI 语义扩展' : '本地检索回退'}</span>
              {result.expansions.length > 0 ? (
                <span className="semantic-expansions">
                  扩展词：{result.expansions.map((term) => <code key={term}>{term}</code>)}
                </span>
              ) : null}
            </div>
            {result.hits.length === 0 ? (
              <p className="semantic-empty">没有找到相关笔记。可以换一种说法，或在资料库中用本地全文检索。</p>
            ) : (
              <div className="semantic-results">
                {result.hits.map((hit) => (
                  <button
                    className="semantic-result"
                    key={hit.note.id}
                    onClick={() => {
                      onClose()
                      onOpen(hit.note.id)
                    }}
                  >
                    <span className="semantic-result-type">{typeLabel(hit.note.metadata.types[0] ?? 'other')}</span>
                    <strong>{hit.note.title}</strong>
                    <span className="semantic-result-summary">{hit.note.summary || '没有摘要'}</span>
                    {hit.snippet ? <span className="semantic-result-snippet">{hit.snippet}</span> : null}
                    <span className="semantic-result-meta">
                      {formatDate(hit.note.updatedAt)} · {hit.note.metadata.knowledgePoints.map((point) => point.name).join('、') || '未设置知识点'}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </>
        ) : null}

        <footer className="semantic-footer">
          <button className="btn ghost" onClick={onClose} disabled={loading}>关闭</button>
        </footer>
      </div>
    </div>
  )
}
