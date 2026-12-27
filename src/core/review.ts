/**
 * P1 spaced-repetition core: deterministic scheduling and review planning.
 *
 * Pure module: it never touches Electron, the filesystem or the network.
 * Due dates for whole-day intervals are computed on the local calendar
 * (same local wall-clock time N days later), while "again" is a 10-minute
 * delay. The plan's upcoming window uses the same local-calendar rule.
 */
import type {
  NoteSummary,
  ReviewGrade,
  ReviewItem,
  ReviewPlan,
  ReviewState
} from './types'

const INITIAL_EASE = 2.5
const MIN_EASE = 1.3
const MAX_EASE = 3.0
const AGAIN_DELAY_MINUTES = 10
const HARD_INTERVAL_FACTOR = 1.2
const EASY_INTERVAL_FACTOR = 1.3
const AGAIN_EASE_DELTA = 0.2
const HARD_EASE_DELTA = 0.15
const EASY_EASE_DELTA = 0.15
const MINUTE_MS = 60_000
const DEFAULT_REVIEW_LIMIT = 20
const DEFAULT_DAILY_GOAL = 20
const DEFAULT_UPCOMING_DAYS = 7
const MAX_UPCOMING_ITEMS = 10
const REVIEW_GRADES: readonly ReviewGrade[] = ['again', 'hard', 'good', 'easy']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Ease is always stored with two decimals and clamped to 1.3–3.0. */
function clampEase(value: number): number {
  const finite = Number.isFinite(value) ? value : INITIAL_EASE
  const bounded = Math.min(MAX_EASE, Math.max(MIN_EASE, finite))
  return Math.round((bounded + Number.EPSILON) * 100) / 100
}

/** Coerce a possibly malformed counter/interval to a non-negative integer. */
function toNonNegativeInt(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(0, Math.trunc(value))
}

/** Add whole days on the local calendar, keeping the same local wall-clock time. */
function addLocalCalendarDays(date: Date, days: number): Date {
  const result = new Date(date.getTime())
  result.setDate(result.getDate() + days)
  return result
}

/**
 * Compute the next review state for one grade without mutating `previous`.
 *
 * - again: due in 10 minutes, interval 0, ease -0.2, lapses +1
 * - hard: new note 1 day, else max(1, round(interval * 1.2)) days, ease -0.15
 * - good: new note 1 day, else max(1, round(interval * ease)) days, ease unchanged
 * - easy: new note 4 days, else max(1, round(interval * ease * 1.3)) days, ease +0.15
 *
 * Every grade increments `reps`; whole-day due dates keep the local clock time.
 */
export function scheduleReview(
  previous: ReviewState | undefined,
  grade: ReviewGrade,
  now: Date = new Date()
): ReviewState {
  const prev = previous ?? undefined
  const nowMs = now.getTime()
  const baseEase = clampEase(prev ? prev.ease : INITIAL_EASE)
  const reps = prev ? toNonNegativeInt(prev.reps) : 0
  let lapses = prev ? toNonNegativeInt(prev.lapses) : 0
  let intervalDays = 0
  let ease = baseEase
  let due: Date

  if (grade === 'again') {
    intervalDays = 0
    ease = clampEase(baseEase - AGAIN_EASE_DELTA)
    lapses += 1
    due = new Date(nowMs + AGAIN_DELAY_MINUTES * MINUTE_MS)
  } else {
    if (prev === undefined) {
      intervalDays = grade === 'easy' ? 4 : 1
    } else {
      const interval = toNonNegativeInt(prev.intervalDays)
      if (grade === 'hard') {
        intervalDays = Math.max(1, Math.round(interval * HARD_INTERVAL_FACTOR))
      } else if (grade === 'good') {
        intervalDays = Math.max(1, Math.round(interval * baseEase))
      } else {
        intervalDays = Math.max(1, Math.round(interval * baseEase * EASY_INTERVAL_FACTOR))
      }
    }

    if (grade === 'hard') {
      ease = clampEase(baseEase - HARD_EASE_DELTA)
    } else if (grade === 'good') {
      ease = clampEase(baseEase)
    } else {
      ease = clampEase(baseEase + EASY_EASE_DELTA)
    }
    due = addLocalCalendarDays(now, intervalDays)
  }

  return {
    dueAt: due.toISOString(),
    intervalDays,
    ease,
    reps: reps + 1,
    lapses,
    lastReviewedAt: now.toISOString(),
    lastGrade: grade
  }
}

/**
 * Validate a stored review state. Returns a fresh state (or undefined when the
 * stored value cannot be understood, in which case the note is treated as new).
 */
