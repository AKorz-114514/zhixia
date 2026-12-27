import { describe, expect, it } from 'vitest'
import { MockProvider } from '../src/core/ai/mock'
import { gradeSubjectiveQuiz } from '../src/core/ai/quiz-subjective'
import type { Quiz } from '../src/core/quiz'

function makeQuiz(): Quiz {
  return {
    id: 'quiz_mock_subjective',
    noteId: 'note_1',
    noteTitle: '导数笔记',
    questions: [
      {
        id: 'q1',
        type: 'short',
        stem: '导数描述的是什么？',
        answer: '函数的瞬时变化率',
        explanation: '导数刻画函数在一点处的瞬时变化率。',
        sourceBlockIds: ['b1'],
        difficulty: 3
      }
    ],
    createdAt: '2026-01-01T00:00:00.000Z'
  }
}

describe('MockProvider 简答题评分建议', () => {
  it('在有简答题时可以离线生成评分建议', async () => {
    const result = await gradeSubjectiveQuiz(new MockProvider(), makeQuiz(), {
      q1: '函数的瞬时变化率'
    })
    expect(result.attempts).toBe(1)
    expect(result.items).toHaveLength(1)
    expect(result.items[0].score).toBeGreaterThanOrEqual(4)
    expect(result.items[0].feedback).toContain('演示模式')
  })

  it('空作答不调用模型，直接给 0 分', async () => {
    const result = await gradeSubjectiveQuiz(new MockProvider(), makeQuiz(), {})
    expect(result.attempts).toBe(0)
    expect(result.items[0].score).toBe(0)
    expect(result.items[0].verdict).toBe('incorrect')
  })
})
