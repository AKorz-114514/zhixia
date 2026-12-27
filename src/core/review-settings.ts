/**
 * P1 review settings and reminder logic.
 *
 * Pure module: it never touches Electron, the filesystem, the network or any
 * other side effect. All calendar checks use the process-local time zone.
 */

export interface ReviewSettings {
  dailyGoal: number
  reminderEnabled: boolean
  reminderTime: string
}

export const REVIEW_DAILY_GOAL_MIN = 1
export const REVIEW_DAILY_GOAL_MAX = 200

export const DEFAULT_REVIEW_SETTINGS: ReviewSettings = {
  dailyGoal: 20,
  reminderEnabled: false,
  reminderTime: '09:00'
}

/**
 * Reminder time rule:
 * - The hour part is 1–2 ASCII digits and the minute part is exactly 2 ASCII
 *   digits, separated by a single ':'. No whitespace, no seconds, no suffix.
 * - After parsing, the hour must be 0–23 and the minute must be 0–59.
 * - Accepted values are normalized to two-digit hour + two-digit minute, so
 *   '9:05' becomes '09:05'. Values such as '09:5', '9:5', ' 9:05', '24:00'
 *   and '09:60' are rejected.
 */
const REMINDER_TIME_PATTERN = /^(\d{1,2}):(\d{2})$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * Parse a local wall-clock HH:mm string. Returns null for anything that does
 * not satisfy the documented rule.
 */
export function parseReminderTime(value: string): { hour: number; minute: number } | null {
  if (typeof value !== 'string') return null
  const match = REMINDER_TIME_PATTERN.exec(value)
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return { hour, minute }
}

/**
 * Normalize unknown settings. Each field is validated independently: a bad
 * field falls back to its default without discarding valid sibling fields.
 */
export function normalizeReviewSettings(input: unknown): ReviewSettings {
  const source = isRecord(input) ? input : {}

  let dailyGoal = DEFAULT_REVIEW_SETTINGS.dailyGoal
  const rawGoal = source.dailyGoal
  if (typeof rawGoal === 'number' && Number.isFinite(rawGoal)) {
    const truncated = Math.trunc(rawGoal)
    if (truncated >= REVIEW_DAILY_GOAL_MIN && truncated <= REVIEW_DAILY_GOAL_MAX) {
      dailyGoal = truncated
    }
  }

  let reminderEnabled = DEFAULT_REVIEW_SETTINGS.reminderEnabled
  const rawEnabled = source.reminderEnabled
  if (typeof rawEnabled === 'boolean') {
    reminderEnabled = rawEnabled
  }

  let reminderTime = DEFAULT_REVIEW_SETTINGS.reminderTime
  const rawTime = source.reminderTime
  if (typeof rawTime === 'string') {
    const parsed = parseReminderTime(rawTime)
    if (parsed) {
      reminderTime = `${pad2(parsed.hour)}:${pad2(parsed.minute)}`
    }
  }

  return { dailyGoal, reminderEnabled, reminderTime }
}

/**
 * Local-timezone date key `YYYY-MM-DD`. Never uses `toISOString` because that
 * would yield the UTC date. Returns '' for an invalid Date.
 */
export function localDateKey(now: Date): string {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return ''
  return `${String(now.getFullYear()).padStart(4, '0')}-${pad2(now.getMonth() + 1)}-${pad2(
    now.getDate()
  )}`
}

/**
 * True only when reminders are enabled and the local wall-clock time has
 * reached today's reminder time (equal counts as due). Seconds are ignored.
 * An invalid `now`, an invalid reminder time or a disabled reminder is false.
 */
export function isReminderDue(now: Date, settings: ReviewSettings): boolean {
  if (!settings || settings.reminderEnabled !== true) return false
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return false
  const target = parseReminderTime(settings.reminderTime)
  if (!target) return false
  const nowMinutes = now.getHours() * 60 + now.getMinutes()
  const targetMinutes = target.hour * 60 + target.minute
  return nowMinutes >= targetMinutes
}

/**
 * Whether a review reminder notification should be shown now:
 * due (see isReminderDue), at least one note is due, and today's local date
 * key differs from lastNotifiedDate. A missing/invalid lastNotifiedDate means
 * "not notified yet".
 */
export function shouldNotifyReview(args: {
  dueCount: number
  settings: ReviewSettings
  now: Date
  lastNotifiedDate?: string | null
}): boolean {
  if (!isReminderDue(args.now, args.settings)) return false
  if (typeof args.dueCount !== 'number' || !Number.isFinite(args.dueCount) || args.dueCount <= 0) {
    return false
  }
  const today = localDateKey(args.now)
  if (today === '') return false
  const last = args.lastNotifiedDate
  if (typeof last !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(last)) return true
  return last !== today
}

/**
 * Notification body in Chinese. Positive counts are rounded up so a fractional
 * positive count never produces "0 篇"; non-positive/non-finite counts yield a
 * safe sentence without any negative number.
 */
export function reviewReminderBody(dueCount: number): string {
  if (typeof dueCount !== 'number' || !Number.isFinite(dueCount) || dueCount <= 0) {
    return '今天没有待复习的笔记。'
  }
  const count = Math.ceil(dueCount)
  return `今天还有 ${count} 篇笔记待复习。`
}
