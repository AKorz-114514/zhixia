import { useId, useState } from 'react'
import type { SearchFilters, SearchOptions } from '../../../core/search'
import type { NoteStatus, NoteType } from '../../../core/types'
import { STATUS_LABELS } from '../lib'
import { Icon } from '../ui'

export type SearchSort = NonNullable<SearchOptions['sort']>

/** Raw text values are kept in UI state and parsed only when building the search request. */
export interface AdvancedFilterState {
  statuses: NoteStatus[]
  /** Comma / Chinese-comma separated subject names. Any listed subject matches. */
  subjects: string
  /** Comma separated tag names. Every listed tag must be present. */
  tags: string
  /** Exact knowledge-point name or path. */
  knowledgePoint: string
  /** Inclusive lower bound (1-5), or null when not set. */
  minImportance: number | null
  /** Inclusive upper bound (1-5), or null when not set. */
  maxDifficulty: number | null
}

export const EMPTY_ADVANCED_FILTERS: AdvancedFilterState = {
  statuses: [],
  subjects: '',
  tags: '',
  knowledgePoint: '',
  minImportance: null,
  maxDifficulty: null
}

export const SORT_LABELS: Record<SearchSort, string> = {
  relevance: '相关度',
  updated: '更新时间',
  importance: '重要性',
  difficulty: '难度'
}

const STATUS_ORDER: NoteStatus[] = ['unorganized', 'ai_draft', 'needs_review', 'approved']
const LEVELS = [1, 2, 3, 4, 5]

