import { newId, nowIso } from './ids'
import {
  normalizeQuizMode,
  normalizeQuizPreset,
  type QuizGrade,
  type QuizMode,
  type QuizPreset
} from './quiz'
import {
  VERIFY_MAX_CLAIMS,
  summarizeVerification,
  type VerificationEvidence,
  type VerificationResult,
  type VerificationStatus,
  type VerificationSummary
} from './verify'

/**
 * Persisted learning history is deliberately small: IDs, counts, verdicts,
 * timestamps, scores, quiz mode/preset/difficulty/title and (for verification)
 * short claim evidence snippets. Note bodies, provider payloads, cookies and
 * API keys never enter this file.
 */
export const HISTORY_VERSION = 1
export const MAX_QUIZ_ATTEMPTS = 200
export const MAX_VERIFY_REPORTS = 200

export const MAX_HISTORY_TITLE_CHARS = 160
export const MAX_HISTORY_ID_CHARS = 200
export const MAX_SOURCE_NOTE_IDS = 20
export const MAX_VERIFY_STATEMENT_CHARS = 300
export const MAX_VERIFY_RATIONALE_CHARS = 300
export const MAX_VERIFY_FIX_CHARS = 300
export const MAX_VERIFY_QUOTE_CHARS = 200
export const MAX_VERIFY_EVIDENCE_PER_CLAIM = 3
export const MAX_VERIFY_WARNINGS = 12
export const MAX_VERIFY_WARNING_CHARS = 300
export const MAX_VERIFY_ATTEMPTS = 10

export const QUIZ_MODE_LABELS: Record<QuizMode, string> = {
  ai: 'AI 出题',
  extract: '原文摘题',
  web: '联网搜题'
}

export interface QuizAttemptRecord {
  id: string
  recordedAt: string
  quizId: string
  noteId: string
  noteTitle: string
  /** All notes that contributed questions; used to filter a multi-note attempt. */
  sourceNoteIds: string[]
  mode: QuizMode
  preset: QuizPreset
  /** Representative difficulty (1–5, one decimal) when the questions carried a level. */
  difficulty?: number
  total: number
  autoGraded: number
  correct: number
  score: number
  needsManual: number
}

export interface QuizAttemptInput {
  quizId: string
  noteId: string
  noteTitle: string
  sourceNoteIds?: string[]
  mode?: QuizMode
  preset?: QuizPreset
  difficulty?: number
  grade: QuizGrade
}

export interface QuizAttemptQuery {
  noteId?: string
  title?: string
  limit?: number
}

export interface QuizAttemptSummary {
  /** All attempts matching the query. */
  attempts: number
  /** Attempts with at least one auto-graded question (score statistics use these). */
  scoredAttempts: number
  averageScore: number | null
  bestScore: number | null
  lastScore: number | null
  /** Last score minus the previous score; null with fewer than two scored attempts. */
  trend: number | null
  latestAt: string | null
}

export interface QuizAttemptList {
  /** Newest first, limited by query.limit. */
  attempts: QuizAttemptRecord[]
  /** Computed over every attempt matching the query, before the display limit. */
  summary: QuizAttemptSummary
  /** Number of attempts matching the query before the display limit. */
  total: number
}

export interface SavedVerifyClaim {
  id: string
  statement: string
  status: VerificationStatus
  confidence: number
  evidence: VerificationEvidence[]
  rationale?: string
  suggestedFix?: string
}

export interface VerifyReportRecord {
  id: string
  recordedAt: string
  noteId: string
  noteTitle: string
  summary: VerificationSummary
  claims: SavedVerifyClaim[]
  warnings: string[]
  attempts: number
}

export interface VerifyReportInput {
  noteId: string
  noteTitle: string
  result: VerificationResult
}

