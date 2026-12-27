import { useEffect, useMemo, useRef, useState } from 'react'
import type { NoteMetadata, NotePackageData } from '../../../core/types'
import type { NoteDetail } from '../../../shared/api'
import type { VerificationResult, VerificationStatus } from '../../../core/verify'
import type { VerifyReportRecord } from '../../../core/learning-history'
import { knowledgePointDisplay } from '../../../core/knowledge'
import {
  DEFAULT_EXPORT_TEMPLATE,
  EXPORT_TEMPLATES,
  EXPORT_TEMPLATE_DESCRIPTIONS,
  EXPORT_TEMPLATE_LABELS,
  isExportTemplate,
  type ExportTemplate
} from '../../../core/export/template'
import { Editor } from './Editor'
import { QuizDialog } from './QuizDialog'
import { OrganizeDialog } from './OrganizeDialog'
import { RelationPanel } from './RelationPanel'
import { SimilarPanel } from './SimilarPanel'
import { VersionHistoryDialog } from './VersionHistoryDialog'
import { SelectionExportDialog } from './SelectionExportDialog'
import { DiagramDialog } from './DiagramDialog'
import { SplitNotesDialog } from './SplitNotesDialog'
import { ReaderBody, type ReadingStyle } from './ReaderBody'
import { Icon } from '../ui'
import {
  STATUS_LABELS,
  buildAssetUrls,
  formatDate,
  formatTime,
  sourceLabel,
  typeLabel
} from '../lib'

type ToastKind = 'ok' | 'error' | 'info'

const VERIFY_LABELS: Record<VerificationStatus, string> = {
  supported: '有依据',
  contradicted: '发现矛盾',
  uncertain: '无法判断'
}

const STYLE_LABELS: Record<ReadingStyle, string> = {
  article: '文稿',
  table: '表格',
  outline: '分点',
  mistake: '错题'
}

/** Tags are the primary switch; type and subject are a helpful fallback. */
function detectReadingStyle(metadata: NoteMetadata): ReadingStyle {
  const text = [...metadata.tags, ...metadata.subjects, ...metadata.types].join(' ').toLowerCase()
  if (metadata.types.includes('mistake') || /错题|订正|复盘/.test(text)) return 'mistake'
  if (/好词|好句|摘抄|词汇|金句|表格|对照/.test(text)) return 'table'
  if (/数学|物理|化学|公式|定理|分点/.test(text)) return 'outline'
  return 'article'
}

function readSavedStyle(noteId: string): ReadingStyle | 'auto' {
  try {
    const value = window.localStorage.getItem(`zhixia:reading-style:${noteId}`)
    if (value === 'article' || value === 'table' || value === 'outline' || value === 'mistake') return value
  } catch {
    // Ignore localStorage failures; automatic detection still works.
  }
  return 'auto'
}

