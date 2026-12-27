import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  HISTORY_VERSION,
  MAX_HISTORY_TITLE_CHARS,
  MAX_QUIZ_ATTEMPTS,
  MAX_VERIFY_ATTEMPTS,
  MAX_VERIFY_EVIDENCE_PER_CLAIM,
  MAX_VERIFY_QUOTE_CHARS,
  MAX_VERIFY_REPORTS,
  MAX_VERIFY_STATEMENT_CHARS,
  MAX_VERIFY_WARNINGS
} from '../src/core/learning-history.js'
import type { VerificationResult } from '../src/core/verify.js'
import { LearningHistoryStore } from '../src/main/learning-history.js'

const tempDirs: string[] = []
let dataDir: string
let historyFile: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'zhixia-learning-history-'))
  tempDirs.push(dataDir)
  historyFile = join(dataDir, 'learning-history.json')
})

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function grade(score: number, total = 4, autoGraded = total, correct = autoGraded) {
  return {
    total,
    autoGraded,
    correct,
    score,
    details: [
      { questionId: 'q1', correct: true, userAnswer: 'A', expected: 'A', needsManual: false }
    ]
  }
}

function verification(overrides: Partial<VerificationResult> = {}): VerificationResult {
  return {
    claims: [
      {
        id: 'c1',
        statement: '水在标准大气压下约 100°C 沸腾。',
        status: 'supported',
        confidence: 0.92,
        evidence: [{ blockId: 'bk_1', quote: '标准大气压下水的沸点是 100°C。' }],
        rationale: '笔记中的数值与断言一致。'
      },
      {
        id: 'c2',
        statement: '所有液体都在 100°C 沸腾。',
        status: 'contradicted',
        confidence: 0.8,
        evidence: [],
        rationale: '断言过度概括。',
        suggestedFix: '限定为标准大气压下的水。'
      }
    ],
    usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    warnings: ['仅依据本篇笔记核验'],
    attempts: 1,
    ...overrides
  }
}

