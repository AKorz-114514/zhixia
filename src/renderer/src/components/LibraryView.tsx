import { useState } from 'react'
import type { NoteType } from '../../../core/types'
import type { NoteSummary, SearchResult } from '../../../shared/api'
import { Icon, Spinner } from '../ui'
import { STATUS_LABELS, formatDate, typeLabel } from '../lib'
import { FilterPanel, type AdvancedFilterState, type SearchSort } from './FilterPanel'
import { NotePickerDialog } from './NotePickerDialog'
import { QuizDialog } from './QuizDialog'
import { BatchVerifyDialog } from './BatchVerifyDialog'
import { SemanticSearchDialog } from './SemanticSearchDialog'
import { MergeNotesDialog } from './MergeNotesDialog'

const FILTERS: Array<{ value: NoteType | 'all'; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'detail_note', label: '细节笔记' },
  { value: 'mistake', label: '错题' },
  { value: 'summary', label: '摘要' },
  { value: 'other', label: '其他' }
]

export function LibraryView({
  result,
  loading,
  query,
  onQuery,
  filter,
  onFilter,
  advancedFilters,
  onAdvancedFilters,
  sort,
  onSortChange,
  activeFilterCount,
  onResetFilters,
  onOpen,
  onImportFiles,
  onGoImport,
  onToast,
  importing
}: {
  result: SearchResult | null
  loading: boolean
  query: string
  onQuery: (value: string) => void
  filter: NoteType | 'all'
  onFilter: (value: NoteType | 'all') => void
  advancedFilters: AdvancedFilterState
  onAdvancedFilters: (value: AdvancedFilterState) => void
  sort: SearchSort
  onSortChange: (value: SearchSort) => void
  activeFilterCount: number
  onResetFilters: () => void
  onOpen: (noteId: string) => void
  onImportFiles: () => void
  onGoImport: () => void
  onToast: (kind: 'ok' | 'error' | 'info', text: string) => void
  importing: boolean
}) {
  const hits = result?.hits ?? []
  const filtering = Boolean(query) || activeFilterCount > 0
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerMode, setPickerMode] = useState<'quiz' | 'verify' | 'merge'>('quiz')
  const [quizIds, setQuizIds] = useState<string[]>([])
  const [quizTitle, setQuizTitle] = useState('')
  const [batchNotes, setBatchNotes] = useState<NoteSummary[]>([])
  const [mergeNotes, setMergeNotes] = useState<NoteSummary[]>([])
  const [semanticOpen, setSemanticOpen] = useState(false)

  const openPicker = (mode: 'quiz' | 'verify' | 'merge') => {
    setPickerMode(mode)
    setPickerOpen(true)
  }

  const startQuiz = (ids: string[]) => {
    const chosen = hits.filter(({ note }) => ids.includes(note.id)).map(({ note }) => note)
    setQuizIds(ids)
    setQuizTitle(chosen.length === 1 ? chosen[0].title : `已选 ${chosen.length} 篇笔记`)
    setPickerOpen(false)
  }

  const startVerify = (ids: string[]) => {
    const chosen = hits.filter(({ note }) => ids.includes(note.id)).map(({ note }) => note)
    setBatchNotes(chosen.slice(0, 20))
    setPickerOpen(false)
  }

  const startMerge = (ids: string[]) => {
    const chosen = ids
      .map((id) => hits.find(({ note }) => note.id === id)?.note)
      .filter((note): note is NoteSummary => Boolean(note))
    if (chosen.length < 2) {
      onToast('error', '请选择至少两篇笔记进行合并')
      return
    }
    setMergeNotes(chosen)
    setPickerOpen(false)
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <div className="eyebrow">资料库 / LIBRARY</div>
          <h1>把收集到的资料，整理成你的知识。</h1>
          <p className="lede">每一篇笔记都能回到来源，随时可读、可改、可带走。</p>
        </div>
        <div className="head-actions">
          <button
            className="btn ghost"
            onClick={() => setSemanticOpen(true)}
            title="用 AI 生成同义/相关检索词，再在本地原文中查找（需要可用模型，会产生少量费用）"
          >
            <Icon name="spark" />
            AI 语义检索
          </button>
          <button
            className="btn ghost"
            onClick={() => openPicker('verify')}
            disabled={hits.length === 0}
            title="从当前资料库结果中选择最多 20 篇笔记逐篇核验"
          >
            <Icon name="check" />
            批量核验
          </button>
          <button
            className="btn ghost"
            onClick={() => openPicker('quiz')}
            disabled={hits.length === 0}
            title="从当前资料库结果中选择多篇笔记一起出题"
          >
            <Icon name="check" />
            组合测验
          </button>
          <button
            className="btn ghost"
            onClick={() => openPicker('merge')}
            disabled={hits.length < 2}
            title="把多篇相关笔记按顺序合并成一篇新笔记，原笔记保持不变"
          >
            <Icon name="file" />
            合并笔记
          </button>
          <button className="btn ghost" onClick={onGoImport}>
            <Icon name="link" />
            导入网页
          </button>
          <button className="btn primary" onClick={onImportFiles} disabled={importing}>
            <Icon name="import" />
            {importing ? '正在整理…' : '导入文件'}
          </button>
        </div>
      </header>

      <section className="toolbar">
        <label className="search-box">
          <Icon name="search" />
          <input
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            placeholder="搜索标题、正文、标签或知识点…"
            aria-label="搜索笔记"
            autoFocus
          />
          {query ? (
            <button className="clear-search" onClick={() => onQuery('')} aria-label="清空搜索">×</button>
          ) : null}
        </label>
        <div className="filters" role="group" aria-label="按类型筛选">
          {FILTERS.map((item) => (
            <button
              key={item.value}
              className={`filter ${filter === item.value ? 'active' : ''}`}
              onClick={() => onFilter(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </section>

      <FilterPanel
        value={advancedFilters}
        onChange={onAdvancedFilters}
        sort={sort}
        onSortChange={onSortChange}
        activeCount={activeFilterCount}
        onReset={onResetFilters}
      />

      <div className="list-meta">
        <span>{query ? `“${query}” 的检索结果` : activeFilterCount > 0 ? '筛选结果' : '全部笔记'}</span>
        <span>{result ? `${result.total} 篇` : '—'}</span>
      </div>

      {loading && hits.length === 0 ? (
        <div className="loading-block"><Spinner label="正在读取本地资料库…" /></div>
      ) : hits.length === 0 ? (
        <div className="empty-state">
          <div className="empty-art">
            <span className="empty-sheet" />
            <span className="empty-sheet second" />
          </div>
          <h2>{filtering ? '没有找到相关笔记' : '资料库还是空的'}</h2>
          <p>
            {filtering
              ? '换一个更短的关键词、调整筛选条件，或清除筛选再试一次。'
              : '导入一份 PDF、Word、网页或图片，让知匣先为你保留来源，再慢慢整理成笔记。'}
          </p>
          {!filtering ? (
            <button className="btn primary" onClick={onImportFiles} disabled={importing}>
              <Icon name="import" />
              导入第一份资料
            </button>
          ) : null}
        </div>
      ) : (
        <div className="note-grid">
          {hits.map(({ note, snippet }) => (
            <button key={note.id} className="note-card" onClick={() => onOpen(note.id)}>
              <div className="note-card-top">
                <span className="type-pill">{typeLabel(note.metadata.types[0] ?? 'other')}</span>
                <span className={`status-pill status-${note.metadata.status}`}>
                  {STATUS_LABELS[note.metadata.status] ?? note.metadata.status}
                </span>
              </div>
              <h2 className="note-title">{note.title}</h2>
              <p className="note-summary">
                {snippet || note.summary || '这篇笔记还没有摘要，打开后可以查看来源与正文。'}
              </p>
              <div className="note-tags">
                {[...note.metadata.subjects, ...note.metadata.tags].slice(0, 4).map((tag) => (
                  <span key={tag} className="tag">{tag}</span>
                ))}
                {note.blockCount > 0 ? <span className="tag subtle">{note.blockCount} 个块</span> : null}
              </div>
              <div className="note-card-foot">
                <span>{formatDate(note.updatedAt)}</span>
                <span className="card-open">打开 <Icon name="chevron" size={14} /></span>
              </div>
            </button>
          ))}
        </div>
      )}

      {pickerOpen ? (
        <NotePickerDialog
          notes={hits.map(({ note }) => note)}
          onClose={() => setPickerOpen(false)}
          onConfirm={pickerMode === 'verify' ? startVerify : pickerMode === 'merge' ? startMerge : startQuiz}
          mode={pickerMode}
          maxSelectable={pickerMode === 'verify' ? 20 : pickerMode === 'merge' ? 10 : undefined}
        />
      ) : null}

      {mergeNotes.length > 0 ? (
        <MergeNotesDialog
          notes={mergeNotes}
          onClose={() => setMergeNotes([])}
          onOpen={onOpen}
          onToast={onToast}
        />
      ) : null}

      {quizIds.length > 0 ? (
        <QuizDialog
          noteIds={quizIds}
          noteTitle={quizTitle}
          onClose={() => setQuizIds([])}
          onToast={onToast}
        />
      ) : null}

      {batchNotes.length > 0 ? (
        <BatchVerifyDialog notes={batchNotes} onClose={() => setBatchNotes([])} />
      ) : null}

      {semanticOpen ? (
        <SemanticSearchDialog
          initialQuery={query}
          onClose={() => setSemanticOpen(false)}
          onOpen={onOpen}
          onToast={onToast}
        />
      ) : null}
    </div>
  )
}
