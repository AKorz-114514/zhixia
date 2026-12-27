import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REVIEW_SETTINGS,
  REVIEW_DAILY_GOAL_MAX,
  REVIEW_DAILY_GOAL_MIN,
  isReminderDue,
  localDateKey,
  normalizeReviewSettings,
  parseReminderTime,
  reviewReminderBody,
  shouldNotifyReview,
  type ReviewSettings
} from '../src/core/review-settings'

/** Local wall-clock date; `month` is 1-based. */
function localDate(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  ms = 0
): Date {
  return new Date(year, month - 1, day, hour, minute, second, ms)
}

const enabledAt0900: ReviewSettings = {
  dailyGoal: 20,
  reminderEnabled: true,
  reminderTime: '09:00'
}

describe('constants and defaults', () => {
  it('exports the expected bounds and defaults', () => {
    expect(REVIEW_DAILY_GOAL_MIN).toBe(1)
    expect(REVIEW_DAILY_GOAL_MAX).toBe(200)
    expect(DEFAULT_REVIEW_SETTINGS).toEqual({
      dailyGoal: 20,
      reminderEnabled: false,
      reminderTime: '09:00'
    })
  })
})

describe('parseReminderTime', () => {
  it('parses two-digit hours and minutes', () => {
    expect(parseReminderTime('00:00')).toEqual({ hour: 0, minute: 0 })
    expect(parseReminderTime('09:05')).toEqual({ hour: 9, minute: 5 })
    expect(parseReminderTime('23:59')).toEqual({ hour: 23, minute: 59 })
  })

  it('accepts a single-digit hour that normalizes to two digits', () => {
    expect(parseReminderTime('9:05')).toEqual({ hour: 9, minute: 5 })
    expect(parseReminderTime('0:00')).toEqual({ hour: 0, minute: 0 })
  })

  it('rejects invalid hours, minutes and formats', () => {
    expect(parseReminderTime('24:00')).toBeNull()
    expect(parseReminderTime('23:60')).toBeNull()
    expect(parseReminderTime('09:5')).toBeNull()
    expect(parseReminderTime('9:5')).toBeNull()
    expect(parseReminderTime(' 9:05')).toBeNull()
    expect(parseReminderTime('9:05 ')).toBeNull()
    expect(parseReminderTime('09:05:00')).toBeNull()
    expect(parseReminderTime('9')).toBeNull()
    expect(parseReminderTime('')).toBeNull()
    expect(parseReminderTime('ab:cd')).toBeNull()
    expect(parseReminderTime('-1:00')).toBeNull()
    expect(parseReminderTime('09:05pm')).toBeNull()
  })
})

