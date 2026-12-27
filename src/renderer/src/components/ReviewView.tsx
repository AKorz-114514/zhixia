import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Block, ReviewGrade, ReviewItem, ReviewPlan } from '../../../core/types'
import type { NoteDetail, ZhixiaApi } from '../../../shared/api'
import { knowledgePointDisplay } from '../../../core/knowledge'
import { DEFAULT_REVIEW_SETTINGS, type ReviewSettings } from '../../../core/review-settings'
import { Icon, Spinner } from '../ui'
import { formatDate, formatTime, truncate } from '../lib'
import { QuizDialog } from './QuizDialog'
import './review.css'

const PLAN_LIMIT = 20
const MAX_PLAN_LIMIT = 100
const PREVIEW_LIMIT = 500

const GRADE_LABELS: Record<ReviewGrade, string> = {
  again: '重来',
  hard: '困难',
  good: '一般',
  easy: '简单'
}

/** Visible copy mirrors the scheduler: again = 10 minutes, hard = 1 day for a new note. */
const GRADE_CHOICES: Array<{ grade: ReviewGrade; label: string; hint: string }> = [
  { grade: 'again', label: '重来', hint: '10 分钟' },
  { grade: 'hard', label: '困难', hint: '1 天' },
  { grade: 'good', label: '一般', hint: '按间隔' },
  { grade: 'easy', label: '简单', hint: '更久' }
]

interface SessionResult {
  noteId: string
  title: string
  grade: ReviewGrade
  nextDueAt?: string
}

interface ReviewSession {
  /** Snapshot of the due queue when the session started; grading never reshuffles it. */
  queue: ReviewItem[]
  index: number
  results: SessionResult[]
}

/** The bridge is typed as always present, but the renderer can run without it in dev. */
function bridge(): ZhixiaApi | null {
  return (window as { zhixia?: ZhixiaApi }).zhixia ?? null
}

function errorMessage(reason: unknown, fallback: string): string {
  if (reason instanceof Error && reason.message) return reason.message
  if (typeof reason === 'string' && reason.trim()) return reason
  return fallback
}

/** Tidy runs of spaces per line while preserving the block's line structure. */
function tidyLines(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
}

/**
 * Plain-text projection of one block. Rendered as text, never as HTML.
 * `answer` / `analysis` are deliberately left out: the preview is for recall,
 * not for checking the answer before grading.
 */
function blockText(block: Block): string {
  if (block.type === 'divider') return ''
  const data = block.data ?? {}
  const parts: string[] = []
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) parts.push(value)
  }
  push(data.title)
  push(data.text)
  push(data.stem)
  push(data.caption)
  push(data.latex)
  push(data.alt)
  if (Array.isArray(data.options) && data.options.length > 0) {
    parts.push(
      data.options
        .map((option, index) => `${String.fromCharCode(65 + index)}. ${String(option)}`)
        .join('  ')
    )
  }
  if (Array.isArray(data.header) && data.header.length > 0) {
    parts.push(data.header.map((cell) => String(cell)).join(' | '))
  }
  if (Array.isArray(data.items) && data.items.length > 0) {
    parts.push(data.items.map((item) => `· ${String(item)}`).join('\n'))
  }
  if (Array.isArray(data.rows) && data.rows.length > 0) {
    parts.push(
      data.rows
        .map((row) => (Array.isArray(row) ? row.map((cell) => String(cell)).join(' | ') : String(row)))
        .join('\n')
    )
  }
  return tidyLines(parts.join('\n'))
}

/** First blocks of the note, capped at roughly PREVIEW_LIMIT characters. */
function buildPreview(blocks: Block[]): string {
  const chunks: string[] = []
  let used = 0
  for (const block of blocks) {
    const text = blockText(block)
    if (!text) continue
    const remaining = PREVIEW_LIMIT - used
    if (remaining <= 0) break
    if (text.length > remaining) {
      chunks.push(`${text.slice(0, remaining).trimEnd()}…`)
      break
    }
    chunks.push(text)
    used += text.length + 1
  }
  return chunks.join('\n')
}

