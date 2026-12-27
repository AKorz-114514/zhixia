import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import type { NotePackageData, NoteSummary, RelationRecord, RelationType } from '../../../core/types'
import { newId } from '../../../core/ids'
import { Icon, Spinner } from '../ui'
import './RelationPanel.css'

export type RelationToastKind = 'ok' | 'error' | 'info'

export interface RelationSaveResult {
  ok: boolean
  pkg?: NotePackageData
  error?: string
}

export interface RelationPanelProps {
  /** 当前打开的笔记包（ReaderView 的 draft）。 */
  pkg: NotePackageData
  /** 调用 notes.save；成功时需返回保存后的 pkg。 */
  onSave: (next: NotePackageData) => Promise<RelationSaveResult>
  /** 保存成功后通知父级（ReaderView → App）。 */
  onSaved: (pkg: NotePackageData) => void
  onToast: (kind: RelationToastKind, text: string) => void
  /** 编辑中或父级有其他操作时禁用所有写操作。 */
  disabled: boolean
}

export const RELATION_TYPE_ORDER: RelationType[] = [
  'belongsTo',
  'relatedTo',
  'prerequisite',
  'contains',
  'contrastsWith',
  'sameMistake',
  'sourceOf'
]

export const RELATION_TYPE_LABELS: Record<RelationType, string> = {
  belongsTo: '属于',
  relatedTo: '相关',
  prerequisite: '前置',
  contains: '包含',
  contrastsWith: '对比',
  sameMistake: '同类错题',
  sourceOf: '来源'
}

/** 从当前笔记视角解释关系类型，用于按钮提示与表单说明。 */
export const RELATION_TYPE_HINTS: Record<RelationType, string> = {
  belongsTo: '本篇属于目标笔记',
  relatedTo: '本篇与目标笔记内容相关',
  prerequisite: '本篇是目标笔记的前置知识',
  contains: '本篇包含目标笔记',
  contrastsWith: '本篇与目标笔记形成对比',
  sameMistake: '本篇与目标笔记属于同一种错误',
  sourceOf: '本篇是目标笔记的来源'
}