describe('normalizeReviewSettings', () => {
  it('returns defaults for unknown/non-object input', () => {
    for (const input of [undefined, null, 42, 'x', true, [], () => {}]) {
      expect(normalizeReviewSettings(input)).toEqual(DEFAULT_REVIEW_SETTINGS)
    }
    expect(normalizeReviewSettings({})).toEqual(DEFAULT_REVIEW_SETTINGS)
  })

  it('accepts valid fields and normalizes 9:05 to 09:05', () => {
    expect(
      normalizeReviewSettings({ dailyGoal: 35, reminderEnabled: true, reminderTime: '9:05' })
    ).toEqual({ dailyGoal: 35, reminderEnabled: true, reminderTime: '09:05' })
    expect(
      normalizeReviewSettings({ dailyGoal: 1, reminderEnabled: false, reminderTime: '23:59' })
    ).toEqual({ dailyGoal: 1, reminderEnabled: false, reminderTime: '23:59' })
    expect(
      normalizeReviewSettings({ dailyGoal: 200, reminderEnabled: true, reminderTime: '00:00' })
    ).toEqual({ dailyGoal: 200, reminderEnabled: true, reminderTime: '00:00' })
  })

  it('truncates a finite numeric dailyGoal before range checking', () => {
    expect(normalizeReviewSettings({ dailyGoal: 20.9 }).dailyGoal).toBe(20)
    expect(normalizeReviewSettings({ dailyGoal: 1.99 }).dailyGoal).toBe(1)
    expect(normalizeReviewSettings({ dailyGoal: 200.99 }).dailyGoal).toBe(200)
    // Truncates to 0, which is below the minimum.
    expect(normalizeReviewSettings({ dailyGoal: 0.5 }).dailyGoal).toBe(20)
  })

  it('rejects out-of-range, NaN, Infinity and non-number dailyGoal', () => {
    for (const dailyGoal of [0, -1, 201, 1000, NaN, Infinity, -Infinity, '30', null, true, {}, []]) {
      expect(normalizeReviewSettings({ dailyGoal }).dailyGoal).toBe(20)
    }
  })

  it('rejects non-boolean reminderEnabled', () => {
    for (const reminderEnabled of ['true', 1, 0, null, undefined, {}, []]) {
      expect(normalizeReviewSettings({ reminderEnabled }).reminderEnabled).toBe(false)
    }
    expect(normalizeReviewSettings({ reminderEnabled: true }).reminderEnabled).toBe(true)
  })

  it('rejects hour 24, minute 60 and malformed reminderTime', () => {
    for (const reminderTime of ['24:00', '23:60', '09:60', '9:5', '09:5', ' 9:05', '09:05:00', '0905', '', 'abc', 900]) {
      expect(normalizeReviewSettings({ reminderTime }).reminderTime).toBe('09:00')
    }
  })

  it('keeps valid fields when a sibling field is invalid', () => {
    expect(
      normalizeReviewSettings({ dailyGoal: 50, reminderEnabled: 'yes', reminderTime: '8:30' })
    ).toEqual({ dailyGoal: 50, reminderEnabled: false, reminderTime: '08:30' })

    expect(
      normalizeReviewSettings({ dailyGoal: 'many', reminderEnabled: true, reminderTime: '21:15' })
    ).toEqual({ dailyGoal: 20, reminderEnabled: true, reminderTime: '21:15' })

    expect(
      normalizeReviewSettings({ dailyGoal: 77, reminderEnabled: true, reminderTime: '24:00' })
    ).toEqual({ dailyGoal: 77, reminderEnabled: true, reminderTime: '09:00' })
  })

  it('does not mutate the input', () => {
    const input = { dailyGoal: 12, reminderEnabled: true, reminderTime: '7:45' }
    const snapshot = { ...input }
    const result = normalizeReviewSettings(input)
    expect(input).toEqual(snapshot)
    expect(result).not.toBe(input)
  })
})

describe('localDateKey', () => {
  it('uses the local calendar date, including month ends', () => {
    expect(localDateKey(localDate(2025, 1, 31, 23, 59, 59, 999))).toBe('2025-01-31')
    expect(localDateKey(localDate(2025, 2, 1, 0, 0, 0, 0))).toBe('2025-02-01')
    expect(localDateKey(localDate(2025, 2, 28, 12, 0))).toBe('2025-02-28')
    expect(localDateKey(localDate(2025, 12, 31, 23, 59))).toBe('2025-12-31')
    expect(localDateKey(localDate(2026, 1, 1, 0, 0))).toBe('2026-01-01')
  })

  it('matches local wall-clock fields at the day boundary, not the UTC date', () => {
    // Built from local components: the key must always round-trip to the same
    // local day regardless of the machine's UTC offset.
    const early = localDate(2025, 3, 1, 0, 5, 0, 0)
    const late = localDate(2025, 3, 1, 23, 30, 0, 0)
    expect(localDateKey(early)).toBe('2025-03-01')
    expect(localDateKey(late)).toBe('2025-03-01')
    expect(early.getDate()).toBe(1)
    expect(late.getDate()).toBe(1)
  })

  it('zero-pads month and day', () => {
    expect(localDateKey(localDate(2025, 4, 5, 8, 30))).toBe('2025-04-05')
    expect(localDateKey(localDate(2025, 10, 9, 8, 30))).toBe('2025-10-09')
  })

  it('returns an empty string for an invalid Date', () => {
    expect(localDateKey(new Date('not a date'))).toBe('')
  })
})

