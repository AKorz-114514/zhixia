import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import {
  buildQuizMessages,
  generateQuiz,
  gradeQuiz,
  normalizeQuizPreset,
  QUIZ_PRESET_COUNTS,
  resolveQuizCount,
  type QuizInput,
  type QuizQuestion
} from '../src/core/quiz'
import { extractQuizFromSources } from '../src/core/quiz-extract'
import { renderQuizHtml } from '../src/core/export/quiz-html'
import type {
  ChatRequest,
  ChatResponse,
  ProviderAdapter
} from '../src/core/ai/types'

const USAGE = { promptTokens: 100, completionTokens: 40, totalTokens: 140 }

function payloadOf(messages: ChatRequest['messages']): Record<string, unknown> {
  const user = messages.find((message) => message.role === 'user')
  const text = user?.content ?? ''
  const start = text.lastIndexOf('<input-json>')
  const end = text.indexOf('</input-json>', start)
  if (start < 0 || end < 0) throw new Error('input-json envelope is missing')
  const payload = text.slice(start + '<input-json>'.length, end)
  return JSON.parse(payload.replace(/\\u003c/g, '<')) as Record<string, unknown>
}

function webSourceInput(overrides: Partial<QuizInput> = {}): QuizInput {
  return {
    sources: [
      {
        noteId: 'web:1',
        noteTitle: 'Example Domain',
        url: 'https://example.com/article',
        blocks: [
          {
            id: 'web-1',
            type: 'paragraph',
            data: { text: '导数的几何意义是函数图像上某点切线的斜率。' }
          }
        ]
      }
    ],
    count: 5,
    mode: 'web',
    preset: 'quick5',
    ...overrides
  }
}

class ScriptedProvider implements ProviderAdapter {
  readonly id = 'scripted-modes'
  readonly label = 'Scripted Modes'
  readonly model = 'scripted-model'
  readonly capabilities = { json: true, vision: false }
  readonly requests: ChatRequest[] = []

  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.requests.push(req)
    return {
      content: JSON.stringify({
        questions: [
          {
            id: 'q-web',
            type: 'judge',
            stem: '导数的几何意义是切线的斜率。',
            answer: true,
            sourceBlockIds: ['web-1']
          }
        ]
      }),
      usage: { ...USAGE },
      model: this.model,
      finishReason: 'stop'
    }
  }
}