/** Split on ASCII or Chinese commas, trimming and de-duplicating empty entries. */
export function splitFilterList(value: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of value.split(/[,，]/)) {
    const item = part.trim()
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

/** Merge the type tab with the advanced panel into the SearchFilters payload. */
export function buildSearchFilters(
  typeFilter: NoteType | 'all',
  advanced: AdvancedFilterState
): SearchFilters | undefined {
  const filters: SearchFilters = {}
  if (typeFilter !== 'all') filters.types = [typeFilter]
  if (advanced.statuses.length > 0) filters.statuses = [...advanced.statuses]

  const subjects = splitFilterList(advanced.subjects)
  if (subjects.length > 0) filters.subjects = subjects

  const tags = splitFilterList(advanced.tags)
  if (tags.length > 0) filters.tags = tags

  const knowledgePoint = advanced.knowledgePoint.trim()
  if (knowledgePoint.length > 0) filters.knowledgePoint = knowledgePoint

  if (advanced.minImportance !== null) filters.minImportance = advanced.minImportance
  if (advanced.maxDifficulty !== null) filters.maxDifficulty = advanced.maxDifficulty

  return Object.keys(filters).length > 0 ? filters : undefined
}

/** Number of active filter conditions, counting the selected type tab and each listed value. */
export function countActiveFilters(
  typeFilter: NoteType | 'all',
  advanced: AdvancedFilterState
): number {
  let count = typeFilter === 'all' ? 0 : 1
  count += advanced.statuses.length
  count += splitFilterList(advanced.subjects).length
  count += splitFilterList(advanced.tags).length
  if (advanced.knowledgePoint.trim().length > 0) count += 1
  if (advanced.minImportance !== null) count += 1
  if (advanced.maxDifficulty !== null) count += 1
  return count
}

export function FilterPanel({
  value,
  onChange,
  sort,
  onSortChange,
  activeCount,
  onReset
}: {
  value: AdvancedFilterState
  onChange: (value: AdvancedFilterState) => void
  sort: SearchSort
  onSortChange: (value: SearchSort) => void
  activeCount: number
  onReset: () => void
}) {
  const [open, setOpen] = useState(false)
  const idBase = useId()
  const panelId = `${idBase}-panel`
  const fieldId = (name: string) => `${idBase}-${name}`
  const statusLabelId = `${idBase}-status`

  const toggleStatus = (status: NoteStatus) => {
    const selected = value.statuses.includes(status)
    onChange({
      ...value,
      statuses: selected ? value.statuses.filter((item) => item !== status) : [...value.statuses, status]
    })
  }

  return (
    <div className="filter-shell">
      <div className="filter-toggle-row">
        <button
          type="button"
          className={`btn ghost small filter-toggle ${open ? 'open' : ''}`}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((current) => !current)}
        >
          <Icon name="more" size={16} />
          <span>高级筛选</span>
          {activeCount > 0 ? <span className="filter-count" aria-hidden="true">{activeCount}</span> : null}
          <span className={`filter-caret ${open ? 'open' : ''}`} aria-hidden="true">
            <Icon name="chevron" size={14} />
          </span>
        </button>
        {activeCount > 0 ? (
          <span className="filter-summary" role="status">当前生效 {activeCount} 项筛选</span>
        ) : null}
        {sort !== 'relevance' ? (
          <span className="filter-summary">排序：{SORT_LABELS[sort]}</span>
        ) : null}
      </div>

      <div
        id={panelId}
        className="filter-panel"
        role="region"
        aria-label="高级筛选"
        hidden={!open}
      >
        <div className="filter-grid">
          <div className="filter-field filter-field-full">
            <span id={statusLabelId} className="filter-label">状态 <em>可多选</em></span>
            <div className="filter-status-group" role="group" aria-labelledby={statusLabelId}>
              {STATUS_ORDER.map((status) => {
                const selected = value.statuses.includes(status)
                return (
                  <button
                    key={status}
                    type="button"
                    className={`status-toggle ${selected ? 'active' : ''}`}
                    aria-pressed={selected}
                    onClick={() => toggleStatus(status)}
                  >
                    {selected ? <Icon name="check" size={12} /> : null}
                    <span>{STATUS_LABELS[status] ?? status}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="filter-field">
            <label className="filter-label" htmlFor={fieldId('subjects')}>学科</label>
            <input
              id={fieldId('subjects')}
              type="text"
              className="filter-input"
              value={value.subjects}
              onChange={(event) => onChange({ ...value, subjects: event.target.value })}
              placeholder="多个用逗号分隔，如：数学，物理"
              autoComplete="off"
            />
          </div>

          <div className="filter-field">
            <label className="filter-label" htmlFor={fieldId('tags')}>标签</label>
            <input
              id={fieldId('tags')}
              type="text"
              className="filter-input"
              value={value.tags}
              onChange={(event) => onChange({ ...value, tags: event.target.value })}
              placeholder="多个用逗号分隔，需全部匹配"
              autoComplete="off"
            />
          </div>

          <div className="filter-field">
            <label className="filter-label" htmlFor={fieldId('knowledgePoint')}>知识点</label>
            <input
              id={fieldId('knowledgePoint')}
              type="text"
              className="filter-input"
              value={value.knowledgePoint}
              onChange={(event) => onChange({ ...value, knowledgePoint: event.target.value })}
              placeholder="知识点名称或完整路径"
              autoComplete="off"
            />
          </div>

          <div className="filter-field">
            <label className="filter-label" htmlFor={fieldId('minImportance')}>最低重要性</label>
            <select
              id={fieldId('minImportance')}
              className="filter-select"
              value={value.minImportance === null ? '' : String(value.minImportance)}
              onChange={(event) =>
                onChange({
                  ...value,
                  minImportance: event.target.value === '' ? null : Number(event.target.value)
                })
              }
            >
              <option value="">不限</option>
              {LEVELS.map((level) => (
                <option key={level} value={String(level)}>≥ {level}</option>
              ))}
            </select>
          </div>

          <div className="filter-field">
            <label className="filter-label" htmlFor={fieldId('maxDifficulty')}>最高难度</label>
            <select
              id={fieldId('maxDifficulty')}
              className="filter-select"
              value={value.maxDifficulty === null ? '' : String(value.maxDifficulty)}
              onChange={(event) =>
                onChange({
                  ...value,
                  maxDifficulty: event.target.value === '' ? null : Number(event.target.value)
                })
              }
            >
              <option value="">不限</option>
              {LEVELS.map((level) => (
                <option key={level} value={String(level)}>≤ {level}</option>
              ))}
            </select>
          </div>

          <div className="filter-field">
            <label className="filter-label" htmlFor={fieldId('sort')}>排序</label>
            <select
              id={fieldId('sort')}
              className="filter-select"
              value={sort}
              onChange={(event) => onSortChange(event.target.value as SearchSort)}
            >
              {(Object.keys(SORT_LABELS) as SearchSort[]).map((key) => (
                <option key={key} value={key}>{SORT_LABELS[key]}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="filter-panel-foot">
          <span className="filter-hint">
            学科、状态任一匹配；标签需全部满足；知识点按名称或完整路径精确匹配。
          </span>
          <button
            type="button"
            className="btn ghost small filter-reset"
            onClick={onReset}
            disabled={activeCount === 0 && sort === 'relevance'}
          >
            清除筛选
          </button>
        </div>
      </div>
    </div>
  )
}