function parseReviewState(value: unknown): ReviewState | undefined {
  if (!isRecord(value)) return undefined
  const { dueAt, lastReviewedAt, lastGrade, ease, intervalDays, reps, lapses } = value
  if (typeof dueAt !== 'string' || !Number.isFinite(Date.parse(dueAt))) return undefined
  if (typeof lastReviewedAt !== 'string' || !Number.isFinite(Date.parse(lastReviewedAt))) {
    return undefined
  }
  if (typeof lastGrade !== 'string' || !(REVIEW_GRADES as readonly string[]).includes(lastGrade)) {
    return undefined
  }
  if (
    typeof ease !== 'number' ||
    !Number.isFinite(ease) ||
    typeof intervalDays !== 'number' ||
    !Number.isFinite(intervalDays) ||
    typeof reps !== 'number' ||
    !Number.isFinite(reps) ||
    typeof lapses !== 'number' ||
    !Number.isFinite(lapses)
  ) {
    return undefined
  }
  return {
    dueAt,
    intervalDays: Math.max(0, Math.trunc(intervalDays)),
    ease,
    reps: Math.max(0, Math.trunc(reps)),
    lapses: Math.max(0, Math.trunc(lapses)),
    lastReviewedAt,
    lastGrade: lastGrade as ReviewGrade
  }
}

function normalizeOptionCount(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

function compareTextAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function finiteNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** `updatedAt` descending; unparseable timestamps sort last. */
function compareUpdatedAtDesc(a: string, b: string): number {
  const aMs = Date.parse(a)
  const bMs = Date.parse(b)
  const aValid = Number.isFinite(aMs)
  const bValid = Number.isFinite(bMs)
  if (aValid && bValid && aMs !== bMs) return bMs - aMs
  if (aValid !== bValid) return aValid ? -1 : 1
  return 0
}

/** New-note order: importance desc, updatedAt desc, id asc. */
function compareNewNotes(a: NoteSummary, b: NoteSummary): number {
  const aImportance = finiteNumber(a.metadata?.importance, 0)
  const bImportance = finiteNumber(b.metadata?.importance, 0)
  if (aImportance !== bImportance) return bImportance - aImportance
  const updated = compareUpdatedAtDesc(a.updatedAt, b.updatedAt)
  if (updated !== 0) return updated
  return compareTextAsc(a.id, b.id)
}

interface PlannedReview {
  note: NoteSummary
  state: ReviewState
  dueMs: number
}

function compareReviewedDue(a: PlannedReview, b: PlannedReview): number {
  return a.dueMs - b.dueMs || compareNewNotes(a.note, b.note)
}

function compareUpcoming(a: PlannedReview, b: PlannedReview): number {
  return a.dueMs - b.dueMs || compareTextAsc(a.note.id, b.note.id)
}

function toReviewedItem(entry: PlannedReview): ReviewItem {
  return { note: entry.note, kind: 'due', state: { ...entry.state } }
}

/**
 * Build the review queue for `notes` at `options.now`.
 *
 * - Notes without a usable review state are "new" and due immediately.
 * - Reviewed notes with dueAt <= now are "due"; future ones inside the
 *   local-calendar upcomingDays window are "upcoming".
 * - `due` is ordered reviewed-due (dueAt asc) first, then new notes
 *   (importance desc, updatedAt desc, id asc), and limited by `limit`.
 * - `upcoming` is ordered by dueAt asc and capped at 10 items.
 * - `totalDue` and `newCount` always describe the full input, not the
 *   limited queue. `reviewedToday` counts reviews on the same local day.
 */
export function buildReviewPlan(
  notes: NoteSummary[],
  options: { now?: Date; limit?: number; dailyGoal?: number; upcomingDays?: number } = {}
): ReviewPlan {
  const requestedNow = options.now
  const now =
    requestedNow instanceof Date && Number.isFinite(requestedNow.getTime())
      ? requestedNow
      : new Date()
  const nowMs = now.getTime()
  const limit = normalizeOptionCount(options.limit, DEFAULT_REVIEW_LIMIT)
  const dailyGoal = normalizeOptionCount(options.dailyGoal, DEFAULT_DAILY_GOAL)
  const upcomingDays = normalizeOptionCount(options.upcomingDays, DEFAULT_UPCOMING_DAYS)
  const upcomingEndMs = addLocalCalendarDays(now, upcomingDays).getTime()

  const reviewedDue: PlannedReview[] = []
  const newNotes: NoteSummary[] = []
  const upcoming: PlannedReview[] = []
  let reviewedToday = 0

  const list = Array.isArray(notes) ? notes : []
  for (const note of list) {
    if (!note || typeof note !== 'object') continue
    const state = parseReviewState(note.metadata?.review)
    if (state === undefined) {
      newNotes.push(note)
      continue
    }

    if (sameLocalDay(new Date(Date.parse(state.lastReviewedAt)), now)) {
      reviewedToday += 1
    }

    const dueMs = Date.parse(state.dueAt)
    if (dueMs <= nowMs) {
      reviewedDue.push({ note, state, dueMs })
    } else if (dueMs <= upcomingEndMs) {
      upcoming.push({ note, state, dueMs })
    }
  }

  reviewedDue.sort(compareReviewedDue)
  newNotes.sort(compareNewNotes)
  upcoming.sort(compareUpcoming)

  const due: ReviewItem[] = [
    ...reviewedDue.map(toReviewedItem),
    ...newNotes.map((note): ReviewItem => ({ note, kind: 'new' }))
  ]

  return {
    now: now.toISOString(),
    due: due.slice(0, limit),
    upcoming: upcoming.slice(0, MAX_UPCOMING_ITEMS).map(toReviewedItem),
    totalDue: due.length,
    newCount: newNotes.length,
    reviewedToday,
    dailyGoal
  }
}