describe('isReminderDue', () => {
  it('is false when reminders are disabled, even at or after the time', () => {
    const settings: ReviewSettings = { ...enabledAt0900, reminderEnabled: false }
    expect(isReminderDue(localDate(2025, 5, 10, 12, 0), settings)).toBe(false)
    expect(isReminderDue(localDate(2025, 5, 10, 9, 0), settings)).toBe(false)
  })

  it('is false before the reminder time', () => {
    expect(isReminderDue(localDate(2025, 5, 10, 8, 59, 59), enabledAt0900)).toBe(false)
    expect(isReminderDue(localDate(2025, 5, 10, 0, 0), enabledAt0900)).toBe(false)
  })

  it('is true at the exact minute and after it', () => {
    expect(isReminderDue(localDate(2025, 5, 10, 9, 0, 0), enabledAt0900)).toBe(true)
    expect(isReminderDue(localDate(2025, 5, 10, 9, 0, 59), enabledAt0900)).toBe(true)
    expect(isReminderDue(localDate(2025, 5, 10, 9, 1), enabledAt0900)).toBe(true)
    expect(isReminderDue(localDate(2025, 5, 10, 23, 59), enabledAt0900)).toBe(true)
  })

  it('handles a single-digit stored hour defensively', () => {
    const settings: ReviewSettings = { ...enabledAt0900, reminderTime: '9:05' }
    expect(isReminderDue(localDate(2025, 5, 10, 9, 4), settings)).toBe(false)
    expect(isReminderDue(localDate(2025, 5, 10, 9, 5), settings)).toBe(true)
  })

  it('is false for an invalid time, disabled settings or invalid Date', () => {
    const badTime: ReviewSettings = { ...enabledAt0900, reminderTime: '24:00' }
    expect(isReminderDue(localDate(2025, 5, 10, 12, 0), badTime)).toBe(false)
    expect(isReminderDue(new Date('not a date'), enabledAt0900)).toBe(false)
  })
})

describe('shouldNotifyReview', () => {
  const now = localDate(2025, 6, 15, 9, 0)

  it('notifies when enabled, due at time, dueCount > 0 and not yet notified', () => {
    expect(
      shouldNotifyReview({ dueCount: 3, settings: enabledAt0900, now })
    ).toBe(true)
    expect(
      shouldNotifyReview({ dueCount: 3, settings: enabledAt0900, now, lastNotifiedDate: null })
    ).toBe(true)
    expect(
      shouldNotifyReview({ dueCount: 3, settings: enabledAt0900, now, lastNotifiedDate: '' })
    ).toBe(true)
    expect(
      shouldNotifyReview({
        dueCount: 3,
        settings: enabledAt0900,
        now,
        lastNotifiedDate: 'not-a-date'
      })
    ).toBe(true)
  })

  it('does not notify when dueCount is zero or non-positive', () => {
    expect(shouldNotifyReview({ dueCount: 0, settings: enabledAt0900, now })).toBe(false)
    expect(shouldNotifyReview({ dueCount: -2, settings: enabledAt0900, now })).toBe(false)
    expect(shouldNotifyReview({ dueCount: NaN, settings: enabledAt0900, now })).toBe(false)
  })

  it('does not notify when the reminder is disabled or not yet due', () => {
    const disabled: ReviewSettings = { ...enabledAt0900, reminderEnabled: false }
    expect(shouldNotifyReview({ dueCount: 3, settings: disabled, now })).toBe(false)
    expect(
      shouldNotifyReview({
        dueCount: 3,
        settings: enabledAt0900,
        now: localDate(2025, 6, 15, 8, 59)
      })
    ).toBe(false)
  })

  it('does not notify twice on the same local day but does the next day', () => {
    expect(
      shouldNotifyReview({
        dueCount: 3,
        settings: enabledAt0900,
        now,
        lastNotifiedDate: '2025-06-15'
      })
    ).toBe(false)
    expect(
      shouldNotifyReview({
        dueCount: 3,
        settings: enabledAt0900,
        now: localDate(2025, 6, 16, 9, 0),
        lastNotifiedDate: '2025-06-15'
      })
    ).toBe(true)
  })
})

describe('reviewReminderBody', () => {
  it('formats positive counts in Chinese', () => {
    expect(reviewReminderBody(3)).toBe('今天还有 3 篇笔记待复习。')
    expect(reviewReminderBody(1)).toBe('今天还有 1 篇笔记待复习。')
    expect(reviewReminderBody(200)).toBe('今天还有 200 篇笔记待复习。')
  })

  it('rounds a positive fractional count up', () => {
    expect(reviewReminderBody(0.5)).toBe('今天还有 1 篇笔记待复习。')
    expect(reviewReminderBody(2.1)).toBe('今天还有 3 篇笔记待复习。')
  })

  it('returns a safe sentence without negative numbers for non-positive counts', () => {
    for (const dueCount of [0, -1, -50, NaN, Infinity, -Infinity]) {
      const body = reviewReminderBody(dueCount)
      expect(body.length).toBeGreaterThan(0)
      expect(body).not.toMatch(/-\d/)
      expect(body).not.toContain('-')
    }
  })
})