describe('LearningHistoryStore quiz attempts', () => {
  it('round-trips quiz attempts, filters and summarizes them, and survives a reload', () => {
    const store = new LearningHistoryStore(dataDir)

    store.recordQuizAttempt({
      quizId: 'q1',
      noteId: 'nt_a',
      noteTitle: '水的沸点',
      sourceNoteIds: ['nt_a', 'nt_b'],
      mode: 'ai',
      preset: 'quick5',
      difficulty: 3,
      grade: grade(60)
    })
    store.recordQuizAttempt({
      quizId: 'q2',
      noteId: 'nt_a',
      noteTitle: '水的沸点',
      mode: 'extract',
      grade: grade(80)
    })
    // All-manual attempt: must not drag the score average to zero.
    store.recordQuizAttempt({
      quizId: 'q3',
      noteId: 'nt_b',
      noteTitle: '水的沸点',
      mode: 'web',
      grade: grade(0, 2, 0, 0)
    })
    store.recordQuizAttempt({
      quizId: 'q4',
      noteId: 'nt_c',
      noteTitle: '另一种笔记',
      grade: grade(90)
    })

    expect(existsSync(historyFile)).toBe(true)
    expect(existsSync(`${historyFile}.tmp`)).toBe(false)
    const raw = JSON.parse(readFileSync(historyFile, 'utf8')) as Record<string, unknown>
    expect(raw.version).toBe(HISTORY_VERSION)
    expect(Array.isArray(raw.quizAttempts)).toBe(true)

    // Multi-note attempts are found under any contributing note.
    const forA = store.listQuizAttempts({ noteId: 'nt_a' })
    expect(forA.attempts.map((attempt) => attempt.quizId)).toEqual(['q2', 'q1'])
    expect(forA.total).toBe(2)
    expect(forA.summary).toMatchObject({
      attempts: 2,
      scoredAttempts: 2,
      averageScore: 70,
      bestScore: 80,
      lastScore: 80,
      trend: 20
    })

    const forB = store.listQuizAttempts({ noteId: 'nt_b' })
    expect(forB.attempts.map((attempt) => attempt.quizId)).toEqual(['q3', 'q1'])
    expect(forB.summary).toMatchObject({
      attempts: 2,
      scoredAttempts: 1,
      averageScore: 60,
      bestScore: 60,
      lastScore: 60,
      trend: null
    })
    expect(forB.attempts[0]).toMatchObject({ needsManual: 2, autoGraded: 0, score: 0 })

    expect(store.listQuizAttempts({ title: '水' }).total).toBe(3)
    expect(store.listQuizAttempts({ title: '另一种' }).total).toBe(1)

    const limited = store.listQuizAttempts({ limit: 1 })
    expect(limited.attempts.map((attempt) => attempt.quizId)).toEqual(['q4'])
    expect(limited.total).toBe(4)
    expect(limited.summary).toMatchObject({
      attempts: 4,
      scoredAttempts: 3,
      averageScore: 76.7,
      bestScore: 90,
      lastScore: 90,
      trend: 10
    })

    // Defaults and the representative difficulty are persisted.
    const first = store.listQuizAttempts({ noteId: 'nt_a' }).attempts[1]
    expect(first).toMatchObject({ mode: 'ai', preset: 'quick5', difficulty: 3 })
    const defaulted = store.listQuizAttempts({ noteId: 'nt_c' }).attempts[0]
    expect(defaulted).toMatchObject({ mode: 'ai', preset: 'custom', noteTitle: '另一种笔记' })
    expect(defaulted.difficulty).toBeUndefined()

    const reloaded = new LearningHistoryStore(dataDir)
    expect(reloaded.listQuizAttempts().attempts).toEqual(store.listQuizAttempts().attempts)
    expect(reloaded.listQuizAttempts({ noteId: 'nt_b' }).total).toBe(2)
  })

  it('caps stored quiz attempts at the newest 200', () => {
    const store = new LearningHistoryStore(dataDir)
    for (let index = 0; index < MAX_QUIZ_ATTEMPTS + 5; index += 1) {
      store.recordQuizAttempt({
        quizId: `quiz-${index}`,
        noteId: 'nt_cap',
        noteTitle: '容量测试',
        grade: grade(index % 101)
      })
    }

    const all = store.listQuizAttempts()
    expect(all.total).toBe(MAX_QUIZ_ATTEMPTS)
    expect(all.attempts).toHaveLength(MAX_QUIZ_ATTEMPTS)
    expect(all.attempts[0].quizId).toBe(`quiz-${MAX_QUIZ_ATTEMPTS + 4}`)
    expect(all.attempts[all.attempts.length - 1].quizId).toBe('quiz-5')

    const raw = JSON.parse(readFileSync(historyFile, 'utf8')) as { quizAttempts: unknown[] }
    expect(raw.quizAttempts).toHaveLength(MAX_QUIZ_ATTEMPTS)
    expect(new LearningHistoryStore(dataDir).listQuizAttempts().total).toBe(MAX_QUIZ_ATTEMPTS)
  })
})

