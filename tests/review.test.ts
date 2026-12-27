import { describe, expect, it } from 'vitest'
import { buildReviewPlan, scheduleReview } from '../src/core/review'
import {
  emptyMetadata,
  type NoteSummary,
  type ReviewGrade,
  type ReviewState
} from '../src/core/types'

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

function localIso(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  ms = 0
): string {
  return localDate(year, month, day, hour, minute, second, ms).toISOString()
}

/** Assert a timestamp lands on the given local wall-clock fields (timezone independent). */
function expectLocalWallClock(
  iso: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  ms = 0
): void {
  const date = new Date(iso)
  expect({
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
    ms: date.getMilliseconds()
  }).toEqual({ year, month, day, hour, minute, second, ms })
}

function makeReview(overrides: Partial<ReviewState> = {}): ReviewState {
  return {
    dueAt: localIso(2026, 5, 9, 9, 0),
    intervalDays: 10,
    ease: 2.5,
    reps: 3,
    lapses: 0,
    lastReviewedAt: localIso(2026, 5, 1, 9, 0),
    lastGrade: 'good',
    ...overrides
  }
}

interface MakeNoteOptions {
  id?: string
  importance?: number
  updatedAt?: string
  /** Passed through as-is so tests can build malformed review states. */
  review?: unknown
}

function makeNote(options: MakeNoteOptions = {}): NoteSummary {
  const id = options.id ?? 'note'
  const hasReview = Object.prototype.hasOwnProperty.call(options, 'review')
  return {
    id,
    title: id,
    path: `notes/${id}.not`,
    summary: '',
    metadata: {
      ...emptyMetadata(),
      importance: options.importance ?? 3,
      ...(hasReview ? { review: options.review as ReviewState | undefined } : {})
    },
    createdAt: localIso(2026, 1, 1, 9, 0),
    updatedAt: options.updatedAt ?? localIso(2026, 5, 1, 9, 0),
    revision: 1,
    blockCount: 1,
    sourceCount: 0
  }
}

const GRADES: readonly ReviewGrade[] = ['again', 'hard', 'good', 'easy']