const MAX_CANDIDATES = 50

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 12)}…` : id
}

function noteMatches(note: NoteSummary, keyword: string): boolean {
  const subjects = note.metadata?.subjects ?? []
  const tags = note.metadata?.tags ?? []
  const knowledgePoints = (note.metadata?.knowledgePoints ?? []).flatMap((point) => [
    point.name,
    ...(point.paths ?? [])
  ])
  return [note.title, note.summary, ...subjects, ...tags, ...knowledgePoints]
    .join('\n')
    .toLowerCase()
    .includes(keyword)
}

function noteMeta(note: NoteSummary): string {
  const subjects = note.metadata?.subjects ?? []
  const tags = note.metadata?.tags ?? []
  const parts = [...subjects.slice(0, 2), ...tags.slice(0, 2)]
  if (parts.length > 0) return parts.join(' · ')
  return `${note.blockCount} 个块`
}

export function RelationPanel({ pkg, onSave, onSaved, onToast, disabled }: RelationPanelProps) {
  const noteId = pkg.manifest.noteId
  const searchId = useId()
  const typeLabelId = useId()

  const [notes, setNotes] = useState<NoteSummary[]>([])
  const [loadingNotes, setLoadingNotes] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [query, setQuery] = useState('')
  const [targetId, setTargetId] = useState<string | null>(null)
  const [relationType, setRelationType] = useState<RelationType>('relatedTo')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const requestSeq = useRef(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const candidateListRef = useRef<HTMLDivElement>(null)

  const loadCandidates = useCallback(async () => {
    const seq = ++requestSeq.current
    setLoadingNotes(true)
    setLoadError(null)
    try {
      const result = await window.zhixia.notes.list()
      if (requestSeq.current !== seq) return
      setNotes(result.hits.map((hit) => hit.note))
    } catch (error) {
      if (requestSeq.current !== seq) return
      setLoadError((error as Error).message || '读取笔记列表失败')
    } finally {
      if (requestSeq.current === seq) setLoadingNotes(false)
    }
  }, [])

  useEffect(() => {
    void loadCandidates()
    return () => {
      // 使仍在途的旧请求失效，避免切换笔记后写入过期标题。
      requestSeq.current += 1
    }
  }, [loadCandidates, noteId])

  useEffect(() => {
    setAdding(false)
    setQuery('')
    setTargetId(null)
    setRelationType('relatedTo')
    setSaveError(null)
  }, [noteId])

  useEffect(() => {
    if (adding) searchRef.current?.focus()
  }, [adding])

  const noteTitles = useMemo(() => {
    const map = new Map<string, string>()
    for (const note of notes) map.set(note.id, note.title)
    return map
  }, [notes])

  const candidates = useMemo(() => notes.filter((note) => note.id !== noteId), [notes, noteId])

  // 资料库刷新后目标笔记若已不存在，清空选择，避免提交一个已失效的目标。
  useEffect(() => {
    if (!targetId || loadingNotes) return
    if (!candidates.some((note) => note.id === targetId)) setTargetId(null)
  }, [candidates, loadingNotes, targetId])
  const normalizedQuery = query.trim().toLowerCase()
  const filtered = useMemo(
    () => (normalizedQuery ? candidates.filter((note) => noteMatches(note, normalizedQuery)) : candidates),
    [candidates, normalizedQuery]
  )
  const visible = useMemo(() => filtered.slice(0, MAX_CANDIDATES), [filtered])
  const rovingId = visible.some((note) => note.id === targetId) ? targetId : visible[0]?.id
  const selectedTarget = targetId ? candidates.find((note) => note.id === targetId) : undefined

  const outgoing = useMemo(() => pkg.relations.filter((relation) => relation.from === noteId), [pkg.relations, noteId])

  const locked = disabled || saving

  const resolveTitle = (id: string): { text: string; missing: boolean } => {
    const title = noteTitles.get(id)
    if (title !== undefined) return { text: title || '未命名笔记', missing: false }
    if (loadingNotes) return { text: `正在读取笔记标题（${shortId(id)}）…`, missing: true }
    return { text: `已删除或无法访问的笔记（${shortId(id)}）`, missing: true }
  }

  const openForm = () => {
    if (locked) return
    setSaveError(null)
    setAdding(true)
  }

  const closeForm = () => {
    if (saving) return
    setAdding(false)
    setQuery('')
    setTargetId(null)
    setRelationType('relatedTo')
    setSaveError(null)
  }

  const handleQueryChange = (value: string) => {
    setQuery(value)
    const keyword = value.trim().toLowerCase()
    if (!targetId || !keyword) return
    const chosen = candidates.find((note) => note.id === targetId)
    // 目标被新的关键词过滤掉时清空选择，避免提交一个不可见的目标。
    if (chosen && !noteMatches(chosen, keyword)) setTargetId(null)
  }

  const focusFirstCandidate = () => {
    candidateListRef.current?.querySelector<HTMLButtonElement>('.rel-candidate')?.focus()
  }

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusFirstCandidate()
    }
  }

  const handleCandidateKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    const buttons = candidateListRef.current?.querySelectorAll<HTMLButtonElement>('.rel-candidate')
    if (!buttons || buttons.length === 0) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowDown') nextIndex = (index + 1) % buttons.length
    else if (event.key === 'ArrowUp') nextIndex = (index - 1 + buttons.length) % buttons.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = buttons.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    const nextButton = buttons[nextIndex]
    nextButton?.focus()
    const nextId = nextButton?.dataset.noteId
    if (nextId) setTargetId(nextId)
  }

  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape' && !saving) {
      event.preventDefault()
      closeForm()
    }
  }

  const reportError = (message: string) => {
    setSaveError(message)
    onToast('error', message)
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (locked) return
    if (!targetId) {
      onToast('info', '请先选择要关联的目标笔记')
      return
    }
    const target = candidates.find((note) => note.id === targetId)
    if (!target) {
      reportError('目标笔记已不可用，请重新选择')
      return
    }
    if (outgoing.some((relation) => relation.to === targetId && relation.type === relationType)) {
      onToast('info', '已经存在相同的关系，无需重复添加')
      return
    }
    const relation: RelationRecord = {
      id: newId('rel'),
      from: noteId,
      to: targetId,
      type: relationType,
      origin: 'user',
      confirmed: true
    }
    const next: NotePackageData = {
      ...pkg,
      relations: [...pkg.relations, relation]
    }
    setSaving(true)
    setSaveError(null)
    try {
      const result = await onSave(next)
      if (!result.ok || !result.pkg) {
        reportError(result.error ?? '保存关联失败')
        return
      }
      onSaved(result.pkg)
      onToast('ok', `已添加与《${target.title || '未命名笔记'}》的关联`)
      setAdding(false)
      setQuery('')
      setTargetId(null)
      setRelationType('relatedTo')
    } catch (error) {
      reportError((error as Error).message || '保存关联失败')
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (relation: RelationRecord) => {
    if (locked) return
    const label = RELATION_TYPE_LABELS[relation.type] ?? relation.type
    const targetTitle = resolveTitle(relation.to).text
    if (
      !window.confirm(
        `确定删除与《${targetTitle}》的“${label}”关联吗？将保存为新版本，之后仍可重新添加。`
      )
    ) {
      return
    }
    const next: NotePackageData = {
      ...pkg,
      relations: pkg.relations.filter((item) => item !== relation)
    }
    setSaving(true)
    setSaveError(null)
    try {
      const result = await onSave(next)
      if (!result.ok || !result.pkg) {
        reportError(result.error ?? '删除关联失败')
        return
      }
      onSaved(result.pkg)
      onToast('ok', '已删除关联')
    } catch (error) {
      reportError((error as Error).message || '删除关联失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section
      className="side-card relation-card"
      aria-labelledby="relation-panel-title"
      aria-busy={saving}
    >
      <div className="side-card-head">
        <h2 id="relation-panel-title">关联</h2>
        <span>{outgoing.length}</span>
      </div>

      {outgoing.length === 0 ? (
        <p className="rel-empty">还没有关联。可以把这篇笔记和资料库里的其他笔记连起来。</p>
      ) : (
        <ul className="rel-list">
          {outgoing.map((relation) => {
            const target = resolveTitle(relation.to)
            const label = RELATION_TYPE_LABELS[relation.type] ?? relation.type
            return (
              <li key={relation.id} className="rel-item">
                <div className="rel-item-main">
                  <span className="rel-type">{label}</span>
                  <span
                    className={`rel-target${target.missing ? ' missing' : ''}`}
                    title={target.text}
                  >
                    {target.text}
                  </span>
                  {relation.origin === 'ai' || !relation.confirmed ? (
                    <span className="rel-origin">
                      {relation.origin === 'ai' ? 'AI 建议' : '手动添加'}
                      {relation.confirmed ? '' : ' · 待确认'}
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="rel-del"
                  onClick={() => void handleDelete(relation)}
                  disabled={locked}
                  aria-label={`删除与《${target.text}》的“${label}”关联`}
                  title="删除关联"
                >
                  删除
                </button>
              </li>
            )
          })}
        </ul>
      )}

      {loadingNotes && !adding && outgoing.length === 0 ? (
        <div className="rel-state rel-loading">
          <Spinner label="正在读取资料库…" />
        </div>
      ) : null}

      {loadError && !adding ? (
        <div className="rel-error" role="alert">
          <span>读取资料库失败，目标笔记标题可能无法显示：{loadError}</span>
          <button
            type="button"
            className="rel-text-btn"
            onClick={() => void loadCandidates()}
            disabled={locked}
          >
            重试
          </button>
        </div>
      ) : null}

      {!adding ? (
        <button type="button" className="btn small dashed rel-add" onClick={openForm} disabled={locked}>
          <Icon name="link" size={14} />
          添加关联
        </button>
      ) : (
        <form
          className="rel-form"
          aria-label="添加关联"
          onSubmit={(event) => void handleSubmit(event)}
          onKeyDown={handleFormKeyDown}
        >
          <div className="rel-field">
            <div className="rel-field-head">
              <label className="rel-label" htmlFor={searchId}>
                目标笔记
              </label>
              <button
                type="button"
                className="rel-text-btn"
                onClick={() => void loadCandidates()}
                disabled={locked || loadingNotes}
              >
                {loadingNotes ? '读取中…' : '刷新'}
              </button>
            </div>
            <input
              id={searchId}
              ref={searchRef}
              type="search"
              className="rel-search"
              value={query}
              onChange={(event) => handleQueryChange(event.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="搜索标题、摘要、标签或知识点"
              autoComplete="off"
              disabled={locked}
            />
          </div>

          {loadingNotes ? (
            <div className="rel-state">
              <Spinner label="正在读取资料库…" />
            </div>
          ) : loadError ? (
            <div className="rel-error" role="alert">
              <span>读取候选笔记失败：{loadError}</span>
              <button
                type="button"
                className="rel-text-btn"
                onClick={() => void loadCandidates()}
                disabled={locked}
              >
                重试
              </button>
            </div>
          ) : candidates.length === 0 ? (
            <p className="rel-state">资料库里还没有其他笔记可以作为关联目标。</p>
          ) : visible.length === 0 ? (
            <p className="rel-state">没有找到匹配“{query.trim()}”的笔记。</p>
          ) : (
            <div
              ref={candidateListRef}
              className="rel-candidates"
              role="group"
              aria-label="候选笔记"
            >
              {visible.map((note, index) => {
                const selected = targetId === note.id
                return (
                  <button
                    key={note.id}
                    type="button"
                    className="rel-candidate"
                    data-note-id={note.id}
                    aria-pressed={selected}
                    tabIndex={note.id === rovingId ? 0 : -1}
                    onClick={() => setTargetId(note.id)}
                    onKeyDown={(event) => handleCandidateKeyDown(event, index)}
                    disabled={locked}
                  >
                    <span className="rel-candidate-title">{note.title || '未命名笔记'}</span>
                    <span className="rel-candidate-meta">{noteMeta(note)}</span>
                  </button>
                )
              })}
            </div>
          )}

          {selectedTarget ? (
            <p className="rel-selected">已选：{selectedTarget.title || '未命名笔记'}</p>
          ) : null}

          <div className="rel-field">
            <span className="rel-label" id={typeLabelId}>
              关系类型
            </span>
            <div className="rel-types" role="group" aria-labelledby={typeLabelId}>
              {RELATION_TYPE_ORDER.map((value) => (
                <button
                  key={value}
                  type="button"
                  className="rel-type-chip"
                  aria-pressed={relationType === value}
                  title={RELATION_TYPE_HINTS[value]}
                  onClick={() => setRelationType(value)}
                  disabled={locked}
                >
                  {RELATION_TYPE_LABELS[value]}
                </button>
              ))}
            </div>
            <p className="rel-type-hint">{RELATION_TYPE_HINTS[relationType]}</p>
          </div>

          {saveError ? (
            <p className="rel-error" role="alert">
              {saveError}
            </p>
          ) : null}

          <div className="rel-form-actions">
            <button
              type="submit"
              className="btn small primary"
              disabled={locked || loadingNotes || !targetId}
            >
              {saving ? '保存中…' : '添加'}
            </button>
            <button
              type="button"
              className="btn small ghost"
              onClick={closeForm}
              disabled={saving}
            >
              取消
            </button>
          </div>
        </form>
      )}

      {saveError && !adding ? (
        <p className="rel-error" role="alert">
          {saveError}
        </p>
      ) : null}
      {saving ? (
        <p className="rel-hint" role="status">
          正在保存关联…
        </p>
      ) : disabled ? (
        <p className="rel-hint">正在编辑或有其他操作进行中，暂时不能修改关联。</p>
      ) : null}
    </section>
  )
}