describe('LearningHistoryStore verify reports', () => {
  it('keeps only the latest report per note and round-trips claim verdicts', () => {
    const store = new LearningHistoryStore(dataDir)

    const first = store.recordVerifyReport({
      noteId: 'nt_a',
      noteTitle: '水的沸点',
      result: verification()
    })
    expect(first.summary).toEqual({ supported: 1, contradicted: 1, uncertain: 0, total: 2 })
    expect(first.claims[0].evidence).toEqual([
      { blockId: 'bk_1', quote: '标准大气压下水的沸点是 100°C。' }
    ])

    const second = store.recordVerifyReport({
      noteId: 'nt_a',
      noteTitle: '水的沸点',
      result: verification({
        claims: [
          {
            id: 'c3',
            statement: '冰的熔点是 0°C。',
            status: 'uncertain',
            confidence: 0.4,
            evidence: []
          }
        ],
        warnings: [],
        attempts: 2
      })
    })
    store.recordVerifyReport({ noteId: 'nt_b', noteTitle: '另一篇', result: verification() })

    expect(store.listVerifyReports()).toHaveLength(2)
    expect(store.listVerifyReports().map((report) => report.noteId)).toEqual(['nt_b', 'nt_a'])
    const latest = store.latestVerifyReport('nt_a')
    expect(latest?.id).toBe(second.id)
    expect(latest?.id).not.toBe(first.id)
    expect(latest?.summary).toEqual({ supported: 0, contradicted: 0, uncertain: 1, total: 1 })
    expect(latest?.attempts).toBe(2)
    expect(store.latestVerifyReport('nt_missing')).toBeNull()
    expect(store.latestVerifyReport('')).toBeNull()

    const reloaded = new LearningHistoryStore(dataDir)
    expect(reloaded.latestVerifyReport('nt_a')).toEqual(latest)
    expect(reloaded.listVerifyReports()).toHaveLength(2)
    const raw = JSON.parse(readFileSync(historyFile, 'utf8')) as { verifyReports: unknown[] }
    expect(raw.verifyReports).toHaveLength(2)
  })

  it('caps per-note reports at the newest 200 notes', () => {
    const store = new LearningHistoryStore(dataDir)
    for (let index = 0; index < MAX_VERIFY_REPORTS + 5; index += 1) {
      store.recordVerifyReport({
        noteId: `note-${index}`,
        noteTitle: `笔记 ${index}`,
        result: verification()
      })
    }

    expect(store.listVerifyReports()).toHaveLength(MAX_VERIFY_REPORTS)
    expect(store.latestVerifyReport('note-0')).toBeNull()
    expect(store.latestVerifyReport('note-4')).toBeNull()
    expect(store.latestVerifyReport('note-5')).not.toBeNull()
    expect(store.latestVerifyReport(`note-${MAX_VERIFY_REPORTS + 4}`)).not.toBeNull()

    const raw = JSON.parse(readFileSync(historyFile, 'utf8')) as { verifyReports: unknown[] }
    expect(raw.verifyReports).toHaveLength(MAX_VERIFY_REPORTS)
    expect(new LearningHistoryStore(dataDir).latestVerifyReport('note-5')).not.toBeNull()
  })
})