describe('scheduleReview', () => {
  const now = localDate(2026, 1, 15, 9, 30, 15, 250)
  const nowIso = now.toISOString()

  it('again on a new note schedules 10 minutes later, interval 0, ease 2.3, one lapse', () => {
    const state = scheduleReview(undefined, 'again', now)
    expect(state).toEqual({
      dueAt: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
      intervalDays: 0,
      ease: 2.3,
      reps: 1,
      lapses: 1,
      lastReviewedAt: nowIso,
      lastGrade: 'again'
    })
  })

  it('hard on a new note schedules 1 local day later with ease 2.35', () => {
    const state = scheduleReview(undefined, 'hard', now)
    expect(state.intervalDays).toBe(1)
    expect(state.ease).toBe(2.35)
    expect(state.reps).toBe(1)
    expect(state.lapses).toBe(0)
    expect(state.lastGrade).toBe('hard')
    expect(state.lastReviewedAt).toBe(nowIso)
    expectLocalWallClock(state.dueAt, 2026, 1, 16, 9, 30, 15, 250)
  })

  it('good on a new note schedules 1 local day later with ease unchanged at 2.5', () => {
    const state = scheduleReview(undefined, 'good', now)
    expect(state.intervalDays).toBe(1)
    expect(state.ease).toBe(2.5)
    expect(state.reps).toBe(1)
    expect(state.lapses).toBe(0)
    expect(state.lastGrade).toBe('good')
    expect(state.lastReviewedAt).toBe(nowIso)
    expectLocalWallClock(state.dueAt, 2026, 1, 16, 9, 30, 15, 250)
  })

  it('easy on a new note schedules 4 local days later with ease 2.65', () => {
    const state = scheduleReview(undefined, 'easy', now)
    expect(state.intervalDays).toBe(4)
    expect(state.ease).toBe(2.65)
    expect(state.reps).toBe(1)
    expect(state.lapses).toBe(0)
    expect(state.lastGrade).toBe('easy')
    expect(state.lastReviewedAt).toBe(nowIso)
    expectLocalWallClock(state.dueAt, 2026, 1, 19, 9, 30, 15, 250)
  })

  it('applies the existing-review formulas for hard, good and easy', () => {
    const reviewNow = localDate(2026, 5, 10, 9, 0)
    const previous = makeReview({
      intervalDays: 10,
      ease: 2.5,
      reps: 2,
      lapses: 1,
      dueAt: localIso(2026, 5, 10, 9, 0)
    })

    const hard = scheduleReview(previous, 'hard', reviewNow)
    expect(hard).toMatchObject({
      intervalDays: 12,
      ease: 2.35,
      reps: 3,
      lapses: 1,
      lastGrade: 'hard',
      lastReviewedAt: reviewNow.toISOString()
    })
    expectLocalWallClock(hard.dueAt, 2026, 5, 22, 9, 0)

    const good = scheduleReview(previous, 'good', reviewNow)
    expect(good).toMatchObject({
      intervalDays: 25,
      ease: 2.5,
      reps: 3,
      lapses: 1,
      lastGrade: 'good',
      lastReviewedAt: reviewNow.toISOString()
    })
    expectLocalWallClock(good.dueAt, 2026, 6, 4, 9, 0)

    const easy = scheduleReview(previous, 'easy', reviewNow)
    expect(easy).toMatchObject({
      intervalDays: 33,
      ease: 2.65,
      reps: 3,
      lapses: 1,
      lastGrade: 'easy',
      lastReviewedAt: reviewNow.toISOString()
    })
    expectLocalWallClock(easy.dueAt, 2026, 6, 12, 9, 0)
  })

  it('again on an existing review resets the interval and adds a lapse', () => {
    const reviewNow = localDate(2026, 5, 10, 9, 0)
    const previous = makeReview({
      intervalDays: 25,
      ease: 2.35,
      reps: 4,
      lapses: 1,
      lastGrade: 'good',
      dueAt: localIso(2026, 5, 10, 9, 0)
    })
    const state = scheduleReview(previous, 'again', reviewNow)
    expect(state).toEqual({
      dueAt: new Date(reviewNow.getTime() + 10 * 60 * 1000).toISOString(),
      intervalDays: 0,
      ease: 2.15,
      reps: 5,
      lapses: 2,
      lastReviewedAt: reviewNow.toISOString(),
      lastGrade: 'again'
    })
  })

  it('keeps ease within 1.3–3.0 and rounds it to two decimals', () => {
    const reviewNow = localDate(2026, 5, 10, 9, 0)
    const base = makeReview({ intervalDays: 4, ease: 2.33, dueAt: localIso(2026, 5, 10, 9, 0) })

    expect(scheduleReview(base, 'again', reviewNow).ease).toBe(2.13)
    expect(scheduleReview(base, 'hard', reviewNow).ease).toBe(2.18)
    expect(scheduleReview(base, 'good', reviewNow).ease).toBe(2.33)
    expect(scheduleReview(base, 'easy', reviewNow).ease).toBe(2.48)

    // Repeated "again" stops at the 1.3 lower bound.
    let state: ReviewState | undefined
    for (let i = 0; i < 8; i++) state = scheduleReview(state, 'again', reviewNow)
    expect(state?.ease).toBe(1.3)
    expect(state?.reps).toBe(8)
    expect(state?.lapses).toBe(8)

    // Repeated "easy" stops at the 3.0 upper bound.
    let raised: ReviewState | undefined
    for (let i = 0; i < 6; i++) raised = scheduleReview(raised, 'easy', reviewNow)
    expect(raised?.ease).toBe(3)

    // Out-of-range ease from imported data is clamped before applying the grade.
    expect(scheduleReview(makeReview({ ease: 9 }), 'good', reviewNow).ease).toBe(3)
    expect(scheduleReview(makeReview({ ease: 0.2 }), 'good', reviewNow).ease).toBe(1.3)
  })

  it('floors existing-review intervals at one day with low ease', () => {
    const reviewNow = localDate(2026, 5, 10, 9, 0)
    const low = makeReview({
      intervalDays: 1,
      ease: 1.3,
      reps: 2,
      dueAt: localIso(2026, 5, 10, 9, 0)
    })

    const hard = scheduleReview(low, 'hard', reviewNow)
    const good = scheduleReview(low, 'good', reviewNow)
    const easy = scheduleReview(low, 'easy', reviewNow)

    expect(hard).toMatchObject({ intervalDays: 1, ease: 1.3 })
    expect(good).toMatchObject({ intervalDays: 1, ease: 1.3 })
    expect(easy).toMatchObject({ intervalDays: 2, ease: 1.45 })
    expectLocalWallClock(hard.dueAt, 2026, 5, 11, 9, 0)
    expectLocalWallClock(good.dueAt, 2026, 5, 11, 9, 0)
    expectLocalWallClock(easy.dueAt, 2026, 5, 12, 9, 0)
  })

  it('treats a reviewed note with interval 0 as existing and still schedules at least one day', () => {
    const reviewNow = localDate(2026, 5, 10, 9, 0)
    const afterAgain = makeReview({
      intervalDays: 0,
      ease: 2.3,
      reps: 1,
      lapses: 1,
      lastGrade: 'again',
      dueAt: reviewNow.toISOString(),
      lastReviewedAt: reviewNow.toISOString()
    })

    const hard = scheduleReview(afterAgain, 'hard', reviewNow)
    expect(hard).toMatchObject({ intervalDays: 1, ease: 2.15, reps: 2, lapses: 1 })
    const good = scheduleReview(afterAgain, 'good', reviewNow)
    expect(good).toMatchObject({ intervalDays: 1, ease: 2.3, reps: 2, lapses: 1 })
    const easy = scheduleReview(afterAgain, 'easy', reviewNow)
    expect(easy).toMatchObject({ intervalDays: 1, ease: 2.45, reps: 2, lapses: 1 })

    for (const result of [hard, good, easy]) {
      expect(result.lastReviewedAt).toBe(reviewNow.toISOString())
      expectLocalWallClock(result.dueAt, 2026, 5, 11, 9, 0)
    }
  })

  it('adds days on the local calendar across month, year and leap boundaries', () => {
    const janEnd = localDate(2026, 1, 31, 8, 15)
    expectLocalWallClock(scheduleReview(undefined, 'good', janEnd).dueAt, 2026, 2, 1, 8, 15)

    const decEnd = localDate(2026, 12, 31, 22, 5)
    expectLocalWallClock(scheduleReview(undefined, 'hard', decEnd).dueAt, 2027, 1, 1, 22, 5)

    const leap = localDate(2028, 2, 28, 7, 0)
    expectLocalWallClock(scheduleReview(undefined, 'easy', leap).dueAt, 2028, 3, 3, 7, 0)
  })

  it('does not mutate the previous state', () => {
    const reviewNow = localDate(2026, 5, 10, 9, 0)
    const previous = makeReview({
      intervalDays: 7,
      ease: 2.5,
      reps: 3,
      lapses: 1,
      lastGrade: 'hard'
    })
    const snapshot = JSON.stringify(previous)
    Object.freeze(previous)

    for (const grade of GRADES) {
      const result = scheduleReview(previous, grade, reviewNow)
      expect(result).not.toBe(previous)
    }
    expect(JSON.stringify(previous)).toBe(snapshot)
  })

  it('always returns integral non-negative intervals and ISO timestamps', () => {
    const reviewNow = localDate(2026, 5, 10, 9, 0)
    const previous = makeReview({ intervalDays: 3, ease: 2.33, reps: 2, lapses: 1 })
    for (const grade of GRADES) {
      const result = scheduleReview(previous, grade, reviewNow)
      expect(Number.isInteger(result.intervalDays)).toBe(true)
      expect(result.intervalDays).toBeGreaterThanOrEqual(0)
      expect(result.lastReviewedAt).toBe(reviewNow.toISOString())
      expect(new Date(result.dueAt).toISOString()).toBe(result.dueAt)
    }
  })

  it('defaults now to the current time', () => {
    const before = Date.now()
    const state = scheduleReview(undefined, 'again')
    const after = Date.now()
    const reviewedAt = Date.parse(state.lastReviewedAt)
    expect(reviewedAt).toBeGreaterThanOrEqual(before)
    expect(reviewedAt).toBeLessThanOrEqual(after)
  })
})

