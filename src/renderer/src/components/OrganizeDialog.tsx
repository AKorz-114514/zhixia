import { useEffect, useMemo, useState } from 'react'
import type { NotePackageData } from '../../../core/types'
import type { AiCorrection } from '../../../core/ai/schema'
import type { NoteDetail } from '../../../shared/api'
import { BlockView } from './BlockView'
import { buildAssetUrls, STATUS_LABELS, typeLabel } from '../lib'
import { Icon, Spinner } from '../ui'

type ToastKind = 'ok' | 'error' | 'info'

const CORRECTION_CATEGORY_LABELS: Record<AiCorrection['category'], string> = {
  fact: '事实',
  logic: '逻辑',
  wording: '文字',
  terminology: '术语',
  structure: '结构',
  citation: '引用'
}

const CORRECTION_SEVERITY_LABELS: Record<AiCorrection['severity'], string> = {
  low: '轻微',
  medium: '中等',
  high: '严重'
}

function CorrectionsPanel({ corrections }: { corrections: AiCorrection[] }) {
  const count = corrections.length
  return (
    <section className="organize-corrections" aria-label="AI 发现并修正的问题">
      <header className="organize-corrections-head">
        <div className="organize-corrections-title">
          <Icon name="warning" />
          <strong>AI 发现并修正的问题</strong>
          <span className="organize-corrections-count">{count} 条</span>
        </div>
        <p>
          {count > 0
            ? '以下纠正已体现在候选稿中，保存前请核对。每条“原句”都能在上方来源资料中找到，如与原文不符请勿直接采用。'
            : '未发现可证实的错误。'}
        </p>
      </header>
      {count > 0 ? (
        <ol className="organize-correction-list">
          {corrections.map((item, index) => (
            <li key={index} className={`organize-correction severity-${item.severity}`}>
              <div className="organize-correction-tags">
                <span className="correction-tag correction-category">
                  {CORRECTION_CATEGORY_LABELS[item.category] ?? item.category}
                </span>
                <span className={`correction-tag correction-severity severity-${item.severity}`}>
                  {CORRECTION_SEVERITY_LABELS[item.severity] ?? item.severity}
                </span>
              </div>
              <dl className="organize-correction-diff">
                <div className="correction-original">
                  <dt>原句</dt>
                  <dd>{item.original}</dd>
                </div>
                <div className="correction-suggestion">
                  <dt>建议</dt>
                  <dd>{item.suggestion}</dd>
                </div>
              </dl>
              <p className="organize-correction-reason">
                <span>原因</span>
                {item.reason}
              </p>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  )
}

export function OrganizeDialog({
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
  const [candidate, setCandidate] = useState<NotePackageData | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [corrections, setCorrections] = useState<AiCorrection[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const organize = async () => {
    setLoading(true)
    setError(null)
    setWarnings([])
    setCorrections([])
    setCandidate(null)
    try {
      const response = await window.zhixia.notes.organize(note.pkg.manifest.noteId)
      if (!response.ok || !response.pkg) {
        setError(response.error ?? 'AI 整理失败')
        return
      }
      setCandidate(response.pkg)
      setWarnings(response.warnings ?? [])
      setCorrections(response.corrections ?? [])
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void organize()
    // Only the note id identifies this dialog's request; a fresh note opens a fresh dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.pkg.manifest.noteId])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, saving])

  const assetUrls = useMemo(() => (candidate ? buildAssetUrls(candidate) : {}), [candidate])
  useEffect(() => {
    return () => {
      for (const url of Object.values(assetUrls)) URL.revokeObjectURL(url)
    }
  }, [assetUrls])

  const sources = useMemo(
    () => new Map((candidate?.sources ?? []).map((source) => [source.id, source])),
    [candidate]
  )

  const save = async () => {
    if (!candidate || saving) return
    setSaving(true)
    try {
      const saved = await window.zhixia.notes.save(candidate)
      if (!saved.ok || !saved.pkg) {
        onToast('error', saved.error ?? '保存候选稿失败')
        return
      }
      onToast('ok', 'AI 整理候选已保存为新版本')
      onSaved(saved.pkg)
      onClose()
    } catch (cause) {
      onToast('error', (cause as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const metadata = candidate?.manifest.metadata

  return (
    <div
      className="verify-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="AI 整理候选"
      onClick={(event) => {
        if (event.target === event.currentTarget && !saving) onClose()
      }}
    >
      <div className="verify-dialog organize-dialog">
        <header className="verify-head">
          <div>
            <div className="eyebrow">AI 整理 / REORGANIZE</div>
            <h2>先对照，再决定是否采用</h2>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={saving} aria-label="关闭整理候选">×</button>
        </header>

        <p className="verify-note">
          本次整理会以笔记保存的原文快照（没有快照时使用正文块）为依据，生成一份待核对的候选稿。
          点击“采用并保存”前不会改动原笔记；应用后会形成新版本，原始来源、附件与旧版本仍可追溯。
        </p>

        <div className="organize-compare">
          <div>
            <span>当前</span>
            <strong>{note.pkg.blocks.length} 块</strong>
            <small>{note.pkg.manifest.title}</small>
          </div>
          <Icon name="chevron" size={16} />
          <div>
            <span>候选</span>
            <strong>{candidate ? `${candidate.blocks.length} 块` : loading ? '生成中…' : '—'}</strong>
            <small>{candidate?.manifest.title ?? '尚未生成'}</small>
          </div>
        </div>

        {loading ? (
          <div className="organize-loading"><Spinner /><span>正在阅读来源并重新整理…</span></div>
        ) : error ? (
          <div className="organize-error" role="alert">
            <Icon name="warning" />
            <div>
              <strong>这次没有生成候选稿</strong>
              <p>{error}</p>
              <button className="btn secondary" onClick={() => void organize()}>重试</button>
            </div>
          </div>
        ) : candidate && metadata ? (
          <>
            <CorrectionsPanel corrections={corrections} />
            <div className="organize-meta">
              <span>{typeLabel(metadata.types[0] ?? 'detail_note')}</span>
              <span>{STATUS_LABELS[metadata.status] ?? metadata.status}</span>
              {metadata.subjects.length > 0 ? <span>{metadata.subjects.join('、')}</span> : null}
              <span>候选稿尚未保存</span>
            </div>
            <div className="organize-copy">
              <strong>{candidate.manifest.title}</strong>
              {candidate.manifest.summary ? <p>{candidate.manifest.summary}</p> : null}
            </div>
            {warnings.length > 0 ? (
              <ul className="verify-warnings">
                {warnings.map((warning, index) => <li key={index}>{warning}</li>)}
              </ul>
            ) : null}
            <div className="organize-preview" aria-label="候选稿正文预览">
              {candidate.blocks.length === 0 ? (
                <p className="side-empty">候选稿没有可显示的正文块。</p>
              ) : (
                candidate.blocks.map((block) => (
                  <BlockView key={block.id} block={block} assetUrls={assetUrls} sources={sources} />
                ))
              )}
            </div>
          </>
        ) : null}

        <footer className="verify-foot">
          <button className="btn secondary" onClick={onClose} disabled={saving}>暂不采用</button>
          <button
            className="btn primary"
            onClick={() => void save()}
            disabled={!candidate || saving || loading}
          >
            {saving ? '保存中…' : '采用并保存为新版本'}
          </button>
        </footer>
      </div>
    </div>
  )
}
