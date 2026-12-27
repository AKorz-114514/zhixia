import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import {
  QUIZ_PRESET_COUNTS,
  type Quiz,
  type QuizAnswer,
  type QuizGrade,
  type QuizMode,
  type QuizPreset,
  type QuizQuestion
} from '../../../core/quiz'
import type { SubjectiveGradeResult } from '../../../core/ai/quiz-subjective'
import { QUIZ_MODE_LABELS, type QuizAttemptList } from '../../../core/learning-history'
import { formatTime } from '../lib'
import { Spinner } from '../ui'

type ToastKind = 'ok' | 'error' | 'info'

const TYPE_LABELS: Record<QuizQuestion['type'], string> = {
  single: '单选',
  multiple: '多选',
  judge: '判断',
  fill: '填空',
  short: '简答'
}

const SUBJECTIVE_LABELS: Record<string, string> = {
  correct: '建议：正确',
  partial: '建议：部分正确',
  incorrect: '建议：错误'
}

function sourceHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

export function QuizDialog({
  noteId,
  noteTitle,
  noteIds,
  onClose,
  onToast
}: {
  noteId?: string
  noteTitle: string
  /** When provided with one or more ids, generates a multi-note quiz. */
  noteIds?: string[]
  onClose: () => void
  onToast: (kind: ToastKind, text: string) => void
}) {
  const [quiz, setQuiz] = useState<Quiz | null>(null)
  const [answers, setAnswers] = useState<Record<string, QuizAnswer>>({})
  const [grade, setGrade] = useState<QuizGrade | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [subjective, setSubjective] = useState<SubjectiveGradeResult | null>(null)
  const [subjectiveLoading, setSubjectiveLoading] = useState(false)
  const [subjectiveError, setSubjectiveError] = useState('')
  const [savingMistakes, setSavingMistakes] = useState(false)
  const [savedMistake, setSavedMistake] = useState<string | null>(null)
  const [attemptHistory, setAttemptHistory] = useState<QuizAttemptList | null>(null)
  const [questionCount, setQuestionCount] = useState(5)
  const [difficulty, setDifficulty] = useState<number>(0)
  const [quizMode, setQuizMode] = useState<QuizMode>('ai')
  const [quizPreset, setQuizPreset] = useState<QuizPreset>('quick5')
  const effectiveCount = quizPreset === 'custom' ? questionCount : QUIZ_PRESET_COUNTS[quizPreset]
  const quizOptionsRef = useRef({
    count: 5,
    difficulty: 0,
    mode: 'ai' as QuizMode,
    preset: 'quick5' as QuizPreset
  })
  quizOptionsRef.current = {
    count: effectiveCount,
    difficulty,
    mode: quizMode,
    preset: quizPreset
  }
  const scopeIds = noteIds && noteIds.length > 0 ? noteIds : noteId ? [noteId] : []
  const scopeKey = scopeIds.join('|')
  const multi = scopeIds.length > 1

  const loadHistory = useCallback(async () => {
    try {
      // One note: that note's attempts (including multi-note quizzes it took part in).
      // A combined quiz has no single history key, so show recent attempts globally.
      const query = scopeIds.length === 1 ? { noteId: scopeIds[0], limit: 5 } : { limit: 5 }
      setAttemptHistory(await window.zhixia.learning.listQuizAttempts(query))
    } catch {
      setAttemptHistory(null)
    }
  // scopeKey changes only when the selected notes change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey])

  useEffect(() => {
    void loadHistory()
  }, [loadHistory])

  const generate = useCallback(async () => {
    if (scopeIds.length === 0) return
    setLoading(true)
    setGrade(null)
    setAnswers({})
    setWarnings([])
    setSubjective(null)
    setSubjectiveError('')
    setSavedMistake(null)
    try {
      const { count, difficulty: level, mode, preset } = quizOptionsRef.current
      const response = await window.zhixia.quiz.generate(scopeIds, count, level > 0 ? level : undefined, { mode, preset })
      if (!response.ok || !response.quiz) {
        onToast('error', response.error ?? '生成测验失败')
        setQuiz(null)
        return
      }
      setQuiz(response.quiz)
      setWarnings(response.warnings ?? [])
    } catch (error) {
      onToast('error', (error as Error).message)
      setQuiz(null)
    } finally {
      setLoading(false)
    }
  // scopeKey changes only when the selected notes change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, onToast])

  useEffect(() => {
    void generate()
  }, [generate])

  const setSingle = (questionId: string, value: string) => {
    setAnswers((current) => ({ ...current, [questionId]: value }))
  }

  const toggleMultiple = (questionId: string, value: string) => {
    setAnswers((current) => {
      const existing = Array.isArray(current[questionId]) ? (current[questionId] as string[]) : []
      const next = existing.includes(value) ? existing.filter((item) => item !== value) : [...existing, value]
      return { ...current, [questionId]: next }
    })
  }

  const submit = async () => {
    if (!quiz) return
    const unanswered = quiz.questions.filter((question) => {
      const value = answers[question.id]
      return Array.isArray(value) ? value.length === 0 : !value || !String(value).trim()
    })
    if (unanswered.length === quiz.questions.length) {
      onToast('info', '还没有作答，先选择或填写答案再提交')
      return
    }
    setSubmitting(true)
    setSubjective(null)
    setSubjectiveError('')
    setSavedMistake(null)
    try {
      const result = await window.zhixia.quiz.grade(quiz, answers)
      setGrade(result)
      void loadHistory()
      onToast('ok', `已判分：${result.correct} / ${result.autoGraded} 道自动判分题正确`)

      if (quiz.questions.some((question) => question.type === 'short')) {
        setSubjectiveLoading(true)
        try {
          const response = await window.zhixia.quiz.gradeSubjective(quiz, answers)
          if (response.ok && response.result) {
            setSubjective(response.result)
          } else {
            setSubjectiveError(response.error ?? 'AI 评分建议没有返回结果。')
          }
        } catch (error) {
          setSubjectiveError((error as Error).message)
        } finally {
          setSubjectiveLoading(false)
        }
      }
    } catch (error) {
      onToast('error', (error as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  const saveMistakes = async () => {
    if (!quiz || !grade || savingMistakes) return
    setSavingMistakes(true)
    try {
      const result = await window.zhixia.quiz.saveMistakes(quiz, answers)
      if (!result.ok) {
        onToast('error', result.error ?? '保存错题复盘失败')
        return
      }
      setSavedMistake(result.noteId ?? '')
      onToast('ok', `已保存错题复盘：${result.title ?? '新笔记'}`)
    } catch (error) {
      onToast('error', (error as Error).message)
    } finally {
      setSavingMistakes(false)
    }
  }

  const exportHtml = async () => {
    if (!quiz || exporting) return
    setExporting(true)
    try {
      const result = await window.zhixia.quiz.exportHtml(quiz)
      if (!result.ok) {
        if (result.error === '已取消') return
        onToast('error', result.error ?? '导出自测卷失败')
        return
      }
      onToast('ok', `已导出离线自测卷：${result.path ?? ''}`)
    } catch (error) {
      onToast('error', (error as Error).message)
    } finally {
      setExporting(false)
    }
  }

  const questionAnswer = (question: QuizQuestion): QuizAnswer | undefined => answers[question.id]
  const detailFor = (question: QuizQuestion) => grade?.details.find((detail) => detail.questionId === question.id)
  const mistakeCount = grade
    ? grade.details.filter((detail) => detail.correct === false || detail.needsManual).length
    : 0
  const subjectiveFor = (question: QuizQuestion) =>
    subjective?.items.find((item) => item.questionId === question.id)

  const activeMode: QuizMode = quiz?.mode ?? quizMode
  const modeDescription =
    activeMode === 'extract'
      ? '题目直接摘自已选笔记中的题目块，不调用 AI；缺少题干、选项或答案的题会被跳过并提示。'
      : activeMode === 'web'
        ? '题目来自公开网页搜索摘要与 AI 改写；只发送笔记标题作为检索词，不上传笔记正文，每题标注网页来源。'
        : multi
          ? `题目只依据所选 ${scopeIds.length} 篇笔记的内容生成，每题都标注来源笔记与来源块；内容总量过大时会截断并给出提示。`
          : '题目只依据这篇笔记的内容生成，每题都能回到来源块。演示模式会生成基于原文的判断练习；接入真实模型后可生成多种题型。'

  let lastSection = ''
  const questionItems = (quiz?.questions ?? []).map((question, index) => {
    const section = question.section?.trim() ?? ''
    const showSection = section.length > 0 && section !== lastSection
    if (section) lastSection = section
    return { question, index, showSection }
  })

  return (
    <div className="verify-overlay" role="dialog" aria-modal="true" aria-label="笔记测验">
      <div className="verify-dialog quiz-dialog">
        <header className="verify-head">
          <div>
            <div className="eyebrow">测验 / QUIZ</div>
            <h2>{multi ? `组合测验 · ${noteTitle}` : `基于《${noteTitle}》的测验`}</h2>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="关闭测验">×</button>
        </header>

        {grade ? (
          <div className="quiz-score">
            <div className="quiz-score-main">
              <strong>{grade.score}</strong>
              <span>分 / 100</span>
            </div>
            <div className="quiz-score-meta">
              <span>自动判分 {grade.autoGraded} 题，答对 {grade.correct} 题</span>
              <span>{grade.total - grade.autoGraded} 道主观题需人工核对</span>
            </div>
          </div>
        ) : (
          <p className="verify-note">{modeDescription}</p>
        )}

        {grade && attemptHistory ? (
          <section className="quiz-history" aria-label="历史成绩">
            <div className="quiz-history-head">
              <strong>历史成绩</strong>
              <span>
                {attemptHistory.summary.averageScore !== null ? `平均 ${attemptHistory.summary.averageScore} 分` : ''}
                {attemptHistory.summary.trend !== null
                  ? `${attemptHistory.summary.averageScore !== null ? ' · ' : ''}较上次 ${attemptHistory.summary.trend > 0 ? '+' : ''}${attemptHistory.summary.trend}`
                  : ''}
              </span>
            </div>
            {attemptHistory.attempts.length === 0 ? (
              <p className="quiz-history-empty">暂无历史成绩</p>
            ) : (
              <ul className="quiz-history-list">
                {attemptHistory.attempts.slice(0, 5).map((attempt) => (
                  <li key={attempt.id}>
                    <span className="quiz-history-date">{formatTime(attempt.recordedAt)}</span>
                    <span className="quiz-history-score">{attempt.score} 分 / {attempt.total} 题</span>
                    <span className="quiz-history-mode">{QUIZ_MODE_LABELS[attempt.mode]}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}

        {grade && subjectiveLoading ? (
          <div className="subjective-status" role="status">
            <Spinner />
            <span>正在生成简答题的 AI 评分建议…</span>
          </div>
        ) : null}
        {grade && subjectiveError ? (
          <div className="subjective-error">AI 评分建议未生成：{subjectiveError}</div>
        ) : null}
        {subjective && subjective.warnings.length > 0 ? (
          <ul className="verify-warnings">
            {subjective.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        ) : null}

        <div className="quiz-config" aria-label="出题设置">
          <label>
            <span>出题方式</span>
            <select value={quizMode} onChange={(event) => setQuizMode(event.target.value as QuizMode)} disabled={loading || submitting}>
              <option value="ai">AI 基于笔记出题</option>
              <option value="extract">原文摘题（不调用 AI）</option>
              <option value="web">联网搜题</option>
            </select>
          </label>
          <label>
            <span>试卷类型</span>
            <select value={quizPreset} onChange={(event) => setQuizPreset(event.target.value as QuizPreset)} disabled={loading || submitting}>
              <option value="quick5">5 题小测</option>
              <option value="full">完整试卷（20 题）</option>
              <option value="custom">自定义题量</option>
            </select>
          </label>
          <label>
            <span>题量</span>
            <select
              value={effectiveCount}
              onChange={(event) => setQuestionCount(Number(event.target.value))}
              disabled={loading || submitting || quizPreset !== 'custom'}
            >
              {[3, 5, 8, 10, 15, 20].map((value) => <option key={value} value={value}>{value} 题</option>)}
            </select>
          </label>
          <label>
            <span>整卷难度</span>
            <select value={difficulty} onChange={(event) => setDifficulty(Number(event.target.value))} disabled={loading || submitting}>
              <option value={0}>跟随内容</option>
              <option value={1}>1 · 入门</option>
              <option value={2}>2 · 基础</option>
              <option value={3}>3 · 中等</option>
              <option value={4}>4 · 较难</option>
              <option value={5}>5 · 挑战</option>
            </select>
          </label>
          <span className="quiz-config-hint">改完设置后点下方“重新出题”。</span>
        </div>

        {quiz?.sources && (quiz.sources.length > 1 || quiz.mode === 'web') ? (
          <div className="quiz-scope-list">
            <span>{quiz.mode === 'web' ? '来源网页' : '来源笔记'}</span>
            {quiz.sources.map((source) =>
              source.url ? (
                <a key={`${source.noteId}-${source.url}`} href={source.url} target="_blank" rel="noreferrer" title={source.url}>
                  {source.noteTitle}
                </a>
              ) : (
                <em key={source.noteId}>{source.noteTitle}</em>
              )
            )}
          </div>
        ) : null}

        {warnings.length > 0 ? (
          <ul className="verify-warnings">
            {warnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        ) : null}

        {loading ? (
          <div className="quiz-loading"><Spinner /><span>正在出题…</span></div>
        ) : !quiz ? (
          <div className="empty-state compact">
            <h2>暂时没有生成题目</h2>
            <p>可以检查模型设置，或稍后重试。</p>
            <button className="btn secondary" onClick={() => void generate()}>重试</button>
          </div>
        ) : (
          <div className="quiz-list">
            {questionItems.map(({ question, index, showSection }) => {
              const detail = detailFor(question)
              const value = questionAnswer(question)
              const aiSuggestion = subjectiveFor(question)
              const disabled = grade !== null
              return (
                <Fragment key={question.id}>
                  {showSection ? <h3 className="quiz-section-title">{question.section}</h3> : null}
                  <article className={`quiz-question ${detail ? (detail.needsManual ? 'quiz-manual' : detail.correct ? 'quiz-correct' : 'quiz-wrong') : ''}`}>
                    <div className="quiz-question-head">
                      <div>
                        <span className="quiz-number">第 {index + 1} 题</span>
                        <span className="quiz-type">{TYPE_LABELS[question.type]}</span>
                        {question.difficulty ? <span className="quiz-difficulty">难度 {question.difficulty}/5</span> : null}
                      </div>
                      {detail ? (
                        <span className={`quiz-verdict ${detail.needsManual ? 'manual' : detail.correct ? 'right' : 'wrong'}`}>
                          {detail.needsManual ? '需人工核对' : detail.correct ? '回答正确' : '回答错误'}
                        </span>
                      ) : null}
                    </div>
                    <p className="quiz-stem">{question.stem}</p>

                    {question.type === 'single' || question.type === 'judge' ? (
                      <div className="quiz-options">
                        {(question.options ?? (question.type === 'judge' ? ['正确', '错误'] : [])).map((option, optionIndex) => {
                          const optionValue = question.type === 'judge' ? (optionIndex === 0 ? 'true' : 'false') : option
                          return (
                            <label key={`${optionValue}-${optionIndex}`} className={`quiz-option ${value === optionValue ? 'selected' : ''}`}>
                              <input
                                type="radio"
                                name={question.id}
                                checked={value === optionValue}
                                disabled={disabled}
                                onChange={() => setSingle(question.id, optionValue)}
                              />
                              <span>{option}</span>
                            </label>
                          )
                        })}
                      </div>
                    ) : question.type === 'multiple' ? (
                      <div className="quiz-options">
                        {(question.options ?? []).map((option, optionIndex) => {
                          const selected = Array.isArray(value) && value.includes(option)
                          return (
                            <label key={`${option}-${optionIndex}`} className={`quiz-option ${selected ? 'selected' : ''}`}>
                              <input
                                type="checkbox"
                                checked={selected}
                                disabled={disabled}
                                onChange={() => toggleMultiple(question.id, option)}
                              />
                              <span>{option}</span>
                            </label>
                          )
                        })}
                      </div>
                    ) : (
                      <textarea
                        className="quiz-input"
                        value={typeof value === 'string' ? value : ''}
                        disabled={disabled}
                        onChange={(event) => setSingle(question.id, event.target.value)}
                        placeholder={question.type === 'fill' ? '填写答案' : '写下你的回答'}
                        rows={question.type === 'short' ? 4 : 2}
                      />
                    )}

                    {detail ? (
                      <div className="quiz-answer">
                        <div><strong>参考答案：</strong>{detail.expected || '（无）'}</div>
                        {question.explanation ? <div><strong>解析：</strong>{question.explanation}</div> : null}
                        {detail.needsManual ? <div className="quiz-manual-note">简答题没有自动判分，请对照参考答案自行核对。</div> : null}
                      </div>
                    ) : null}

                    {question.type === 'short' && aiSuggestion ? (
                      <div className={`subjective-card subjective-${aiSuggestion.verdict}`}>
                        <div className="subjective-card-head">
                          <strong>AI 评分建议：{aiSuggestion.score} / 5</strong>
                          <span>{SUBJECTIVE_LABELS[aiSuggestion.verdict] ?? aiSuggestion.verdict}</span>
                          {aiSuggestion.needsManual ? <em>需人工确认</em> : null}
                        </div>
                        <p>{aiSuggestion.feedback}</p>
                        <small>这只是 AI 评分建议，不改变上面的本地判分，也不代表最终成绩。</small>
                      </div>
                    ) : null}

                    {question.sourceNoteIds && question.sourceNoteIds.length > 0 ? (
                      <div className="quiz-sources">
                        来源笔记：
                        {question.sourceNoteIds
                          .map((id) => quiz.sources?.find((source) => source.noteId === id)?.noteTitle ?? id)
                          .join('、')}
                      </div>
                    ) : null}
                    {question.sourceUrls && question.sourceUrls.length > 0 ? (
                      <div className="quiz-sources quiz-sources-web">
                        来源网页：
                        {question.sourceUrls.map((url) => (
                          <a key={url} href={url} target="_blank" rel="noreferrer">{sourceHost(url)}</a>
                        ))}
                      </div>
                    ) : null}
                    {question.sourceBlockIds.length > 0 ? (
                      <div className="quiz-sources">来源块：{question.sourceBlockIds.join('、')}</div>
                    ) : null}
                  </article>
                </Fragment>
              )
            })}
          </div>
        )}

        <footer className="verify-foot quiz-foot">
          <button className="btn small" onClick={() => void generate()} disabled={loading || submitting}>
            重新出题
          </button>
          {quiz && !grade ? (
            <button className="btn primary" onClick={() => void submit()} disabled={loading || submitting}>
              {submitting ? '判分中…' : '提交答案'}
            </button>
          ) : null}
          {quiz && grade && mistakeCount > 0 ? (
            <button
              className="btn primary"
              onClick={() => void saveMistakes()}
              disabled={savingMistakes || Boolean(savedMistake)}
              title="把答错和需要人工核对的题目保存成一篇错题复盘笔记"
            >
              {savedMistake ? '已保存错题复盘' : savingMistakes ? '保存中…' : `保存错题复盘（${mistakeCount}）`}
            </button>
          ) : null}
          {quiz ? (
            <button
              className="btn secondary"
              onClick={() => void exportHtml()}
              disabled={loading || exporting}
              title="导出为可离线打开的单文件 HTML 自测卷"
            >
              {exporting ? '导出中…' : '导出 HTML 自测卷'}
            </button>
          ) : null}
          <button className="btn secondary" onClick={onClose}>关闭</button>
        </footer>
      </div>
    </div>
  )
}