describe('buildReviewPlan', () => {
  const now = localDate(2026, 5, 10, 9, 0)
  const nowIso = now.toISOString()

  it('returns empty defaults for an empty note list', () => {
    const plan = buildReviewPlan([], { now })
    expect(plan).toStrictEqual({
      now: nowIso,
      due: [],
      upcoming: [],
      totalDue: 0,
      newCount: 0,
      reviewedToday: 0,
      dailyGoal: 20
    })
  })

  it('classifies new, due, upcoming and beyond-window notes', () => {
    const notes = [
      makeNote({ id: 'new-1' }),
      makeNote({
        id: 'due-recent',
        review: makeReview({
          dueAt: localIso(2026, 5, 10, 8, 0),
          lastReviewedAt: localIso(2026, 5, 1, 8, 0)
        })
      }),
      makeNote({
        id: 'due-old',
        review: makeReview({
          dueAt: localIso(2026, 5, 8, 9, 0),
          lastReviewedAt: localIso(2026, 5, 1, 8, 0)
        })
      }),
      makeNote({
        id: 'due-now',
        review: makeReview({
          dueAt: nowIso,
          lastReviewedAt: localIso(2026, 5, 9, 8, 0)
        })
      }),
      makeNote({
        id: 'soon',
        review: makeReview({
          dueAt: localIso(2026, 5, 12, 9, 0),
          lastReviewedAt: localIso(2026, 5, 10, 8, 30)
        })
      }),
      makeNote({
        id: 'later',
        review: makeReview({
          dueAt: localIso(2026, 5, 20, 9, 0),
          lastReviewedAt: localIso(2026, 5, 1, 8, 0)
        })
      })
    ]

    const plan = buildReviewPlan(notes, { now })

    // Reviewed due items (dueAt asc) come first, then new notes.
    expect(plan.due.map((item) => item.note.id)).toEqual([
      'due-old',
      'due-recent',
      'due-now',
      'new-1'
    ])
    expect(plan.due.map((item) => item.kind)).toEqual(['due', 'due', 'due', 'new'])
    expect(plan.due[0].state?.dueAt).toBe(localIso(2026, 5, 8, 9, 0))
    expect(plan.due[3].state).toBeUndefined()

    expect(plan.upcoming.map((item) => item.note.id)).toEqual(['soon'])
    expect(plan.upcoming[0].kind).toBe('due')
    expect(plan.upcoming[0].state?.dueAt).toBe(localIso(2026, 5, 12, 9, 0))

    expect(plan.totalDue).toBe(4)
    expect(plan.newCount).toBe(1)
    expect(plan.reviewedToday).toBe(1)
    expect(plan.now).toBe(nowIso)
    expect(plan.dailyGoal).toBe(20)
  })

  it('orders reviewed due before new notes and sorts new notes by importance, updatedAt, id', () => {
    const notes = [
      makeNote({ id: 'n-e', importance: 1, updatedAt: localIso(2026, 6, 1, 9, 0) }),
      makeNote({ id: 'n-b', importance: 5, updatedAt: localIso(2026, 5, 2, 9, 0) }),
      makeNote({ id: 'n-c2', importance: 5, updatedAt: localIso(2026, 5, 4, 9, 0) }),
      makeNote({ id: 'n-c1', importance: 5, updatedAt: localIso(2026, 5, 4, 9, 0) }),
      makeNote({ id: 'n-a', importance: 3, updatedAt: localIso(2026, 5, 5, 9, 0) }),
      makeNote({
        id: 'z-due',
        importance: 1,
        updatedAt: localIso(2026, 1, 1, 9, 0),
        review: makeReview({ dueAt: localIso(2026, 5, 9, 9, 0) })
      })
    ]
    const originalOrder = notes.map((note) => note.id)

    const plan = buildReviewPlan(notes, { now })

    expect(plan.due.map((item) => item.note.id)).toEqual([
      'z-due',
      'n-c1',
      'n-c2',
      'n-b',
      'n-a',
      'n-e'
    ])
    // The caller's array order is untouched.
    expect(notes.map((note) => note.id)).toEqual(originalOrder)
  })

  it('sorts upcoming by dueAt asc, caps it at ten, and leaves counts and due limit alone', () => {
    const future = Array.from({ length: 12 }, (_, index) =>
      makeNote({
        id: `f-${String(index).padStart(2, '0')}`,
        review: makeReview({
          dueAt: new Date(now.getTime() + (index + 1) * 60 * 60 * 1000).toISOString(),
          lastReviewedAt: localIso(2026, 5, 1, 9, 0)
        })
      })
    )
    const reversed = [...future].reverse()
    const withNew = [
      ...reversed,
      makeNote({ id: 'new-a' }),
      makeNote({ id: 'new-b' })
    ]

    const plan = buildReviewPlan(withNew, { now, limit: 1 })

    expect(plan.upcoming).toHaveLength(10)
    expect(plan.upcoming.map((item) => item.note.id)).toEqual([
      'f-00',
      'f-01',
      'f-02',
      'f-03',
      'f-04',
      'f-05',
      'f-06',
      'f-07',
      'f-08',
      'f-09'
    ])
    expect(plan.due.map((item) => item.note.id)).toEqual(['new-a'])
    expect(plan.totalDue).toBe(2)
    expect(plan.newCount).toBe(2)
    expect(plan.reviewedToday).toBe(0)
  })

  it('uses an inclusive upcomingDays window based on local calendar days', () => {
    const atBoundary = makeNote({
      id: 'at-boundary',
      review: makeReview({ dueAt: localIso(2026, 5, 17, 9, 0) })
    })
    const justAfter = makeNote({
      id: 'just-after',
      review: makeReview({ dueAt: localIso(2026, 5, 17, 9, 1) })
    })
    const justBeforeNow = makeNote({
      id: 'just-before',
      review: makeReview({ dueAt: new Date(now.getTime() - 1).toISOString() })
    })
    const notes = [atBoundary, justAfter, justBeforeNow]

    const plan = buildReviewPlan(notes, { now })
    expect(plan.upcoming.map((item) => item.note.id)).toEqual(['at-boundary'])
    expect(plan.due.map((item) => item.note.id)).toEqual(['just-before'])
    expect(plan.totalDue).toBe(1)

    // A 3-day window closes at May 13 09:00 local, so both later notes fall out.
    const custom = buildReviewPlan(notes, { now, upcomingDays: 3 })
    expect(custom.upcoming).toEqual([])
    expect(custom.due.map((item) => item.note.id)).toEqual(['just-before'])

    const threeDay = makeNote({
      id: 'three-day',
      review: makeReview({ dueAt: localIso(2026, 5, 13, 9, 0) })
    })
    expect(
      buildReviewPlan([threeDay], { now, upcomingDays: 3 }).upcoming.map((item) => item.note.id)
    ).toEqual(['three-day'])

    // A zero-day window reaches only "now", so future notes are excluded.
    expect(buildReviewPlan([atBoundary], { now, upcomingDays: 0 }).upcoming).toEqual([])
  })

  it('limits only the due queue and keeps full-plan counts and upcoming', () => {
    const dueNotes = [0, 1, 2].map((index) =>
      makeNote({
        id: `due-${index}`,
        review: makeReview({
          dueAt: localIso(2026, 5, 10, 8, index, 0),
          lastReviewedAt: localIso(2026, 5, 1, 9, 0)
        })
      })
    )
    const newNotes = [0, 1, 2, 3].map((index) =>
      makeNote({ id: `new-${index}`, importance: 5 - index })
    )
    const upcomingNote = makeNote({
      id: 'soon',
      review: makeReview({
        dueAt: localIso(2026, 5, 12, 9, 0),
        lastReviewedAt: localIso(2026, 5, 10, 8, 0)
      })
    })
    const all = [...dueNotes, ...newNotes, upcomingNote]

    const limited = buildReviewPlan(all, { now, limit: 2, dailyGoal: 7 })
    expect(limited.due).toHaveLength(2)
    expect(limited.due.map((item) => item.note.id)).toEqual(['due-0', 'due-1'])
    expect(limited.totalDue).toBe(7)
    expect(limited.newCount).toBe(4)
    expect(limited.upcoming.map((item) => item.note.id)).toEqual(['soon'])
    expect(limited.reviewedToday).toBe(1)
    expect(limited.dailyGoal).toBe(7)

    const none = buildReviewPlan(all, { now, limit: 0 })
    expect(none.due).toEqual([])
    expect(none.totalDue).toBe(7)
    expect(none.newCount).toBe(4)
    expect(none.upcoming.map((item) => item.note.id)).toEqual(['soon'])

    const over = buildReviewPlan(all, { now, limit: 999 })
    expect(over.due).toHaveLength(7)
    expect(over.totalDue).toBe(7)
  })

  it('uses the default limit of 20, daily goal of 20 and the current time', () => {
    const notes = Array.from({ length: 21 }, (_, index) =>
      makeNote({ id: `n-${String(index).padStart(2, '0')}` })
    )
    const before = Date.now()
    const plan = buildReviewPlan(notes)
    const after = Date.now()

    expect(plan.due).toHaveLength(20)
    expect(plan.due[0].note.id).toBe('n-00')
    expect(plan.totalDue).toBe(21)
    expect(plan.newCount).toBe(21)
    expect(plan.upcoming).toEqual([])
    expect(plan.reviewedToday).toBe(0)
    expect(plan.dailyGoal).toBe(20)
    expect(new Date(plan.now).toISOString()).toBe(plan.now)
    const planNow = Date.parse(plan.now)
    expect(planNow).toBeGreaterThanOrEqual(before - 1000)
    expect(planNow).toBeLessThanOrEqual(after + 1000)
  })

  it('counts reviewedToday by local calendar day, independent of the due bucket', () => {
    // 01:00 local: the previous local evening can share the same UTC day.
    const earlyNow = localDate(2026, 5, 10, 1, 0)
    const notes = [
      makeNote({
        id: 'today-due',
        review: makeReview({
          lastReviewedAt: localIso(2026, 5, 10, 0, 30),
          dueAt: localIso(2026, 5, 10, 0, 45)
        })
      }),
      makeNote({
        id: 'yesterday-late',
        review: makeReview({
          lastReviewedAt: localIso(2026, 5, 9, 23, 30),
          dueAt: localIso(2026, 5, 20, 9, 0)
        })
      }),
      makeNote({
        id: 'yesterday-morning',
        review: makeReview({
          lastReviewedAt: localIso(2026, 5, 9, 0, 30),
          dueAt: localIso(2026, 5, 20, 9, 0)
        })
      }),
      makeNote({
        id: 'today-midnight',
        review: makeReview({
          lastReviewedAt: localIso(2026, 5, 10, 0, 0),
          dueAt: localIso(2026, 5, 20, 9, 0)
        })
      }),
      makeNote({
        id: 'today-bad-due',
        review: makeReview({
          lastReviewedAt: localIso(2026, 5, 10, 0, 10),
          dueAt: 'not-a-date'
        })
      }),
      makeNote({ id: 'never-reviewed' })
    ]

    const plan = buildReviewPlan(notes, { now: earlyNow })

    expect(plan.reviewedToday).toBe(2)
    expect(plan.now).toBe(earlyNow.toISOString())
    // 1 reviewed note is due (today-due) plus the 2 notes that fall back to new.
    expect(plan.totalDue).toBe(3)
    expect(plan.newCount).toBe(2)
    expect(plan.upcoming).toEqual([])
    expect(plan.due.map((item) => item.note.id)).toEqual([
      'today-due',
      'never-reviewed',
      'today-bad-due'
    ])
  })

  it('treats a missing review as new and falls back to new for unparseable reviews', () => {
    const notes = [
      makeNote({ id: 'never' }),
      makeNote({ id: 'bad-due', importance: 5, review: makeReview({ dueAt: 'not-a-date' }) }),
      makeNote({
        id: 'bad-grade',
        importance: 4,
        review: { ...makeReview(), lastGrade: 'meh' }
      }),
      makeNote({ id: 'bad-last', importance: 3, review: makeReview({ lastReviewedAt: 'not-a-date' }) }),
      makeNote({ id: 'not-an-object', importance: 2, review: 'nope' }),
      makeNote({ id: 'empty-object', importance: 1, review: {} }),
      makeNote({ id: 'bad-numbers', importance: 3, review: makeReview({ ease: Number.NaN }) }),
      makeNote({
        id: 'bad-interval',
        importance: 3,
        review: makeReview({ intervalDays: Number.POSITIVE_INFINITY })
      })
    ]

    const plan = buildReviewPlan(notes, { now })

    expect(plan.totalDue).toBe(notes.length)
    expect(plan.newCount).toBe(notes.length)
    expect(plan.upcoming).toEqual([])
    expect(plan.reviewedToday).toBe(0)
    expect(plan.due.every((item) => item.kind === 'new' && item.state === undefined)).toBe(true)
    // All are new; only importance, then updatedAt, then id decide their order.
    expect(plan.due.map((item) => item.note.id)).toEqual([
      'bad-due',
      'bad-grade',
      'bad-interval',
      'bad-last',
      'bad-numbers',
      'never',
      'not-an-object',
      'empty-object'
    ])
  })

  it('does not mutate the input array or note objects', () => {
    const notes = [
      makeNote({ id: 'm-new-2', importance: 1 }),
      makeNote({
        id: 'm-due',
        review: makeReview({
          dueAt: localIso(2026, 5, 9, 9, 0),
          lastReviewedAt: localIso(2026, 5, 10, 8, 0)
        })
      }),
      makeNote({ id: 'm-new-1', importance: 5 })
    ]
    const orderBefore = notes.map((note) => note.id)
    const snapshot = notes.map((note) => JSON.parse(JSON.stringify(note)))
    for (const note of notes) {
      Object.freeze(note.metadata.review ?? {})
      Object.freeze(note.metadata)
      Object.freeze(note)
    }
    Object.freeze(notes)

    const plan = buildReviewPlan(notes, { now })

    expect(plan.due.map((item) => item.note.id)).toEqual(['m-due', 'm-new-1', 'm-new-2'])
    expect(notes.map((note) => note.id)).toEqual(orderBefore)
    expect(notes.map((note) => JSON.parse(JSON.stringify(note)))).toEqual(snapshot)
  })
})