describe('LearningHistoryStore recovery and sanitization', () => {
  it('recovers from invalid JSON and can persist again', () => {
    writeFileSync(historyFile, '{ this is not json', 'utf8')
    const store = new LearningHistoryStore(dataDir)
    expect(store.listQuizAttempts().total).toBe(0)
    expect(store.listVerifyReports()).toEqual([])

    const saved = store.recordQuizAttempt({
      quizId: 'q1',
      noteId: 'nt_a',
      noteTitle: '恢复测试',
      grade: grade(75)
    })
    expect(saved.score).toBe(75)
    expect(existsSync(`${historyFile}.tmp`)).toBe(false)

    const parsed = JSON.parse(readFileSync(historyFile, 'utf8')) as { version: number }
    expect(parsed.version).toBe(HISTORY_VERSION)
    expect(new LearningHistoryStore(dataDir).listQuizAttempts().attempts[0].score).toBe(75)
  })

  it('treats an unknown file version as empty instead of guessing', () => {
    writeFileSync(
      historyFile,
      JSON.stringify({ version: HISTORY_VERSION + 1, quizAttempts: [{ noteId: 'nt_a' }], verifyReports: [] }),
      'utf8'
    )
    const store = new LearningHistoryStore(dataDir)
    expect(store.listQuizAttempts().total).toBe(0)
    expect(store.listVerifyReports()).toEqual([])
  })

  it('salvages valid entries from a partially corrupt file and clamps secret-adjacent bloat', () => {
    writeFileSync(
      historyFile,
      JSON.stringify({
        version: HISTORY_VERSION,
        quizAttempts: [
          null,
          { noteId: 'nt_a' }, // missing id/timestamp -> dropped
          {
            id: 'a1',
            recordedAt: '2026-01-01T00:00:00.000Z',
            quizId: 'q1',
            noteId: 'nt_a',
            noteTitle: '长'.repeat(MAX_HISTORY_TITLE_CHARS + 20),
            sourceNoteIds: ['nt_a', 'x', 'x', ''],
            mode: 'bogus',
            preset: 'bogus',
            total: 4,
            autoGraded: 99,
            correct: 99,
            score: 500,
            difficulty: 99,
            body: 'SECRET NOTE BODY'
          },
          {
            id: 'a1', // duplicate id -> dropped
            recordedAt: '2026-01-02T00:00:00.000Z',
            quizId: 'duplicate',
            noteId: 'nt_a'
          },
          {
            id: 'a2',
            recordedAt: 'not-a-date',
            quizId: 'bad-time',
            noteId: 'nt_a'
          }
        ],
        verifyReports: [
          {
            id: 'v1',
            recordedAt: '2026-01-01T00:00:00.000Z',
            noteId: 'nt_a',
            noteTitle: '旧报告',
            claims: [],
            warnings: [],
            attempts: 1
          },
          {
            id: 'v2',
            recordedAt: '2026-01-02T00:00:00.000Z',
            noteId: 'nt_a',
            noteTitle: '新报告',
            summary: { supported: 99, contradicted: 99, uncertain: 99, total: 999 },
            claims: [
              {
                id: 'c1',
                statement: 'x'.repeat(MAX_VERIFY_STATEMENT_CHARS + 50),
                status: 'supported',
                confidence: 9,
                rationale: '理由',
                evidence: Array.from({ length: 5 }, (_, index) => ({
                  blockId: `bk_${index}`,
                  quote: 'q'.repeat(MAX_VERIFY_QUOTE_CHARS + 50)
                }))
              },
              { id: 'c2', statement: '坏状态', status: 'maybe', confidence: 0.5, evidence: [] },
              null
            ],
            warnings: Array.from({ length: 20 }, (_, index) => `warn-${index}`),
            attempts: 99
          }
        ]
      }),
      'utf8'
    )

    const store = new LearningHistoryStore(dataDir)
    const attempts = store.listQuizAttempts().attempts
    expect(attempts).toHaveLength(1)
    const attempt = attempts[0]
    expect(attempt).toMatchObject({
      id: 'a1',
      quizId: 'q1',
      noteId: 'nt_a',
      mode: 'ai',
      preset: 'custom',
      total: 4,
      autoGraded: 4,
      correct: 4,
      score: 100,
      needsManual: 0,
      difficulty: 5
    })
    expect(attempt.noteTitle).toHaveLength(MAX_HISTORY_TITLE_CHARS)
    expect(attempt.sourceNoteIds).toEqual(['nt_a', 'x'])
    expect(JSON.stringify(attempt)).not.toContain('SECRET NOTE BODY')

    const report = store.latestVerifyReport('nt_a')
    expect(report?.id).toBe('v2')
    expect(report?.noteTitle).toBe('新报告')
    expect(report?.summary).toEqual({ supported: 1, contradicted: 0, uncertain: 0, total: 1 })
    expect(report?.attempts).toBe(MAX_VERIFY_ATTEMPTS)
    expect(report?.warnings).toHaveLength(MAX_VERIFY_WARNINGS)
    expect(report?.claims).toHaveLength(1)
    const claim = report!.claims[0]
    expect(claim.confidence).toBe(1)
    expect(claim.statement).toHaveLength(MAX_VERIFY_STATEMENT_CHARS)
    expect(claim.evidence).toHaveLength(MAX_VERIFY_EVIDENCE_PER_CLAIM)
    expect(claim.evidence[0].quote).toHaveLength(MAX_VERIFY_QUOTE_CHARS)

    // The recovered history remains writable.
    store.recordQuizAttempt({ quizId: 'q3', noteId: 'nt_a', noteTitle: '恢复后', grade: grade(50) })
    expect(new LearningHistoryStore(dataDir).listQuizAttempts({ noteId: 'nt_a' }).total).toBe(2)
  })

  it('rejects attempts and reports without a usable note id', () => {
    const store = new LearningHistoryStore(dataDir)
    expect(() =>
      store.recordQuizAttempt({ quizId: 'q', noteId: '   ', noteTitle: 'T', grade: grade(50) })
    ).toThrow(/笔记标识/)
    expect(() =>
      store.recordVerifyReport({ noteId: '', noteTitle: 'T', result: verification() })
    ).toThrow(/笔记标识/)
  })
})
