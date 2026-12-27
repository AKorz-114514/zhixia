import { useEffect, useRef, useState } from 'react'
import type { NoteSummary, VerifyResponse } from '../../../shared/api'
import type { VerificationResult } from '../../../core/verify'
import { Spinner } from '../ui'

const VERIFY_LABELS: Record<string, string> = {
  supported: '有依据',
  contradicted: '发现矛盾',
  uncertain: '无法判断'
}

type RowStatus = 'pending' | 'running' | 'done' | 'error'

interface Row {
  noteId: string
  title: string
  status: RowStatus
  result?: VerificationResult
  error?: string
}

const MAX_BATCH_VERIFY = 20

function count(result: VerificationResult, status: string): number {
  return result.claims.filter((claim) => claim.status === status).length
}

export function BatchVerifyDialog({
  notes,
  onClose
}: {
  notes: NoteSummary[]
  onClose: () => void
}) {
  const chosen = notes.slice(0, MAX_BATCH_VERIFY)
  const [rows, setRows] = useState<Row[]>(() =>
    chosen.map((note) => ({ noteId: note.id, title: note.title, status: 'pending' }))
  )
  const [running, setRunning] = useState(true)
  const cancelRef = useRef(false)
  const startedRef = useRef(false)

  const stopAndClose = () => {
    cancelRef.current = true
    setRunning(false)
    onClose()
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') stopAndClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true

    const run = async () => {
      for (let index = 0; index < chosen.length; index++) {
        if (cancelRef.current) break
        const item = chosen[index]
        setRows((current) =>
          current.map((row, rowIndex) =>
            rowIndex === index ? { ...row, status: 'running' } : row
          )
        )
        try {
          if (!window.zhixia) throw new Error('未检测到应用桥接，无法发起核验。')
          const response: VerifyResponse = await window.zhixia.notes.verify(item.id)
          if (cancelRef.current) break
          if (!response.ok || !response.result) {
            throw new Error(response.error || '核验没有返回结果。')
          }
          setRows((current) =>
            current.map((row, rowIndex) =>
              rowIndex === index
                ? { ...row, status: 'done', result: response.result, error: undefined }
                : row
            )
          )
        } catch (error) {
          if (cancelRef.current) break
          setRows((current) =>
            current.map((row, rowIndex) =>
              rowIndex === index
                ? {
                    ...row,
                    status: 'error',
                    error: error instanceof Error ? error.message : String(error)
                  }
                : row
            )
          )
        }
      }
      if (!cancelRef.current) setRunning(false)
    }

    void run()
  }, [chosen])

  const completed = rows.filter((row) => row.status === 'done' || row.status === 'error').length
  const supported = rows.reduce((sum, row) => sum + (row.result ? count(row.result, 'supported') : 0), 0)
  const contradicted = rows.reduce(
    (sum, row) => sum + (row.result ? count(row.result, 'contradicted') : 0),
    0
  )
  const failures = rows.filter((row) => row.status === 'error').length

  return (
    <div
      className="verify-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="批量核验报告"
      onClick={(event) => {
        if (event.target === event.currentTarget) stopAndClose()
      }}
    >
      <div className="verify-dialog batch-verify-dialog">
        <header className="verify-head">
          <div>
            <div className="eyebrow">核验 / VERIFY BATCH</div>
            <h2>批量核验报告</h2>
          </div>
          <button className="icon-btn" onClick={stopAndClose} aria-label="停止并关闭批量核验">
            ×
          </button>
        </header>

        <p className="verify-note">
          最多核验 {MAX_BATCH_VERIFY} 篇。每篇只依据自身的笔记块，使用当前配置的模型服务逐篇核验；
          发现矛盾只给出建议，不会自动改写笔记。模型调用可能产生费用，请留意用量。
        </p>

        <div className="verify-summary">
          <div><strong>{completed}/{rows.length}</strong><span>已处理</span></div>
          <div><strong>{supported}</strong><span>有依据</span></div>
          <div><strong>{contradicted}</strong><span>发现矛盾</span></div>
          <div><strong>{failures}</strong><span>失败</span></div>
        </div>

        {running ? (
          <div className="batch-progress" role="status">
            <Spinner label={`正在核验 ${completed + 1}/${rows.length} 篇…`} />
          </div>
        ) : null}

        <div className="verify-list batch-list">
          {rows.map((row) => (
            <article key={row.noteId} className={`batch-row batch-${row.status}`}>
              <div className="batch-row-head">
                <div>
                  <h3>{row.title}</h3>
                  <span className="batch-status">
                    {row.status === 'pending'
                      ? '待核验'
                      : row.status === 'running'
                        ? '核验中…'
                        : row.status === 'done'
                          ? '已完成'
                          : '失败'}
                  </span>
                </div>
                {row.result ? (
                  <span className="batch-counts">
                    {row.result.claims.length} 条断言 · 有依据 {count(row.result, 'supported')} · 矛盾{' '}
                    {count(row.result, 'contradicted')} · 无法判断 {count(row.result, 'uncertain')}
                  </span>
                ) : null}
              </div>

              {row.error ? <p className="batch-error">{row.error}</p> : null}
              {row.status === 'pending' || row.status === 'running' ? (
                <p className="batch-wait">
                  {row.status === 'running' ? '正在检查这篇笔记的断言…' : '等待前面的笔记完成…'}
                </p>
              ) : null}

              {row.result ? (
                <>
                  {row.result.warnings.length > 0 ? (
                    <ul className="verify-warnings">
                      {row.result.warnings.map((warning, index) => (
                        <li key={index}>{warning}</li>
                      ))}
                    </ul>
                  ) : null}
                  <details className="batch-details">
                    <summary>查看断言（{row.result.claims.length}）</summary>
                    {row.result.claims.length === 0 ? (
                      <p className="side-empty">没有识别出可核查的事实性断言。</p>
                    ) : (
                      <div className="verify-list">
                        {row.result.claims.map((claim) => (
                          <article key={claim.id} className={`claim claim-${claim.status}`}>
                            <div className="claim-head">
                              <span className={`claim-status claim-${claim.status}`}>
                                {VERIFY_LABELS[claim.status] ?? claim.status}
                              </span>
                              <span className="claim-confidence">
                                置信度 {Math.round(claim.confidence * 100)}%
                              </span>
                            </div>
                            <p className="claim-statement">{claim.statement}</p>
                            {claim.rationale ? (
                              <p className="claim-rationale">{claim.rationale}</p>
                            ) : null}
                          </article>
                        ))}
                      </div>
                    )}
                  </details>
                </>
              ) : null}
            </article>
          ))}
        </div>

        <footer className="verify-foot">
          <button className="btn primary" onClick={stopAndClose}>
            {running ? '停止并关闭' : '关闭'}
          </button>
        </footer>
      </div>
    </div>
  )
}