describe('quiz modes and presets', () => {
  it('resolves quick/full/custom counts', () => {
    expect(QUIZ_PRESET_COUNTS).toEqual({ quick5: 5, full: 20, custom: 5 })
    expect(resolveQuizCount(3, 'quick5')).toBe(5)
    expect(resolveQuizCount(3, 'full')).toBe(20)
    expect(resolveQuizCount(8, 'custom')).toBe(8)
    expect(normalizeQuizPreset('full')).toBe('full')
    expect(normalizeQuizPreset('nope')).toBe('custom')
  })

  it('passes mode, preset and web URLs into the AI prompt', () => {
    const payload = payloadOf(buildQuizMessages(webSourceInput()))
    expect(payload.mode).toBe('web')
    expect(payload.preset).toBe('quick5')
    expect(payload.count).toBe(5)
    expect(payload.sources).toMatchObject([
      { noteId: 'web:1', noteTitle: 'Example Domain', url: 'https://example.com/article' }
    ])
  })

  it('rejects extract mode on the AI path', async () => {
    const provider = new ScriptedProvider()
    await expect(
      generateQuiz(provider, webSourceInput({ mode: 'extract' }))
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(provider.requests).toHaveLength(0)
  })

  it('generates a web quiz and keeps source URLs', async () => {
    const provider = new ScriptedProvider()
    const result = await generateQuiz(provider, webSourceInput())
    expect(result.quiz.mode).toBe('web')
    expect(result.quiz.preset).toBe('quick5')
    expect(result.quiz.sources?.[0]?.url).toBe('https://example.com/article')
    expect(result.quiz.questions[0].sourceUrls).toEqual(['https://example.com/article'])
    expect(gradeQuiz(result.quiz.questions, { 'q-web': 'true' }).correct).toBe(1)
  })
})

describe('local question extraction', () => {
  const sources: NonNullable<QuizInput['sources']> = [
    {
      noteId: 'nt_exam',
      noteTitle: '函数复习',
      blocks: [
        { id: 'h1', type: 'heading', data: { text: '一、选择题', level: 2 } },
        {
          id: 'q1',
          type: 'question',
          data: {
            questionType: 'single',
            stem: 'x^2 的导数是什么？',
            options: ['A. 2x', 'B. x'],
            answer: 'A',
            analysis: '使用幂函数求导公式。'
          }
        },
        {
          id: 'q2',
          type: 'question',
          data: {
            questionType: 'multiple',
            stem: '下列哪些是导数运算法则？',
            options: ['A. (u+v)′=u′+v′', 'B. (u−v)′=u′−v′', 'C. (uv)′=u′v+uv′'],
            answer: 'A,C'
          }
        },
        { id: 'h2', type: 'heading', data: { text: '二、判断题', level: 2 } },
        { id: 'q3', type: 'question', data: { questionType: 'judge', stem: '导数表示瞬时变化率。', answer: '正确' } },
        { id: 'q4', type: 'question', data: { questionType: 'fill', stem: '导数符号写作？', answer: 'f\'(x)' } },
        { id: 'q5', type: 'question', data: { questionType: 'short', stem: '简述导数的几何意义。', answer: '函数图像切线的斜率' } }
      ]
    }
  ]

  it('extracts questions without invoking a model', () => {
    const result = extractQuizFromSources({
      sources,
      count: 5,
      preset: 'quick5',
      mode: 'extract'
    })
    expect(result.quiz.mode).toBe('extract')
    expect(result.quiz.preset).toBe('quick5')
    expect(result.quiz.questions).toHaveLength(5)
    expect(result.quiz.questions.map((question) => question.type)).toEqual([
      'single',
      'multiple',
      'judge',
      'fill',
      'short'
    ])
    expect(result.quiz.questions[0]).toMatchObject({
      section: '一、选择题',
      answer: '2x',
      options: ['2x', 'x'],
      explanation: '使用幂函数求导公式。',
      sourceNoteIds: ['nt_exam']
    })
    expect(result.quiz.questions[2].section).toBe('二、判断题')
    expect(result.quiz.questions[2].answer).toBe('true')
  })

  it('reports when there are no usable question blocks', () => {
    expect(() =>
      extractQuizFromSources({
        noteId: 'nt_plain',
        noteTitle: '普通笔记',
        blocks: [{ id: 'p1', type: 'paragraph', data: { text: '没有题目。' } }]
      })
    ).toThrowError(/没有“题目”块/)
  })
})

describe('quiz html mode output', () => {
  it('renders sections and source URLs', () => {
    const questions: QuizQuestion[] = [
      {
        id: 'q1',
        type: 'judge',
        section: '一、选择题',
        stem: '这是第一题。',
        answer: 'true',
        sourceBlockIds: ['b1'],
        sourceUrls: ['https://example.com/a?b=1&c=2']
      },
      {
        id: 'q2',
        type: 'fill',
        section: '二、填空题',
        stem: '这是第二题。',
        answer: '答案',
        sourceBlockIds: ['b2']
      }
    ]
    const html = renderQuizHtml({
      id: 'quiz-html-mode',
      noteId: 'n1',
      noteTitle: '模式测试',
      questions,
      createdAt: '2026-12-23T00:00:00.000Z',
      mode: 'web',
      preset: 'quick5'
    })
    const dom = new JSDOM(html)
    expect(dom.window.document.querySelectorAll('.qz-section')).toHaveLength(2)
    expect(dom.window.document.querySelector('.qz-section')?.textContent).toBe('一、选择题')
    expect(dom.window.document.querySelector('.qz-source-line a')?.getAttribute('href')).toBe(
      'https://example.com/a?b=1&c=2'
    )
  })
})