export function ReaderView({
  note,
  onBack,
  onSaved,
  onDeleted,
  onToast,
  onOpenNote
}: {
  note: NoteDetail
  onBack: () => void
  onSaved: (pkg: NotePackageData) => void
  onDeleted: () => void
  onToast: (kind: ToastKind, text: string) => void
  onOpenNote: (noteId: string) => void
}) {
  const [draft, setDraft] = useState<NotePackageData>(note.pkg)
  const [warnings, setWarnings] = useState<string[]>(note.warnings)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [verifying, setVerifying] = useState(false)
  // A fresh result and a saved report share the same read-only view.
  const [verification, setVerification] = useState<Pick<VerificationResult, 'claims' | 'warnings'> | null>(null)
  const [savedVerify, setSavedVerify] = useState<VerifyReportRecord | null>(null)
  const [verifyRecordedAt, setVerifyRecordedAt] = useState<string | null>(null)
  const [verifyOpen, setVerifyOpen] = useState(false)
  const [quizOpen, setQuizOpen] = useState(false)
  const [organizeOpen, setOrganizeOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [selectionOpen, setSelectionOpen] = useState(false)
  const [diagramOpen, setDiagramOpen] = useState(false)
  const [splitOpen, setSplitOpen] = useState(false)
  const [exportTemplate, setExportTemplate] = useState<ExportTemplate>(DEFAULT_EXPORT_TEMPLATE)
  const [draftSavedAt, setDraftSavedAt] = useState<string | null>(null)
  const [recoveredDraft, setRecoveredDraft] = useState<
    { manifest: NotePackageData['manifest']; blocks: NotePackageData['blocks']; savedAt: string } | null
  >(null)
  const draftTimerRef = useRef<number | null>(null)

  const noteId = note.pkg.manifest.noteId
  const draftKey = `zhixia:draft:${noteId}`
  const [readingStyle, setReadingStyle] = useState<ReadingStyle | 'auto'>(() => readSavedStyle(noteId))

  const changeReadingStyle = (value: ReadingStyle | 'auto') => {
    setReadingStyle(value)
    try {
      const key = `zhixia:reading-style:${noteId}`
      if (value === 'auto') window.localStorage.removeItem(key)
      else window.localStorage.setItem(key, value)
    } catch {
      // A view preference is optional; never block reading on storage failure.
    }
  }

  const clearLocalDraft = () => {
    try {
      window.localStorage.removeItem(draftKey)
    } catch {
      // localStorage may be unavailable in a hardened renderer; the explicit save path still works.
    }
    setDraftSavedAt(null)
  }

  useEffect(() => {
    setDraft(note.pkg)
    setWarnings(note.warnings)
    setReadingStyle(readSavedStyle(note.pkg.manifest.noteId))
    setEditing(false)
    setBusy(null)
    setVerification(null)
    setVerifyOpen(false)
    setVerifying(false)
    setQuizOpen(false)
    setOrganizeOpen(false)
    setHistoryOpen(false)
    setSelectionOpen(false)
    setDiagramOpen(false)
    setSplitOpen(false)
    setDraftSavedAt(null)

    if (note.pkg.manifest.metadata.locked) {
      setRecoveredDraft(null)
      return
    }
    try {
      const raw = window.localStorage.getItem(`zhixia:draft:${note.pkg.manifest.noteId}`)
      if (!raw) {
        setRecoveredDraft(null)
        return
      }
      const parsed = JSON.parse(raw) as {
        manifest?: NotePackageData['manifest']
        blocks?: NotePackageData['blocks']
        savedAt?: string
      }
      if (!parsed.manifest || !Array.isArray(parsed.blocks) || !parsed.savedAt) {
        setRecoveredDraft(null)
        return
      }
      const newer = Date.parse(parsed.savedAt) > Date.parse(note.pkg.manifest.updatedAt)
      setRecoveredDraft(newer ? { manifest: parsed.manifest, blocks: parsed.blocks, savedAt: parsed.savedAt } : null)
    } catch {
      setRecoveredDraft(null)
    }
  }, [note.pkg.manifest.noteId, note.pkg.manifest.updatedAt, note.pkg.manifest.metadata.locked, note.warnings])

  useEffect(() => {
    let cancelled = false
    setSavedVerify(null)
    setVerifyRecordedAt(null)
    const targetId = note.pkg.manifest.noteId
    void (async () => {
      try {
        const report = await window.zhixia.learning.latestVerifyReport(targetId)
        if (!cancelled) setSavedVerify(report)
      } catch {
        if (!cancelled) setSavedVerify(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [note.pkg.manifest.noteId])

  useEffect(() => {
    if (!editing) {
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current)
        draftTimerRef.current = null
      }
      return
    }
    if (draft.manifest.metadata.locked) return
    if (draftTimerRef.current !== null) window.clearTimeout(draftTimerRef.current)
    draftTimerRef.current = window.setTimeout(() => {
      try {
        const savedAt = new Date().toISOString()
        window.localStorage.setItem(
          draftKey,
          JSON.stringify({ manifest: draft.manifest, blocks: draft.blocks, savedAt })
        )
        setDraftSavedAt(savedAt)
      } catch {
        // A full or unavailable localStorage must not interrupt typing. The user can still save explicitly.
      }
      draftTimerRef.current = null
    }, 800)
    return () => {
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current)
        draftTimerRef.current = null
      }
    }
  }, [draft, editing, draftKey])

  const assetUrls = useMemo(() => buildAssetUrls(draft), [draft])
  useEffect(() => {
    return () => {
      for (const url of Object.values(assetUrls)) URL.revokeObjectURL(url)
    }
  }, [assetUrls])

  const sources = useMemo(() => new Map(draft.sources.map((source) => [source.id, source])), [draft.sources])
  const metadata = draft.manifest.metadata
  const isDraft = metadata.status === 'needs_review' || metadata.status === 'ai_draft'
  const locked = Boolean(metadata.locked)
  const editingDisabled = busy !== null || locked
  const effectiveReadingStyle = readingStyle === 'auto' ? detectReadingStyle(metadata) : readingStyle
  const detectedReadingStyle = readingStyle === 'auto' ? effectiveReadingStyle : detectReadingStyle(metadata)

  const savePackage = async (next: NotePackageData, successMessage: string): Promise<boolean> => {
    setBusy('save')
    try {
      const result = await window.zhixia.notes.save(next)
      if (!result.ok || !result.pkg) {
        onToast('error', result.error ?? '保存失败')
        return false
      }
      setDraft(result.pkg)
      setWarnings([])
      setEditing(false)
      clearLocalDraft()
      onSaved(result.pkg)
      onToast('ok', successMessage)
      return true
    } catch (error) {
      onToast('error', (error as Error).message)
      return false
    } finally {
      setBusy(null)
    }
  }

  const save = async () => {
    await savePackage(draft, '已保存为新版本')
  }

  // 关联面板自行负责 toast 与 onSaved；这里只负责 busy 状态和保存结果。
  // 失败时不更新 draft，避免界面与磁盘上的笔记不一致。
  const saveRelations = async (
    next: NotePackageData
  ): Promise<{ ok: boolean; pkg?: NotePackageData; error?: string }> => {
    setBusy('relation')
    try {
      const result = await window.zhixia.notes.save(next)
      if (result.ok && result.pkg) {
        setDraft(result.pkg)
        setWarnings([])
      }
      return result
    } catch (error) {
      return { ok: false, error: (error as Error).message }
    } finally {
      setBusy(null)
    }
  }

  const markReviewed = async () => {
    const next: NotePackageData = {
      ...draft,
      manifest: {
        ...draft.manifest,
        metadata: { ...metadata, status: 'approved' }
      },
      blocks: draft.blocks.map((block) =>
        block.status === 'needs_review' || block.status === 'draft'
          ? { ...block, status: 'accepted' }
          : block
      )
    }
    await savePackage(next, '已标记为核对完成')
  }

  const toggleLock = async () => {
    const next: NotePackageData = {
      ...draft,
      manifest: {
        ...draft.manifest,
        metadata: { ...metadata, locked: !locked }
      }
    }
    await savePackage(next, locked ? '已解除锁定，可以继续编辑' : '已锁定，笔记内容暂不可修改')
  }

  const saveLocalDraftNow = () => {
    try {
      const savedAt = new Date().toISOString()
      window.localStorage.setItem(
        draftKey,
        JSON.stringify({ manifest: draft.manifest, blocks: draft.blocks, savedAt })
      )
      setDraftSavedAt(savedAt)
    } catch {
      // Leave the explicit save path as the source of truth when localStorage is unavailable.
    }
  }

  const handleBack = () => {
    if (editing) {
      saveLocalDraftNow()
      if (!window.confirm('编辑中的改动已暂存在本机草稿里，确定离开？')) return
    }
    onBack()
  }

  const restoreLocalDraft = () => {
    if (!recoveredDraft) return
    if (locked) return
    setDraft({
      ...draft,
      manifest: { ...draft.manifest, ...recoveredDraft.manifest, noteId: draft.manifest.noteId },
      blocks: recoveredDraft.blocks
    })
    setRecoveredDraft(null)
    setEditing(true)
  }

  const discardLocalDraft = () => {
    clearLocalDraft()
    setRecoveredDraft(null)
  }

  const exportAs = async (kind: 'docx' | 'pdf' | 'not', blockIds?: string[]) => {
    setBusy(kind)
    try {
      const result =
        kind === 'docx'
          ? await window.zhixia.notes.exportDocx(draft.manifest.noteId, blockIds, exportTemplate)
          : kind === 'pdf'
            ? await window.zhixia.notes.exportPdf(draft.manifest.noteId, blockIds, exportTemplate)
            : await window.zhixia.notes.exportNot(draft.manifest.noteId, blockIds)
      if (result.ok && result.path) {
        const name = result.path.replace(/^.*[\\/]/, '')
        setSelectionOpen(false)
        onToast('ok', `已导出：${name}`)
      } else if (result.error !== '已取消') {
        onToast('error', result.error ?? '导出失败')
      }
    } catch (error) {
      onToast('error', (error as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const remove = async () => {
    if (!window.confirm(`确定删除《${draft.manifest.title}》吗？这会移除本地 .not 文件，无法撤销。`)) return
    setBusy('delete')
    try {
      const result = await window.zhixia.notes.delete(draft.manifest.noteId)
      if (result.ok) {
        clearLocalDraft()
        onDeleted()
        onToast('ok', '笔记已删除')
      } else {
        onToast('error', result.error ?? '删除失败')
      }
    } catch (error) {
      onToast('error', (error as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const runVerify = async () => {
    setVerifying(true)
    try {
      const response = await window.zhixia.notes.verify(draft.manifest.noteId)
      if (!response.ok || !response.result) {
        onToast('error', response.error ?? '核验失败')
        return
      }
      setVerification(response.result)
      setVerifyRecordedAt(null)
      setVerifyOpen(true)
      onToast('ok', '核验完成；结果只作参考，不会自动改写笔记')
      try {
        setSavedVerify(await window.zhixia.learning.latestVerifyReport(draft.manifest.noteId))
      } catch {
        // Saved history is optional; the fresh report is already on screen.
      }
    } catch (error) {
      onToast('error', (error as Error).message)
    } finally {
      setVerifying(false)
    }
  }

  const pageInfo = [
    `${draft.blocks.length} 个块`,
    `版本 ${draft.manifest.revision}`,
    metadata.types.map(typeLabel).join(' / '),
    `重要度 ${metadata.importance}/5`,
    `难度 ${metadata.difficulty}/5`
  ]

  return (
    <div className="reader-page">
      <header className="reader-topbar">
        <button className="back-btn" onClick={handleBack} disabled={busy !== null}>
          <Icon name="back" />
          资料库
        </button>
        <div className="reader-topbar-center">
          {editing ? (
            <span className="editing-pill" title="编辑内容已自动暂存在本机；点击保存后才会写入 .not 并生成版本">
              编辑中{draftSavedAt ? ` · 草稿已暂存 ${formatTime(draftSavedAt)}` : ' · 自动暂存已开启'}
            </span>
          ) : locked ? (
            <span className="local-pill"><Icon name="lock" size={12} />已锁定</span>
          ) : (
            <span className="local-pill"><span className="dot" />本地 .not</span>
          )}
        </div>
        {!editing ? (
          <div className="reader-top-actions">
            <button
              className="btn small"
              onClick={() => setHistoryOpen(true)}
              disabled={busy !== null}
              title="查看并恢复历史版本"
            >
              <Icon name="history" size={16} />历史
            </button>
            <button
              className="btn small"
              onClick={() => void toggleLock()}
              disabled={busy !== null}
              title={locked ? '解除锁定，允许编辑' : '锁定笔记，防止误改'}
            >
              <Icon name={locked ? 'lock' : 'settings'} size={16} />{locked ? '解锁' : '锁定'}
            </button>
            <button className="btn small" onClick={() => setEditing(true)} disabled={editingDisabled}>
              <Icon name="edit" size={16} />编辑
            </button>
            <button
              className="btn small"
              onClick={() => setSplitOpen(true)}
              disabled={busy !== null || draft.blocks.length === 0}
              title="按正文中的标题小节拆分为多篇独立笔记，原笔记保持不变"
            >
              <Icon name="file" size={16} />拆分
            </button>
            <button
              className="btn small"
              onClick={() => setOrganizeOpen(true)}
              disabled={editingDisabled}
              title="用当前 AI 服务重新整理这篇笔记，先生成候选稿"
            >
              <Icon name="spark" size={16} />AI 整理
            </button>
            <button
              className="btn small"
              onClick={() => setDiagramOpen(true)}
              disabled={editingDisabled || draft.blocks.length === 0}
              title="选择笔记块，让 AI 画成结构图或示意图并插入笔记"
            >
              <Icon name="spark" size={16} />AI 画图
            </button>
            <button className="btn small" onClick={() => void runVerify()} disabled={busy !== null || verifying}>
              <Icon name="spark" size={16} />{verifying ? '核验中…' : '核验'}
            </button>
            <button className="btn small" onClick={() => setQuizOpen(true)} disabled={busy !== null}>
              <Icon name="check" size={16} />测验
            </button>
            <label className="export-template-field" title={EXPORT_TEMPLATE_DESCRIPTIONS[exportTemplate]}>
              <span>版式</span>
              <select
                className="export-template-select"
                aria-label="Word / PDF 导出模板"
                value={exportTemplate}
                onChange={(event) => {
                  if (isExportTemplate(event.target.value)) setExportTemplate(event.target.value)
                }}
                disabled={busy !== null}
              >
                {EXPORT_TEMPLATES.map((template) => (
                  <option key={template} value={template} title={EXPORT_TEMPLATE_DESCRIPTIONS[template]}>
                    {EXPORT_TEMPLATE_LABELS[template]}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn small" onClick={() => void exportAs('docx')} disabled={busy !== null}>
              {busy === 'docx' ? '导出中…' : 'Word'}
            </button>
            <button className="btn small" onClick={() => void exportAs('pdf')} disabled={busy !== null}>
              {busy === 'pdf' ? '导出中…' : 'PDF'}
            </button>
            <button className="btn small ghost" onClick={() => void exportAs('not')} disabled={busy !== null}>
              {busy === 'not' ? '打包中…' : '.not'}
            </button>
            <button className="btn small" onClick={() => setSelectionOpen(true)} disabled={busy !== null || draft.blocks.length === 0}>
              <Icon name="export" size={15} />选区导出
            </button>
            <button className="icon-btn danger" onClick={() => void remove()} disabled={busy !== null || locked} aria-label="删除笔记" title={locked ? '锁定的笔记不可删除' : '删除笔记'}>
              <Icon name="trash" size={18} />
            </button>
          </div>
        ) : null}
      </header>

      <div className="reader-layout">
        <main className="reader-main">
          {!editing && recoveredDraft ? (
            <div className="review-banner draft-recovery">
              <Icon name="edit" />
              <div>
                <strong>发现上次自动暂存的草稿</strong>
                <span>暂存时间 {formatTime(recoveredDraft.savedAt)}；它还没有写入 .not。恢复后请检查并手动保存为新版本。</span>
              </div>
              <div className="draft-recovery-actions">
                <button className="btn small secondary" onClick={restoreLocalDraft}>恢复草稿</button>
                <button className="btn small ghost" onClick={discardLocalDraft}>丢弃</button>
              </div>
            </div>
          ) : null}
          {editing ? (
            <Editor
              pkg={draft}
              onChange={setDraft}
              onCancel={() => {
                clearLocalDraft()
                setDraft(note.pkg)
                setEditing(false)
              }}
              onSave={() => void save()}
              busy={busy !== null}
              locked={locked}
              onShowHistory={() => setHistoryOpen(true)}
            />
          ) : (
            <>
              <div className="reader-hero">
                <div className="note-meta-row">
                  <span className="type-pill">{typeLabel(metadata.types[0] ?? 'other')}</span>
                  <span className={`status-pill status-${metadata.status}`}>{STATUS_LABELS[metadata.status] ?? metadata.status}</span>
                  {metadata.subjects.map((subject) => <span key={subject} className="subject-chip">{subject}</span>)}
                </div>
                <h1>{draft.manifest.title}</h1>
                {draft.manifest.summary ? <p className="reader-summary">{draft.manifest.summary}</p> : null}
                <div className="reader-meta">
                  <span>更新于 {formatDate(draft.manifest.updatedAt)}</span>
                  <span>创建于 {formatDate(draft.manifest.createdAt)}</span>
                  <span>{draft.sources.length} 个来源</span>
                </div>
                {metadata.tags.length > 0 ? (
                  <div className="reader-tags">
                    {metadata.tags.map((tag) => <span key={tag} className="tag">{tag}</span>)}
                  </div>
                ) : null}
                {warnings.length > 0 ? (
                  <div className="reader-warning">
                    <Icon name="warning" size={16} />
                    <span>{warnings.slice(0, 2).join('；')}</span>
                  </div>
                ) : null}
                {isDraft ? (
                  <div className="review-banner">
                    <Icon name="spark" />
                    <div>
                      <strong>这是一份待核对的整理稿</strong>
                      <span>AI 生成的内容已逐块标注来源与置信度；请对照右侧来源，确认后再标记为已核对。</span>
                    </div>
                    <button className="btn small secondary" onClick={() => void markReviewed()} disabled={busy !== null || locked}>
                      {busy === 'save' ? '保存中…' : '标记为已核对'}
                    </button>
                  </div>
                ) : null}
              </div>

              <div className="reader-style-bar" role="group" aria-label="阅读显示方式">
                <span className="reader-style-label">显示方式</span>
                <div className="reader-style-options">
                  <button
                    className={`style-option ${readingStyle === 'auto' ? 'is-active' : ''}`}
                    onClick={() => changeReadingStyle('auto')}
                    title="根据 .not 标签自动选择显示方式"
                  >
                    自动 · {STYLE_LABELS[detectedReadingStyle]}
                  </button>
                  {(Object.keys(STYLE_LABELS) as ReadingStyle[]).map((style) => (
                    <button
                      key={style}
                      className={`style-option ${readingStyle === style ? 'is-active' : ''}`}
                      onClick={() => changeReadingStyle(style)}
                    >
                      {STYLE_LABELS[style]}
                    </button>
                  ))}
                </div>
              </div>

              {draft.blocks.length === 0 ? (
                <div className="empty-state compact">
                  <h2>这篇笔记还没有正文</h2>
                  <p>点击“编辑”补充段落，或重新导入一份资料。</p>
                </div>
              ) : (
                <ReaderBody
                  blocks={draft.blocks}
                  mode={effectiveReadingStyle}
                  assetUrls={assetUrls}
                  sources={sources}
                />
              )}
            </>
          )}
        </main>

        <aside className="reader-side">
          <section className="side-card">
            <div className="side-card-head">
              <h2>来源</h2>
              <span>{draft.sources.length}</span>
            </div>
            {draft.sources.length === 0 ? (
              <p className="side-empty">这可能是手工创建的笔记，暂无可追溯来源。</p>
            ) : (
              <ul className="source-list">
                {draft.sources.map((source) => (
                  <li key={source.id}>
                    <span className="source-kind">{source.kind}</span>
                    <div>
                      <strong title={source.uri}>{sourceLabel(source)}</strong>
                      <small>
                        {source.title ? `${source.title} · ` : ''}
                        {formatTime(source.retrievedAt)}
                        {source.originalIncluded ? ' · 原文件已随包保存' : ''}
                      </small>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="side-card">
            <div className="side-card-head">
              <h2>属性</h2>
            </div>
            <dl className="property-list">
              <div><dt>学科</dt><dd>{metadata.subjects.length ? metadata.subjects.join('、') : '未设置'}</dd></div>
              <div><dt>知识点</dt><dd>{metadata.knowledgePoints.length ? knowledgePointDisplay(metadata.knowledgePoints) : '未设置'}</dd></div>
              <div><dt>整理状态</dt><dd>{STATUS_LABELS[metadata.status] ?? metadata.status}</dd></div>
              <div><dt>文件大小</dt><dd>{pageInfo.join(' · ')}</dd></div>
            </dl>
          </section>

          <RelationPanel
            pkg={draft}
            onSave={saveRelations}
            onSaved={onSaved}
            onToast={onToast}
            disabled={busy !== null || editing}
          />

          <SimilarPanel noteId={draft.manifest.noteId} onOpen={onOpenNote} />

          {savedVerify ? (
            <section className="side-card">
              <div className="side-card-head">
                <h2>上次核验</h2>
                <span>{formatDate(savedVerify.recordedAt)}</span>
              </div>
              <p className="side-text">
                {savedVerify.summary.total} 条断言：有依据 {savedVerify.summary.supported} · 发现矛盾 {savedVerify.summary.contradicted} · 无法判断 {savedVerify.summary.uncertain}
              </p>
              <button
                className="btn small verify-history-btn"
                onClick={() => {
                  setVerification({ claims: savedVerify.claims, warnings: savedVerify.warnings })
                  setVerifyRecordedAt(savedVerify.recordedAt)
                  setVerifyOpen(true)
                }}
              >
                查看上次核验报告
              </button>
            </section>
          ) : null}

          <section className="side-card subtle-card">
            <div className="side-card-head">
              <h2>可追溯</h2>
            </div>
            <p className="side-text">
              每个 AI 块都保留来源引用；修改会形成新版本。原始文件与解析快照不随编辑改变。
            </p>
            <div className="trace-id">note_id: {draft.manifest.noteId}</div>
          </section>
        </aside>
      </div>

      {verifyOpen && verification ? (
        <div className="verify-overlay" role="dialog" aria-modal="true" aria-label="核验报告">
          <div className="verify-dialog">
            <header className="verify-head">
              <div>
                <div className="eyebrow">核验 / VERIFY</div>
                <h2>这份笔记的断言核查</h2>
              </div>
              <button className="icon-btn" onClick={() => setVerifyOpen(false)} aria-label="关闭核验报告">×</button>
            </header>
            <p className="verify-note">
              只读报告：证据来自本篇笔记的块；核验不会联网，也不会自动改写正文。发现矛盾时请手动修改并保存为新版本。
              {verifyRecordedAt ? ` 这份报告保存于 ${formatTime(verifyRecordedAt)}。` : ''}
            </p>
            <div className="verify-summary">
              <div><strong>{verification.claims.filter((claim) => claim.status === 'supported').length}</strong><span>有依据</span></div>
              <div><strong>{verification.claims.filter((claim) => claim.status === 'contradicted').length}</strong><span>发现矛盾</span></div>
              <div><strong>{verification.claims.filter((claim) => claim.status === 'uncertain').length}</strong><span>无法判断</span></div>
              <div><strong>{verification.claims.length}</strong><span>断言总数</span></div>
            </div>
            {verification.warnings.length > 0 ? (
              <ul className="verify-warnings">
                {verification.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
              </ul>
            ) : null}
            <div className="verify-list">
              {verification.claims.length === 0 ? (
                <p className="side-empty">没有识别出可核查的事实性断言。</p>
              ) : (
                verification.claims.map((claim) => (
                  <article key={claim.id} className={`claim claim-${claim.status}`}>
                    <div className="claim-head">
                      <span className={`claim-status claim-${claim.status}`}>{VERIFY_LABELS[claim.status]}</span>
                      <span className="claim-confidence">置信度 {Math.round(claim.confidence * 100)}%</span>
                    </div>
                    <p className="claim-statement">{claim.statement}</p>
                    {claim.rationale ? <p className="claim-rationale">{claim.rationale}</p> : null}
                    {claim.evidence.length > 0 ? (
                      <div className="claim-evidence">
                        {claim.evidence.map((item, index) => (
                          <blockquote key={`${item.blockId}-${index}`}>
                            {item.quote}
                            <cite>块 {item.blockId}</cite>
                          </blockquote>
                        ))}
                      </div>
                    ) : null}
                    {claim.suggestedFix ? (
                      <p className="claim-fix"><strong>建议修改：</strong>{claim.suggestedFix}</p>
                    ) : null}
                  </article>
                ))
              )}
            </div>
            <footer className="verify-foot">
              <button className="btn primary" onClick={() => setVerifyOpen(false)}>关闭</button>
            </footer>
          </div>
        </div>
      ) : null}

      {historyOpen ? (
        <VersionHistoryDialog
          noteId={draft.manifest.noteId}
          onClose={() => setHistoryOpen(false)}
          onRestored={(pkg) => {
            setDraft(pkg)
            setWarnings([])
            setEditing(false)
            onSaved(pkg)
          }}
          onToast={onToast}
        />
      ) : null}

      {selectionOpen ? (
        <SelectionExportDialog
          blocks={draft.blocks}
          busy={busy}
          template={exportTemplate}
          onTemplateChange={setExportTemplate}
          onClose={() => setSelectionOpen(false)}
          onExport={(kind, blockIds) => void exportAs(kind, blockIds)}
        />
      ) : null}

      {splitOpen ? (
        <SplitNotesDialog
          pkg={draft}
          onClose={() => setSplitOpen(false)}
          onToast={onToast}
        />
      ) : null}

      {diagramOpen ? (
        <DiagramDialog
          note={{ pkg: draft, warnings }}
          onClose={() => setDiagramOpen(false)}
          onSaved={(pkg) => {
            setDraft(pkg)
            setWarnings([])
            setEditing(false)
            onSaved(pkg)
          }}
          onToast={onToast}
        />
      ) : null}

      {organizeOpen ? (
        <OrganizeDialog
          note={{ pkg: draft, warnings }}
          onClose={() => setOrganizeOpen(false)}
          onSaved={(pkg) => {
            setDraft(pkg)
            setWarnings([])
            setEditing(false)
            onSaved(pkg)
          }}
          onToast={onToast}
        />
      ) : null}

      {quizOpen ? (
        <QuizDialog
          noteId={draft.manifest.noteId}
          noteTitle={draft.manifest.title}
          onClose={() => setQuizOpen(false)}
          onToast={onToast}
        />
      ) : null}
    </div>
  )
}