interface RecordMeta {
  id?: string
  recordedAt?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Collapse whitespace and clip to a hard length, keeping a visible ellipsis. */
export function clipHistoryText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1))}…`
}

function rawId(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, MAX_HISTORY_ID_CHARS) : ''
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.round(clamp(number, min, max))
}

function clampDifficulty(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.round(clamp(value, 1, 5) * 10) / 10
}

function validIso(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
}

function normalizeIdList(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const id = rawId(item)
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
    if (result.length >= maxItems) break
  }
  return result
}

function timestamp(record: { recordedAt: string }): number {
  const parsed = Date.parse(record.recordedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

export function createQuizAttemptRecord(input: QuizAttemptInput, meta: RecordMeta = {}): QuizAttemptRecord {
  const noteId = rawId(input.noteId)
  if (!noteId) throw new Error('测验记录缺少笔记标识')
  const grade = input.grade
  const total = clampInt(grade?.total, 0, 9999, 0)
  const autoGraded = clampInt(grade?.autoGraded, 0, total, 0)
  const correct = clampInt(grade?.correct, 0, autoGraded, 0)
  const rawScore =
    typeof grade?.score === 'number' && Number.isFinite(grade.score)
      ? grade.score
      : autoGraded > 0
        ? (correct / autoGraded) * 100
        : 0
  const score = Math.round(clamp(rawScore, 0, 100))
  const sourceNoteIds = [noteId, ...normalizeIdList(input.sourceNoteIds, MAX_SOURCE_NOTE_IDS - 1)]
  const difficulty = clampDifficulty(input.difficulty)
  const record: QuizAttemptRecord = {
    id: rawId(meta.id) || newId('attempt'),
    recordedAt: validIso(meta.recordedAt) ?? nowIso(),
    quizId: rawId(input.quizId),
    noteId,
    noteTitle: clipHistoryText(input.noteTitle, MAX_HISTORY_TITLE_CHARS) || '未命名笔记',
    sourceNoteIds: [...new Set(sourceNoteIds)],
    mode: normalizeQuizMode(input.mode),
    preset: normalizeQuizPreset(input.preset),
    total,
    autoGraded,
    correct,
    score,
    needsManual: Math.max(0, total - autoGraded)
  }
  if (difficulty !== undefined) record.difficulty = difficulty
  return record
}

/** Salvage one persisted quiz attempt; malformed entries are dropped or clamped. */
export function normalizeQuizAttemptRecord(value: unknown): QuizAttemptRecord | null {
  if (!isRecord(value)) return null
  const noteId = rawId(value.noteId)
  const recordedAt = validIso(value.recordedAt)
  if (!noteId || !recordedAt) return null
  const total = clampInt(value.total, 0, 9999, 0)
  const autoGraded = clampInt(value.autoGraded, 0, total, 0)
  const correct = clampInt(value.correct, 0, autoGraded, 0)
  const fallbackScore = autoGraded > 0 ? (correct / autoGraded) * 100 : 0
  const score = Math.round(
    clamp(typeof value.score === 'number' && Number.isFinite(value.score) ? value.score : fallbackScore, 0, 100)
  )
  const sourceNoteIds = normalizeIdList(value.sourceNoteIds, MAX_SOURCE_NOTE_IDS)
  const record: QuizAttemptRecord = {
    id: rawId(value.id) || newId('attempt'),
    recordedAt,
    quizId: rawId(value.quizId),
    noteId,
    noteTitle: clipHistoryText(value.noteTitle, MAX_HISTORY_TITLE_CHARS) || '未命名笔记',
    sourceNoteIds: sourceNoteIds.length > 0 ? sourceNoteIds : [noteId],
    mode: normalizeQuizMode(value.mode),
    preset: normalizeQuizPreset(value.preset),
    total,
    autoGraded,
    correct,
    score,
    needsManual: Math.max(0, total - autoGraded)
  }
  const difficulty = clampDifficulty(value.difficulty)
  if (difficulty !== undefined) record.difficulty = difficulty
  return record
}

export function normalizeQuizAttemptQuery(value: unknown): QuizAttemptQuery {
  const query: QuizAttemptQuery = {}
  if (!isRecord(value)) return query
  const noteId = rawId(value.noteId)
  if (noteId) query.noteId = noteId
  const title = clipHistoryText(value.title, MAX_HISTORY_TITLE_CHARS)
  if (title) query.title = title
  if (typeof value.limit === 'number' && Number.isFinite(value.limit)) {
    query.limit = Math.round(clamp(value.limit, 1, MAX_QUIZ_ATTEMPTS))
  }
  return query
}

/** Chronological (oldest-first) score summary; all-manual attempts don't count as zero scores. */
export function summarizeQuizAttempts(records: readonly QuizAttemptRecord[]): QuizAttemptSummary {
  const ordered = records
    .map((record, index) => ({ record, index }))
    .sort((left, right) => timestamp(left.record) - timestamp(right.record) || left.index - right.index)
    .map((item) => item.record)
  const scores = ordered.filter((record) => record.autoGraded > 0).map((record) => record.score)
  const last = scores.length > 0 ? scores[scores.length - 1] : null
  const previous = scores.length > 1 ? scores[scores.length - 2] : null
  return {
    attempts: ordered.length,
    scoredAttempts: scores.length,
    averageScore: scores.length > 0 ? Math.round((scores.reduce((sum, score) => sum + score, 0) / scores.length) * 10) / 10 : null,
    bestScore: scores.length > 0 ? Math.max(...scores) : null,
    lastScore: last,
    trend: last !== null && previous !== null ? last - previous : null,
    latestAt: ordered.length > 0 ? ordered[ordered.length - 1].recordedAt : null
  }
}

export function queryQuizAttempts(records: readonly QuizAttemptRecord[], query: QuizAttemptQuery = {}): QuizAttemptList {
  const noteId = typeof query.noteId === 'string' ? query.noteId.trim() : ''
  const title = typeof query.title === 'string' ? query.title.trim().toLowerCase() : ''
  const filtered = records.filter((record) => {
    if (noteId && record.noteId !== noteId && !record.sourceNoteIds.includes(noteId)) return false
    if (title && !record.noteTitle.toLowerCase().includes(title)) return false
    return true
  })
  const newestFirst = filtered
    .map((record, index) => ({ record, index }))
    .sort((left, right) => timestamp(right.record) - timestamp(left.record) || right.index - left.index)
    .map((item) => item.record)
  const limit =
    typeof query.limit === 'number' && Number.isFinite(query.limit)
      ? Math.round(clamp(query.limit, 1, MAX_QUIZ_ATTEMPTS))
      : MAX_QUIZ_ATTEMPTS
  return {
    attempts: newestFirst.slice(0, limit),
    summary: summarizeQuizAttempts(filtered),
    total: filtered.length
  }
}

function sanitizeEvidence(value: unknown): VerificationEvidence[] {
  if (!Array.isArray(value)) return []
  const evidence: VerificationEvidence[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const quote = clipHistoryText(item.quote, MAX_VERIFY_QUOTE_CHARS)
    if (!quote) continue
    evidence.push({ blockId: rawId(item.blockId), quote })
    if (evidence.length >= MAX_VERIFY_EVIDENCE_PER_CLAIM) break
  }
  return evidence
}

function sanitizeClaim(value: unknown): SavedVerifyClaim | null {
  if (!isRecord(value)) return null
  const statement = clipHistoryText(value.statement, MAX_VERIFY_STATEMENT_CHARS)
  const status = value.status
  if (!statement || (status !== 'supported' && status !== 'contradicted' && status !== 'uncertain')) return null
  const confidence =
    typeof value.confidence === 'number' && Number.isFinite(value.confidence)
      ? Math.round(clamp(value.confidence, 0, 1) * 1000) / 1000
      : 0
  const claim: SavedVerifyClaim = {
    id: rawId(value.id) || newId('claim'),
    statement,
    status,
    confidence,
    evidence: sanitizeEvidence(value.evidence)
  }
  const rationale = clipHistoryText(value.rationale, MAX_VERIFY_RATIONALE_CHARS)
  if (rationale) claim.rationale = rationale
  const suggestedFix = clipHistoryText(value.suggestedFix, MAX_VERIFY_FIX_CHARS)
  if (suggestedFix) claim.suggestedFix = suggestedFix
  return claim
}

function sanitizeWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const warnings: string[] = []
  for (const item of value) {
    const text = clipHistoryText(item, MAX_VERIFY_WARNING_CHARS)
    if (!text) continue
    warnings.push(text)
    if (warnings.length >= MAX_VERIFY_WARNINGS) break
  }
  return warnings
}

export function createVerifyReportRecord(input: VerifyReportInput, meta: RecordMeta = {}): VerifyReportRecord {
  const noteId = rawId(input.noteId)
  if (!noteId) throw new Error('核验记录缺少笔记标识')
  const result = input.result
  const claims = (Array.isArray(result?.claims) ? result.claims : [])
    .slice(0, VERIFY_MAX_CLAIMS)
    .map(sanitizeClaim)
    .filter((claim): claim is SavedVerifyClaim => claim !== null)
  return {
    id: rawId(meta.id) || newId('verify'),
    recordedAt: validIso(meta.recordedAt) ?? nowIso(),
    noteId,
    noteTitle: clipHistoryText(input.noteTitle, MAX_HISTORY_TITLE_CHARS) || '未命名笔记',
    summary: summarizeVerification(claims),
    claims,
    warnings: sanitizeWarnings(result?.warnings),
    attempts: clampInt(result?.attempts, 0, MAX_VERIFY_ATTEMPTS, 0)
  }
}

/** Salvage one persisted verification report; counts/snippets are clipped and the summary recomputed. */
export function normalizeVerifyReportRecord(value: unknown): VerifyReportRecord | null {
  if (!isRecord(value)) return null
  const noteId = rawId(value.noteId)
  const recordedAt = validIso(value.recordedAt)
  if (!noteId || !recordedAt) return null
  const claims = (Array.isArray(value.claims) ? value.claims : [])
    .slice(0, VERIFY_MAX_CLAIMS)
    .map(sanitizeClaim)
    .filter((claim): claim is SavedVerifyClaim => claim !== null)
  return {
    id: rawId(value.id) || newId('verify'),
    recordedAt,
    noteId,
    noteTitle: clipHistoryText(value.noteTitle, MAX_HISTORY_TITLE_CHARS) || '未命名笔记',
    summary: summarizeVerification(claims),
    claims,
    warnings: sanitizeWarnings(value.warnings),
    attempts: clampInt(value.attempts, 0, MAX_VERIFY_ATTEMPTS, 0)
  }
}
