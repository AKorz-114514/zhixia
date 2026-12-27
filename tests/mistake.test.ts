import { describe, expect, it } from 'vitest'
import { gradeQuiz, type Quiz } from '../src/core/quiz'
import { buildMistakeBlocks } from '../src/core/mistake'

const quiz: Quiz = {
  id: 'quiz-1',
  noteId: 'note-a',
  noteTitle: '示例笔记',
  questions: [
    {
      id: 'q1',
      type: 'single',
      stem: '正确的选项是？',
      options: ['A', 'B'],
      answer: 'A',
      sourceBlockIds: ['b1'],
      difficulty: 2
    },
    {
      id: 'q2',
      type: 'judge',
      stem: '这个说法正确吗？',
      answer: 'true',
      sourceBlockIds: ['b2'],
      explanation: '来源说明。'
    },
    {
      id: 'q3',
      type: 'fill',
      stem: '导数的瞬时变化率是？',
      answer: '导数',
      sourceBlockIds: ['b3', 'b4']
    },
    {
      id: 'q4',
      type: 'short',
      stem: '请简述单调性的判断思路。',
      answer: '看导数符号。',
      sourceBlockIds: ['b5']
    }
  ],
  createdAt: '2026-12-21T00:00:00.000Z',
  sources: [{ noteId: 'note-a', noteTitle: '示例笔记' }]
}

const answers = {
  q1: 'A',
  q2: 'false',
  q3: '积分',
  q4: '先求导，再判断导数符号。'
}

describe('buildMistakeBlocks', () => {
  it('collects wrong and manual questions with sources', () => {
    const grade = gradeQuiz(quiz.questions, answers)
    const result = buildMistakeBlocks({
      quiz,
      grade,
      sourceRefsByBlockId: {
        b2: [{ sourceId: 'src-1', page: 2, quote: '判断依据' }],
        b3: [{ sourceId: 'src-2', page: 3 }],
        b4: [{ sourceId: 'src-2', page: 4 }]
      }
    })

    expect(result.wrongCount).toBe(2)
    expect(result.manualCount).toBe(1)
    expect(result.blocks).toHaveLength(9)
    expect(result.blocks.filter((block) => block.type === 'question').map((block) => block.data.answer)).toEqual([
      'true',
      '导数',
      '看导数符号。'
    ])

    const judge = result.blocks[1]
    expect(judge.type).toBe('question')
    expect(judge.sourceRefs).toEqual([{ sourceId: 'src-1', page: 2, quote: '判断依据' }])
    expect(judge.derivedFrom).toBe('b2')
    expect(judge.origin).toBe('ai_paraphrase')
    expect(judge.status).toBe('needs_review')

    const fillAnswer = result.blocks[5]
    expect(fillAnswer.type).toBe('paragraph')
    expect(fillAnswer.data.text).toBe('你的答案：积分')
    expect(result.blocks[4].sourceRefs).toEqual([
      { sourceId: 'src-2', page: 3 },
      { sourceId: 'src-2', page: 4 }
    ])
  })

  it('marks unanswered questions explicitly', () => {
    const grade = gradeQuiz(quiz.questions, { q1: 'A', q2: 'true' })
    const result = buildMistakeBlocks({ quiz, grade })
    expect(result.wrongCount).toBe(1)
    expect(result.manualCount).toBe(1)
    expect(result.blocks[5].data.text).toBe('你的答案：（未作答）')
    expect(result.blocks[5].sourceRefs).toEqual([])
  })

  it('returns no blocks when every auto-graded question is correct and there are no manual questions', () => {
    const noManual: Quiz = {
      ...quiz,
      questions: quiz.questions.filter((question) => question.type !== 'short')
    }
    const answersAllCorrect = { q1: 'A', q2: 'true', q3: '导数' }
    const grade = gradeQuiz(noManual.questions, answersAllCorrect)
    expect(buildMistakeBlocks({ quiz: noManual, grade })).toEqual({
      blocks: [],
      wrongCount: 0,
      manualCount: 0
    })
  })

  it('handles multiple-choice answers as a joined text', () => {
    const multi: Quiz = {
      ...quiz,
      questions: [
        {
          id: 'm1',
          type: 'multiple',
          stem: '哪些是导数应用？',
          options: ['单调性', '极值', '三角函数'],
          answer: '单调性；极值',
          sourceBlockIds: ['b1']
        }
      ]
    }
    const grade = gradeQuiz(multi.questions, { m1: ['单调性'] })
    const result = buildMistakeBlocks({ quiz: multi, grade })
    expect(result.blocks[2].data.text).toBe('你的答案：单调性')
    expect(result.wrongCount).toBe(1)
  })
})