export function ReviewView({
  onOpen,
  onToast
}: {
  onOpen: (noteId: string) => void
  onToast: (kind: 'ok' | 'error' | 'info', text: string) => void
}) {
  const [plan, setPlan] = useState<ReviewPlan | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [limit, setLimit] = useState(PLAN_LIMIT)

  const [session, setSession] = useState<ReviewSession | null>(null)
  const [note, setNote] = useState<NoteDetail | null>(null)
  const [noteLoading, setNoteLoading] = useState(false)
  const [noteError, setNoteError] = useState<string | null>(null)
  const [noteReloadKey, setNoteReloadKey] = useState(0)
  const [grading, setGrading] = useState(false)
  const [gradeError, setGradeError] = useState<string | null>(null)
  const [prefs, setPrefs] = useState<ReviewSettings>({ ...DEFAULT_REVIEW_SETTINGS })
  const [prefsOpen, setPrefsOpen] = useState(false)
  const [prefsLoading, setPrefsLoading] = useState(false)
  const [prefsSaving, setPrefsSaving] = useState(false)
  const [prefsError, setPrefsError] = useState<string | null>(null)
  const [quizTarget, setQuizTarget] = useState<{ noteId: string; title: string } | null>(null)

  const planRequest = useRef(0)
  const gradingRef = useRef(false)
  const wasCompleted = useRef(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  const loadPlan = useCallback(async (nextLimit: number): Promise<void> => {
    const requestId = ++planRequest.current
    const api = bridge()?.review
    if (!api) {
      setError('未检测到应用桥接，无法读取复习计划。请重新启动知匣后再试。')
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const next = await api.plan(nextLimit)
      if (requestId !== planRequest.current) return
      setPlan(next)
      setError(null)
    } catch (reason) {
      if (requestId !== planRequest.current) return
      setError(errorMessage(reason, '读取复习计划失败'))
    } finally {
      if (requestId === planRequest.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadPlan(PLAN_LIMIT)
  }, [loadPlan])

  useEffect(() => {
    const api = bridge()?.review
    if (!api) return
    let cancelled = false
    setPrefsLoading(true)
    api
      .settings()
      .then((next) => {
        if (!cancelled) setPrefs(next)
      })
      .catch((reason: unknown) => {
        if (!cancelled) setPrefsError(errorMessage(reason, '读取复习设置失败'))
      })
      .finally(() => {
        if (!cancelled) setPrefsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const savePreferences = async () => {
    const api = bridge()?.review
    if (!api) {
      setPrefsError('未检测到应用桥接，设置没有保存。请重新启动知匣后再试。')
      return
    }
    setPrefsSaving(true)
    setPrefsError(null)
    try {
      const saved = await api.saveSettings({
        ...prefs,
        dailyGoal: Math.min(200, Math.max(1, Math.round(Number(prefs.dailyGoal) || 20)))
      })
      setPrefs(saved)
      onToast('ok', '复习设置已保存')
      void loadPlan(limit)
    } catch (reason) {
      const message = errorMessage(reason, '保存复习设置失败')
      setPrefsError(message)
      onToast('error', message)
    } finally {
      setPrefsSaving(false)
    }
  }

  const currentItem =
    session && session.index < session.queue.length ? session.queue[session.index] : null
  const currentNoteId = currentItem?.note.id ?? null
  const completed = session !== null && session.index >= session.queue.length
  // Ignore a note loaded for the previous queue item while the next one is loading.
  const activeNote =
    note && currentNoteId && note.pkg.manifest.noteId === currentNoteId ? note : null
  const preview = useMemo(() => (activeNote ? buildPreview(activeNote.pkg.blocks) : ''), [activeNote])

  // Load the body of the current queue item. A failed load stays on this item.
  useEffect(() => {
    if (!currentNoteId) return
    let cancelled = false
    setNoteLoading(true)
    setNote(null)
    setNoteError(null)
    const notes = bridge()?.notes
    if (!notes) {
      setNoteError('未检测到应用桥接，无法读取笔记正文。')
      setNoteLoading(false)
      return
    }
    notes
      .get(currentNoteId)
      .then((detail) => {
        if (!cancelled) setNote(detail)
      })
      .catch((reason: unknown) => {
        if (!cancelled) setNoteError(errorMessage(reason, '读取笔记失败'))
      })
      .finally(() => {
        if (!cancelled) setNoteLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [currentNoteId, noteReloadKey])

  // Once the queue is exhausted, pull a fresh plan for the completion view.
  useEffect(() => {
    if (completed && !wasCompleted.current) void loadPlan(limit)
    wasCompleted.current = completed
  }, [completed, limit, loadPlan])

  // Move focus into the dialog whenever it opens or the current item changes.
  useEffect(() => {
    if (!session) return
    dialogRef.current?.focus()
  }, [session, completed, currentNoteId])

  const closeSession = useCallback(() => {
    if (gradingRef.current) return
    setSession(null)
    setNote(null)
    setNoteError(null)
    setGradeError(null)
    setNoteLoading(false)
    void loadPlan(limit)
  }, [limit, loadPlan])

  useEffect(() => {
    if (!session) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (gradingRef.current) return
      closeSession()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [session, closeSession])

  const startSession = (startNoteId?: string) => {
    if (!plan) return
    const due = plan.due
    if (due.length === 0) {
      onToast('info', '今天没有到期复习，可以到资料库读点别的。')
      return
    }
    let queue = due
    if (startNoteId) {
      const first = due.find((item) => item.note.id === startNoteId)
      if (first) queue = [first, ...due.filter((item) => item.note.id !== startNoteId)]
    }
    gradingRef.current = false
    setGrading(false)
    setGradeError(null)
    setNoteError(null)
    setNote(null)
    setNoteLoading(true)
    setSession({ queue, index: 0, results: [] })
  }

  const handleGrade = async (grade: ReviewGrade) => {
    if (!session || !currentItem || gradingRef.current) return
    const item = currentItem
    const api = bridge()?.review
    if (!api) {
      const message = '未检测到应用桥接，评分没有记录。请重新启动知匣后再试。'
      setGradeError(message)
      onToast('error', message)
      return
    }
    gradingRef.current = true
    setGrading(true)
    setGradeError(null)
    try {
      const result = await api.grade(item.note.id, grade)
      setSession((previous) => {
        if (!previous || previous.queue[previous.index]?.note.id !== item.note.id) return previous
        const results: SessionResult[] = [
          ...previous.results,
          { noteId: item.note.id, title: item.note.title, grade, nextDueAt: result?.state?.dueAt }
        ]
        return { ...previous, index: previous.index + 1, results }
      })
      setNote(null)
      setNoteLoading(true)
      onToast('ok', `已记下：${GRADE_LABELS[grade]}`)
    } catch (reason) {
      // Keep the current item in place: the queue is only advanced after a successful grade.
      const message = errorMessage(reason, '记录评分失败，这篇笔记仍在队列里，请重试。')
      setGradeError(message)
      onToast('error', message)
    } finally {
      gradingRef.current = false
      setGrading(false)
    }
  }

  const skipCurrent = () => {
    if (!session || !currentItem || gradingRef.current) return
    const item = currentItem
    setGradeError(null)
    setNoteError(null)
    setNote(null)
    setNoteLoading(true)
    setSession((previous) =>
      previous && previous.queue[previous.index]?.note.id === item.note.id
        ? { ...previous, index: previous.index + 1 }
        : previous
    )
    onToast('info', `已跳过《${item.note.title}》，它仍会留在待复习列表里。`)
  }

  const startAnotherRound = () => {
    if (!plan || error || plan.due.length === 0) return
    gradingRef.current = false
    setGrading(false)
    setGradeError(null)
    setNoteError(null)
    setNote(null)
    setNoteLoading(true)
    setSession({ queue: plan.due, index: 0, results: [] })
  }

  const showMore = () => {
    if (!plan) return
    const next = Math.min(Math.max(plan.totalDue, PLAN_LIMIT), MAX_PLAN_LIMIT)
    if (next <= limit) return
    setLimit(next)
    void loadPlan(next)
  }

  const dueCount = plan?.due.length ?? 0
  const hiddenDue = plan ? Math.max(0, plan.totalDue - plan.due.length) : 0
  const goalProgress =
    plan && plan.dailyGoal > 0
      ? Math.min(100, Math.round((plan.reviewedToday / plan.dailyGoal) * 100))
      : 0
  const sessionProgress = session ? Math.round((session.index / session.queue.length) * 100) : 0

  return (
    <div className="page review-page">
      <header className="page-head review-head">
        <div>
          <div className="eyebrow">复习 / REVIEW</div>
          <h1>趁记忆还热，把该记的再过一遍。</h1>
          <p className="lede">按间隔复习到期笔记。每次只需诚实地告诉知匣：这篇对你来说有多难。</p>
        </div>
        <div className="review-head-actions">
          <button
            className="btn"
            type="button"
            aria-expanded={prefsOpen}
            aria-controls="review-preferences"
            onClick={() => setPrefsOpen((open) => !open)}
          >
            <Icon name="settings" size={16} />
            {prefsOpen ? '收起设置' : '复习设置'}
          </button>
          <button className="btn" type="button" onClick={() => void loadPlan(limit)} disabled={loading}>
            <span aria-hidden="true">↻</span>
            {loading ? '刷新中…' : '刷新'}
          </button>
        </div>
      </header>

      {prefsOpen ? (
        <section id="review-preferences" className="review-prefs" aria-label="复习设置">
          <div className="review-prefs-head">
            <div>
              <h2>复习设置</h2>
              <p>每天想复习多少篇，以及要不要在到期时提醒你。</p>
            </div>
            <button
              className="btn small ghost"
              type="button"
              onClick={() => setPrefsOpen(false)}
              disabled={prefsSaving}
            >
              收起
            </button>
          </div>

          <div className="review-prefs-grid">
            <label className="review-pref-field">
              <span>每日目标</span>
              <span className="review-pref-input-row">
                <input
                  type="number"
                  min={1}
                  max={200}
                  step={1}
                  value={prefs.dailyGoal}
                  disabled={prefsLoading || prefsSaving}
                  onChange={(event) =>
                    setPrefs((current) => ({
                      ...current,
                      dailyGoal: Math.min(200, Math.max(1, Number(event.target.value) || 1))
                    }))
                  }
                  aria-label="每日复习目标篇数"
                />
                <em>篇</em>
              </span>
            </label>

            <label className="review-pref-field review-pref-toggle">
              <span>本地到期提醒</span>
              <span className="review-pref-check-row">
                <input
                  type="checkbox"
                  checked={prefs.reminderEnabled}
                  disabled={prefsLoading || prefsSaving}
                  onChange={(event) =>
                    setPrefs((current) => ({ ...current, reminderEnabled: event.target.checked }))
                  }
                />
                <span>{prefs.reminderEnabled ? '已开启' : '未开启'}</span>
              </span>
            </label>

            <label className="review-pref-field">
              <span>提醒时间</span>
              <input
                type="time"
                value={prefs.reminderTime}
                disabled={prefsLoading || prefsSaving || !prefs.reminderEnabled}
                onChange={(event) =>
                  setPrefs((current) => ({ ...current, reminderTime: event.target.value }))
                }
                aria-label="本地到期提醒时间"
              />
            </label>
          </div>

          {prefsError ? (
            <div className="review-prefs-error" role="alert">
              <Icon name="warning" size={15} />
              <span>{prefsError}</span>
            </div>
          ) : null}

          <div className="review-prefs-foot">
            <span>
              提醒仅在知匣运行时生效，不会创建后台服务；每天最多提醒一次，点击通知会回到复习。
            </span>
            <button
              className="btn primary"
              type="button"
              onClick={() => void savePreferences()}
              disabled={prefsLoading || prefsSaving}
            >
              {prefsSaving ? '保存中…' : '保存设置'}
            </button>
          </div>
        </section>
      ) : null}

      {error ? (
        <div className="review-alert" role="alert">
          <Icon name="warning" size={18} />
          <div className="review-alert-body">
            <strong>复习计划加载失败</strong>
            <p>{error}</p>
          </div>
          <div className="review-alert-actions">
            <button className="btn small" type="button" onClick={() => void loadPlan(limit)} disabled={loading}>
              重试
            </button>
          </div>
        </div>
      ) : null}

      {loading && !plan ? (
        <div className="loading-block">
          <Spinner label="正在整理今日复习计划…" />
        </div>
      ) : plan ? (
        <>
          <section className="review-stats" aria-label="学习计划概览">
            <div className="review-stat is-primary">
              <span className="review-stat-label">今日待复习</span>
              <strong className="review-stat-value">
                {plan.totalDue}
                <small> 篇</small>
              </strong>
              <span className="review-stat-note">新笔记与到期笔记合计</span>
            </div>
            <div className="review-stat is-new">
              <span className="review-stat-label">新笔记</span>
              <strong className="review-stat-value">
                {plan.newCount}
                <small> 篇</small>
              </strong>
              <span className="review-stat-note">还没有复习过</span>
            </div>
            <div className="review-stat is-today">
              <span className="review-stat-label">今日已复习</span>
              <strong className="review-stat-value">
                {plan.reviewedToday}
                <small> / {plan.dailyGoal}</small>
              </strong>
              <div className="review-stat-progress" aria-hidden="true">
                <span style={{ width: `${goalProgress}%` }} />
              </div>
              <span className="review-stat-note">
                {plan.dailyGoal > 0
                  ? plan.reviewedToday >= plan.dailyGoal
                    ? '今日目标已完成'
                    : `每日目标 ${plan.dailyGoal} 篇`
                  : '未设置每日目标'}
              </span>
            </div>
            <div className="review-stat">
              <span className="review-stat-label">七天内到期</span>
              <strong className="review-stat-value">
                {plan.upcoming.length}
                <small> 篇</small>
              </strong>
              <span className="review-stat-note">未来 7 天的安排</span>
            </div>
          </section>

          {plan.totalDue === 0 ? (
            <div className="empty-state review-empty">
              <div className="empty-art">
                <span className="empty-sheet" />
                <span className="empty-sheet second" />
              </div>
              <h2>今天没有到期复习</h2>
              <p>
                {plan.upcoming.length > 0
                  ? `接下来七天还有 ${plan.upcoming.length} 篇会到期，可以提前打开看看，或者去资料库读点别的。`
                  : '去资料库随便打开一篇笔记翻翻，让记忆再热一热；已排期的笔记会在到期时出现在这里。'}
              </p>
              <p className="review-empty-hint">
                如果资料库里还没有笔记，先导入一份 PDF、Word、网页或图片，再回来开始复习。
              </p>
            </div>
          ) : (
            <section className="review-section" aria-labelledby="review-due-title">
              <div className="review-section-head">
                <div>
                  <h2 id="review-due-title">待复习</h2>
                  <p>先处理到期笔记，再开始新笔记；一次只专心看一篇。</p>
                </div>
                <button
                  className="btn primary"
                  type="button"
                  onClick={() => startSession()}
                  disabled={plan.due.length === 0}
                >
                  开始今日复习（{plan.due.length} 篇）
                </button>
              </div>

              <div className="review-list">
                {plan.due.map((item) => {
                  const metadata = item.note.metadata
                  const subjects = metadata?.subjects ?? []
                  const knowledge = metadata?.knowledgePoints ?? []
                  const knowledgeText = knowledge.length
                    ? truncate(knowledgePointDisplay(knowledge), 80)
                    : '未设置'
                  const dueText =
                    item.kind === 'new' || !item.state
                      ? '尚未复习'
                      : `到期于 ${formatDate(item.state.dueAt)}`
                  return (
                    <article key={item.note.id} className={`review-item is-${item.kind}`}>
                      <div className="review-item-main">
                        <div className="review-item-top">
                          <span className={`review-badge ${item.kind === 'new' ? 'new' : 'due'}`}>
                            {item.kind === 'new' ? '新笔记' : '到期'}
                          </span>
                          <span className="review-item-date">{dueText}</span>
                        </div>
                        <h3 className="review-item-title">{item.note.title}</h3>
                        <div className="review-item-meta">
                          {subjects.length > 0 ? (
                            subjects.slice(0, 3).map((subject, index) => (
                              <span key={`${subject}-${index}`} className="tag">
                                {subject}
                              </span>
                            ))
                          ) : (
                            <span className="tag subtle">未设置学科</span>
                          )}
                          <span className="review-item-kp">知识点：{knowledgeText}</span>
                        </div>
                        {item.note.summary ? (
                          <p className="review-item-summary">{item.note.summary}</p>
                        ) : null}
                      </div>
                      <div className="review-item-actions">
                        <button className="btn small" type="button" onClick={() => onOpen(item.note.id)}>
                          打开笔记
                        </button>
                        <button
                          className="btn small primary"
                          type="button"
                          onClick={() => startSession(item.note.id)}
                        >
                          开始复习
                        </button>
                      </div>
                    </article>
                  )
                })}
              </div>

              {hiddenDue > 0 ? (
                <div className="review-more">
                  <span>
                    列表只显示了 {dueCount} 篇，还有 {hiddenDue} 篇到期笔记没有列出。
                  </span>
                  {limit < MAX_PLAN_LIMIT ? (
                    <button className="btn small" type="button" onClick={showMore} disabled={loading}>
                      显示更多
                    </button>
                  ) : null}
                </div>
              ) : null}
            </section>
          )}

          <section className="review-section review-upcoming-section" aria-labelledby="review-upcoming-title">
            <div className="review-section-head">
              <div>
                <h2 id="review-upcoming-title">七天内到期</h2>
                <p>接下来一周会回到复习列表的笔记。</p>
              </div>
            </div>
            {plan.upcoming.length === 0 ? (
              <p className="review-upcoming-empty">未来七天暂时没有安排到期的笔记。</p>
            ) : (
              <ul className="review-upcoming-list">
                {plan.upcoming.map((item) => (
                  <li key={item.note.id} className="review-upcoming-item">
                    <div className="review-upcoming-info">
                      <span className="review-upcoming-date">
                        {item.state?.dueAt ? formatTime(item.state.dueAt) : '即将到期'}
                      </span>
                      <span className="review-upcoming-title">{item.note.title}</span>
                    </div>
                    <button
                      className="btn small"
                      type="button"
                      onClick={() => onOpen(item.note.id)}
                      aria-label={`打开笔记：${item.note.title}`}
                    >
                      打开
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : null}

      {session ? (
        <div className="review-overlay" role="dialog" aria-modal="true" aria-label="今日复习会话">
          <div className="review-session" ref={dialogRef} tabIndex={-1}>
            <header className="review-session-head">
              <div>
                <div className="eyebrow">复习 / REVIEW</div>
                <h2>今日复习</h2>
              </div>
              <button
                className="icon-btn"
                type="button"
                onClick={closeSession}
                disabled={grading}
                aria-label="结束本轮复习"
              >
                ×
              </button>
            </header>

            {completed ? (
              <div className="review-complete">
                <div className="review-complete-mark" aria-hidden="true">
                  <Icon name="check" size={26} />
                </div>
                <h3>本轮复习完成</h3>
                <p>
                  {session.results.length > 0
                    ? `本轮共评分 ${session.results.length} 篇，进度已保存到本地。`
                    : '本轮没有评分记录，待复习的笔记仍然保留在计划里。'}
                </p>
                {session.results.length > 0 ? (
                  <ul className="review-complete-list">
                    {session.results.map((result) => (
                      <li key={result.noteId}>
                        <span className="review-complete-title">{result.title}</span>
                        <span className={`review-result-badge ${result.grade}`}>
                          {GRADE_LABELS[result.grade]}
                        </span>
                        {result.nextDueAt ? (
                          <span className="review-complete-next">
                            下次 {formatDate(result.nextDueAt)}
                          </span>
                        ) : null}
                        <button
                          className="btn small review-complete-quiz"
                          type="button"
                          onClick={() => setQuizTarget({ noteId: result.noteId, title: result.title })}
                        >
                          测验
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}

                {error ? (
                  <div className="review-alert review-complete-alert" role="alert">
                    <Icon name="warning" size={18} />
                    <div className="review-alert-body">
                      <strong>计划刷新失败</strong>
                      <p>{error}</p>
                    </div>
                    <div className="review-alert-actions">
                      <button
                        className="btn small"
                        type="button"
                        onClick={() => void loadPlan(limit)}
                        disabled={loading}
                      >
                        重试
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="review-complete-plan" aria-live="polite">
                    {loading
                      ? '正在刷新学习计划…'
                      : plan
                        ? plan.totalDue > 0
                          ? `计划已更新：今天还有 ${plan.totalDue} 篇待复习。`
                          : '计划已更新：今天没有剩余到期复习。'
                        : '计划尚未加载，回到计划后可重试。'}
                  </p>
                )}

                <div className="review-complete-actions">
                  <button className="btn" type="button" onClick={closeSession}>
                    回到计划
                  </button>
                  <button
                    className="btn primary"
                    type="button"
                    onClick={startAnotherRound}
                    disabled={loading || Boolean(error) || !plan || plan.due.length === 0}
                  >
                    {plan && plan.due.length > 0 && !error
                      ? `继续复习（${plan.due.length} 篇）`
                      : '继续复习'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="review-active">
                <div className="review-progress-row">
                  <span>
                    第 {session.index + 1} / {session.queue.length} 篇
                  </span>
                  <span>本轮已评分 {session.results.length} 篇</span>
                </div>
                <div
                  className="review-progress"
                  role="progressbar"
                  aria-label="本轮复习进度"
                  aria-valuemin={0}
                  aria-valuemax={session.queue.length}
                  aria-valuenow={session.index}
                >
                  <span style={{ width: `${sessionProgress}%` }} />
                </div>

                {noteError ? (
                  <div className="review-alert" role="alert">
                    <Icon name="warning" size={18} />
                    <div className="review-alert-body">
                      <strong>这篇笔记暂时打不开</strong>
                      <p>{noteError}</p>
                    </div>
                    <div className="review-alert-actions">
                      <button
                        className="btn small"
                        type="button"
                        onClick={() => setNoteReloadKey((key) => key + 1)}
                        disabled={noteLoading}
                      >
                        重试
                      </button>
                      <button className="btn small ghost" type="button" onClick={skipCurrent}>
                        跳过这篇
                      </button>
                    </div>
                  </div>
                ) : noteLoading || !activeNote ? (
                  <div className="review-session-loading">
                    <Spinner label="正在读取笔记正文…" />
                  </div>
                ) : (
                  <article className="review-note" aria-label={`笔记：${activeNote.pkg.manifest.title}`}>
                    <div className="review-note-meta">
                      {(activeNote.pkg.manifest.metadata.subjects ?? []).slice(0, 4).map((subject, index) => (
                        <span key={`${subject}-${index}`} className="tag">
                          {subject}
                        </span>
                      ))}
                      {(activeNote.pkg.manifest.metadata.knowledgePoints ?? []).length > 0 ? (
                        <span className="review-note-kp">
                          知识点：
                          {truncate(
                            knowledgePointDisplay(
                              activeNote.pkg.manifest.metadata.knowledgePoints ?? []
                            ),
                            90
                          )}
                        </span>
                      ) : null}
                    </div>
                    <h3>{activeNote.pkg.manifest.title}</h3>
                    {activeNote.pkg.manifest.summary ? (
                      <p className="review-note-summary">{activeNote.pkg.manifest.summary}</p>
                    ) : null}
                    {preview ? (
                      <section className="review-preview-wrap" aria-label="正文预览">
                        <div className="review-preview-label">正文预览</div>
                        <div className="review-preview">{preview}</div>
                      </section>
                    ) : (
                      <p className="review-note-empty">
                        这篇笔记还没有可以预览的正文，打开笔记查看完整内容。
                      </p>
                    )}
                  </article>
                )}

                {gradeError ? (
                  <div className="review-grade-error" role="alert">
                    <Icon name="warning" size={15} />
                    <span>{gradeError}</span>
                  </div>
                ) : null}

                <div className="review-session-foot">
                  <div className="review-session-foot-left">
                    <button
                      className="btn"
                      type="button"
                      onClick={() => {
                        if (currentItem) onOpen(currentItem.note.id)
                      }}
                      disabled={grading || !currentItem}
                    >
                      <Icon name="file" size={15} />
                      打开笔记
                    </button>
                  </div>
                  <div className="review-grade-block">
                    <div className="review-grade-hint-line">
                      {grading ? '正在记录评分…' : '这篇笔记记得怎么样？'}
                    </div>
                    <div className="review-grades" role="group" aria-label="选择本次复习的评分">
                      {GRADE_CHOICES.map((choice) => (
                        <button
                          key={choice.grade}
                          type="button"
                          className={`review-grade ${choice.grade}`}
                          onClick={() => void handleGrade(choice.grade)}
                          disabled={grading || !activeNote}
                          aria-label={`${choice.label}（${choice.hint}）`}
                        >
                          <span className="review-grade-label">{choice.label}</span>
                          <span className="review-grade-hint">{choice.hint}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : null}

      {quizTarget ? (
        <QuizDialog
          noteId={quizTarget.noteId}
          noteTitle={quizTarget.title}
          onClose={() => setQuizTarget(null)}
          onToast={onToast}
        />
      ) : null}
    </div>
  )
}
