import { describe, expect, it } from 'vitest'
import {
  buildQuizMessages,
  gradeQuiz,
  generateQuiz,
  MAX_BLOCK_TEXT_CHARS,
  MAX_TOTAL_TEXT_CHARS,
  QUIZ_MULTI_SOURCE_TITLE,
  QUIZ_SYSTEM_PROMPT,
  type QuizAnswer,
  type QuizInput,
  type QuizQuestion,
  type QuizSource
} from '../src/core/quiz'
import {
  ProviderError,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ProviderAdapter
} from '../src/core/ai/types'

const USAGE = { promptTokens: 120, completionTokens: 60, totalTokens: 180 }

/** In-memory provider double: returns scripted content (or throws scripted errors). */
class ScriptedProvider implements ProviderAdapter {
  readonly id = 'scripted-quiz'
  readonly label = 'Scripted Quiz Provider'
  readonly model = 'scripted-quiz-model'
  readonly capabilities = { json: true, vision: false }
  readonly requests: ChatRequest[] = []
  private readonly script: Array<string | Error>

  constructor(script: Array<string | Error>) {
    this.script = [...script]
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.requests.push(req)
    const next = this.script.shift()
    if (next === undefined) throw new Error('ScriptedProvider: script exhausted')
    if (next instanceof Error) throw next
    return { content: next, usage: { ...USAGE }, model: this.model, finishReason: 'stop' }
  }
}

const NOTE_BLOCKS: NonNullable<QuizInput['blocks']> = [
  {
    id: 'b1',
    type: 'paragraph',
    data: { text: '函数 f(x)=x^2 的导数是 2x。幂函数求导公式：(x^n)′=n·x^(n-1)。' }
  },
  {
    id: 'b2',
    type: 'list',
    data: { items: ['(u+v)′=u′+v′', '(uv)′=u′v+uv′', '(cu)′=cu′'], ordered: false }
  },
  {
    id: 'b3',
    type: 'paragraph',
    data: { text: '导数描述函数在某一点处的瞬时变化率，几何意义是曲线在该点处切线的斜率。' }
  },
  { id: 'b4', type: 'formula', data: { latex: '(x^2)′ = 2x' } }
]

function makeInput(overrides: Partial<QuizInput> = {}): QuizInput {
  return {
    noteId: 'nt_math',
    noteTitle: '函数与导数',
    blocks: NOTE_BLOCKS,
    count: 5,
    difficulty: 3,
    ...overrides
  }
}

function singleQuestion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'q_single',
    type: 'single',
    stem: '函数 f(x)=x^2 的导数是什么？',
    options: ['2x', 'x', 'x^2', '2'],
    answer: '2x',
    explanation: '由幂函数求导公式可得。',
    sourceBlockIds: ['b1'],
    difficulty: 2,
    ...overrides
  }
}

function multipleQuestion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'q_multiple',
    type: 'multiple',
    stem: '下列哪些是导数运算法则？',
    options: ['(u+v)′=u′+v′', '(uv)′=u′v+uv′', '(u/v)′=u′/v′', '(cu)′=cu′'],
    answer: ['(u+v)′=u′+v′', '(uv)′=u′v+uv′', '(cu)′=cu′'],
    explanation: '积的导数与商的导数有特定法则。',
    sourceBlockIds: ['b2'],
    difficulty: 3,
    ...overrides
  }
}

function judgeQuestion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'q_judge',
    type: 'judge',
    stem: '导数描述函数的变化率。',
    answer: true,
    explanation: '导数即瞬时变化率。',
    sourceBlockIds: ['b3'],
    difficulty: 1,
    ...overrides
  }
}

function fillQuestion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'q_fill',
    type: 'fill',
    stem: '函数 y=x^2 的导数是 ______。',
    answer: '2x | 2x^1',
    explanation: '由幂函数求导公式可得。',
    sourceBlockIds: ['b1', 'b4'],
    difficulty: 2,
    ...overrides
  }
}

function shortQuestion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'q_short',
    type: 'short',
    stem: '简述导数的几何意义。',
    answer: '曲线在该点处切线的斜率。',
    explanation: '按要点给分。',
    sourceBlockIds: ['b3'],
    difficulty: 2,
    ...overrides
  }
}

function quizResponse(
  questions: Array<Record<string, unknown>> = [
    singleQuestion(),
    multipleQuestion(),
    judgeQuestion(),
    fillQuestion(),
    shortQuestion()
  ]
): string {
  return JSON.stringify({ questions })
}

function payloadFromMessages(messages: ChatMessage[]): Record<string, unknown> {
  const user = messages.find((message) => message.role === 'user')
  expect(user).toBeDefined()
  const content = user!.content
  const open = content.lastIndexOf('<input-json>')
  const close = content.lastIndexOf('</input-json>')
  expect(open).toBeGreaterThanOrEqual(0)
  expect(close).toBeGreaterThan(open)
  return JSON.parse(content.slice(open + '<input-json>'.length, close)) as Record<string, unknown>
}

function inputPayload(request: ChatRequest): Record<string, unknown> {
  return payloadFromMessages(request.messages)
}

function lastMessage(request: ChatRequest): ChatMessage {
  return request.messages[request.messages.length - 1]
}

async function expectProviderError(
  promise: Promise<unknown>,
  code: string
): Promise<ProviderError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError)
    const providerError = error as ProviderError
    expect(providerError.code).toBe(code)
    return providerError
  }
  throw new Error(`Expected ProviderError(${code}) but the promise resolved`)
}

function gradeSingle(id: string, answer = 'A'): QuizQuestion {
  return {
    id,
    type: 'single',
    stem: `题目 ${id}`,
    options: ['A', 'B'],
    answer,
    sourceBlockIds: ['b1']
  }
}

describe('generateQuiz', () => {
  it('generates a validated quiz with all five question types', async () => {
    const provider = new ScriptedProvider([quizResponse()])
    const result = await generateQuiz(provider, makeInput())

    expect(result.attempts).toBe(1)
    expect(result.warnings).toEqual([])
    expect(result.usage).toEqual(USAGE)
    expect(result.quiz.noteId).toBe('nt_math')
    expect(result.quiz.noteTitle).toBe('函数与导数')
    expect(result.quiz.id).toMatch(/^quiz_/)
    expect(Number.isNaN(Date.parse(result.quiz.createdAt))).toBe(false)

    const { questions } = result.quiz
    expect(questions.map((question) => question.id)).toEqual([
      'q_single',
      'q_multiple',
      'q_judge',
      'q_fill',
      'q_short'
    ])
    expect(questions.map((question) => question.type)).toEqual([
      'single',
      'multiple',
      'judge',
      'fill',
      'short'
    ])

    expect(questions[0]).toMatchObject({
      id: 'q_single',
      type: 'single',
      stem: '函数 f(x)=x^2 的导数是什么？',
      options: ['2x', 'x', 'x^2', '2'],
      answer: '2x',
      explanation: '由幂函数求导公式可得。',
      sourceBlockIds: ['b1'],
      difficulty: 2
    })

    const multiple = questions[1]
    expect(multiple.options).toEqual([
      '(u+v)′=u′+v′',
      '(uv)′=u′v+uv′',
      '(u/v)′=u′/v′',
      '(cu)′=cu′'
    ])
    expect(multiple.answer).toBe(
      ['(u+v)′=u′+v′', '(uv)′=u′v+uv′', '(cu)′=cu′'].join(', ')
    )
    expect(multiple.sourceBlockIds).toEqual(['b2'])
    expect(multiple.difficulty).toBe(3)

    const judge = questions[2]
    expect(judge.answer).toBe('true')
    expect('options' in judge).toBe(false)
    expect(judge.sourceBlockIds).toEqual(['b3'])
    expect(judge.difficulty).toBe(1)

    const fill = questions[3]
    expect(fill.answer).toBe('2x | 2x^1')
    expect('options' in fill).toBe(false)
    expect(fill.sourceBlockIds).toEqual(['b1', 'b4'])

    const short = questions[4]
    expect(short.answer).toBe('曲线在该点处切线的斜率。')
    expect('options' in short).toBe(false)
    expect(short.explanation).toBe('按要点给分。')

    const request = provider.requests[0]
    expect(request.model).toBe(provider.model)
    expect(request.temperature).toBe(0.3)
    expect(request.jsonMode).toBe(true)
    expect(request.maxTokens).toBeGreaterThan(0)
    expect(request.signal).toBeUndefined()
    expect(request.messages.map((message) => message.role)).toEqual(['system', 'user'])
    expect(request.messages[0].content).toBe(QUIZ_SYSTEM_PROMPT)

    const payload = inputPayload(request)
    expect(payload.noteId).toBe('nt_math')
    expect(payload.noteTitle).toBe('函数与导数')
    expect(payload.count).toBe(5)
    expect(payload.difficulty).toBe(3)
    const payloadBlocks = payload.blocks as Array<{ id: string; type: string; text: string }>
    expect(payloadBlocks.map((block) => block.id)).toEqual(['b1', 'b2', 'b3', 'b4'])
    expect(payloadBlocks[0].text).toContain('幂函数求导公式')
    expect(payloadBlocks[1].text).toContain('(uv)′=u′v+uv′')
  })

  it('keeps stable instructions before dynamic input and forwards the abort signal', async () => {
    const controller = new AbortController()
    const first = new ScriptedProvider([quizResponse([judgeQuestion()])])
    await generateQuiz(first, makeInput({ count: 1 }), { signal: controller.signal })

    const second = new ScriptedProvider([quizResponse([judgeQuestion()])])
    await generateQuiz(
      second,
      makeInput({
        noteId: 'nt_other',
        noteTitle: '另一篇笔记',
        blocks: [NOTE_BLOCKS[2]],
        count: 1
      })
    )

    const systemA = first.requests[0].messages[0].content
    const systemB = second.requests[0].messages[0].content
    expect(systemA).toBe(QUIZ_SYSTEM_PROMPT)
    expect(systemA).toBe(systemB)
    expect(systemA).not.toContain('nt_math')
    expect(systemA).not.toContain('函数与导数')
    expect(systemA).toContain('只输出一个合法的 json 对象')
    expect(systemA).toContain('不要输出 Markdown 代码块')
    expect(systemA).toContain('sourceBlockIds')
    for (const type of ['single', 'multiple', 'judge', 'fill', 'short']) {
      expect(systemA).toContain(type)
    }

    const userA = first.requests[0].messages[1].content
    const userB = second.requests[0].messages[1].content
    const cutA = userA.lastIndexOf('<input-json>')
    const cutB = userB.lastIndexOf('<input-json>')
    expect(cutA).toBeGreaterThan(0)
    expect(userA.slice(0, cutA)).toBe(userB.slice(0, cutB))
    expect(userA).not.toBe(userB)

    expect(first.requests[0].signal).toBe(controller.signal)
    expect(inputPayload(first.requests[0]).count).toBe(1)
    expect(inputPayload(second.requests[0]).noteTitle).toBe('另一篇笔记')
    const secondBlocks = inputPayload(second.requests[0]).blocks as Array<{ id: string }>
    expect(secondBlocks.map((block) => block.id)).toEqual(['b3'])
  })

  it('accepts JSON wrapped in Markdown code fences and surrounding prose', async () => {
    const provider = new ScriptedProvider([
      '```json\n' + quizResponse([judgeQuestion()]) + '\n```',
      '这是结果：\n```json\n' + quizResponse([judgeQuestion()]) + '\n```\n希望有帮助。'
    ])

    const fenced = await generateQuiz(provider, makeInput({ count: 1 }))
    const prose = await generateQuiz(provider, makeInput({ count: 1 }))

    for (const outcome of [fenced, prose]) {
      expect(outcome.attempts).toBe(1)
      expect(outcome.warnings).toEqual([])
      expect(outcome.quiz.questions).toHaveLength(1)
      expect(outcome.quiz.questions[0].id).toBe('q_judge')
    }
    expect(provider.requests).toHaveLength(2)
  })

  it('normalizes model answer formats (letters, strings, boolean-ish judge, fill arrays)', async () => {
    const provider = new ScriptedProvider([
      quizResponse([
        singleQuestion({ id: 'n_single', options: ['2x', 'x', 'x^2'], answer: 'A' }),
        multipleQuestion({ id: 'n_multiple', options: ['2x', 'x', 'x^2'], answer: 'A, B' }),
        judgeQuestion({ id: 'n_judge_true', answer: '正确' }),
        judgeQuestion({ id: 'n_judge_false', answer: '×' }),
        fillQuestion({ id: 'n_fill', answer: ['甲', '乙'] })
      ])
    ])
    const result = await generateQuiz(provider, makeInput({ count: 5 }))
    const byId = new Map(result.quiz.questions.map((question) => [question.id, question]))

    expect(byId.get('n_single')?.answer).toBe('2x')
    expect(byId.get('n_multiple')?.answer).toBe('2x, x')
    expect(byId.get('n_judge_true')?.answer).toBe('true')
    expect(byId.get('n_judge_false')?.answer).toBe('false')
    expect(byId.get('n_fill')?.answer).toBe('甲 | 乙')
    expect(result.warnings).toEqual([])
  })

  it('retries after malformed JSON and appends a correction message', async () => {
    const provider = new ScriptedProvider(['这不是 json', quizResponse([judgeQuestion()])])
    const result = await generateQuiz(provider, makeInput({ count: 1 }))

    expect(result.attempts).toBe(2)
    expect(provider.requests).toHaveLength(2)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('json')
    expect(result.quiz.questions).toHaveLength(1)

    const followUp = provider.requests[1].messages
    expect(followUp).toHaveLength(4)
    expect(followUp[2]).toEqual({ role: 'assistant', content: '这不是 json' })
    expect(followUp[3].role).toBe('user')
    expect(followUp[3].content).toContain('上一次输出不是有效的 json')
    expect(followUp[3].content).toContain('请只输出一个')
  })

  it('retries SCHEMA failures with a correction message', async () => {
    const provider = new ScriptedProvider([
      quizResponse([judgeQuestion({ answer: '也许' })]),
      quizResponse([]),
      quizResponse([judgeQuestion()])
    ])
    const result = await generateQuiz(provider, makeInput({ count: 1 }))

    expect(result.attempts).toBe(3)
    expect(provider.requests).toHaveLength(3)
    expect(result.warnings).toHaveLength(2)
    for (const warning of result.warnings) expect(warning).toContain('schema')

    const firstRetry = provider.requests[1].messages
    expect(firstRetry).toHaveLength(4)
    expect(firstRetry[3].role).toBe('user')
    expect(firstRetry[3].content).toContain('questions.0.answer')

    const secondRetry = provider.requests[2].messages
    expect(secondRetry).toHaveLength(6)
    expect(secondRetry[5].role).toBe('user')
    expect(secondRetry[5].content).toContain('questions')

    // single/multiple questions without at least two options are SCHEMA failures.
    for (const badQuestion of [
      singleQuestion({ options: ['2x'] }),
      multipleQuestion({ options: ['2x'] })
    ]) {
      const optionsProvider = new ScriptedProvider([
        quizResponse([badQuestion]),
        quizResponse([judgeQuestion()])
      ])
      const optionsResult = await generateQuiz(optionsProvider, makeInput({ count: 1 }))
      expect(optionsResult.attempts).toBe(2)
      expect(optionsResult.warnings).toHaveLength(1)
      expect(lastMessage(optionsProvider.requests[1]).content).toContain('options')
    }
  })

  it('rejects questions with missing or wholly invalid sourceBlockIds as SCHEMA after retries', async () => {
    for (const sourceBlockIds of [undefined, ['ghost', 'missing']]) {
      const bad = quizResponse([judgeQuestion({ sourceBlockIds })])
      const provider = new ScriptedProvider([bad, bad, bad, bad])
      const error = await expectProviderError(
        generateQuiz(provider, makeInput({ count: 1 })),
        'SCHEMA'
      )
      expect(provider.requests).toHaveLength(3)
      expect(error.message).toContain('sourceBlockIds')
    }
  })

  it('drops invalid source refs and keeps valid ones with a warning', async () => {
    const provider = new ScriptedProvider([
      quizResponse([
        judgeQuestion({ id: 'q_a', sourceBlockIds: ['b1', 'ghost', 'b1', 'missing'] }),
        judgeQuestion({ id: 'q_b', sourceBlockIds: 'b4' })
      ])
    ])
    const result = await generateQuiz(provider, makeInput({ count: 2 }))

    expect(result.attempts).toBe(1)
    expect(result.quiz.questions.map((question) => question.id)).toEqual(['q_a', 'q_b'])
    expect(result.quiz.questions[0].sourceBlockIds).toEqual(['b1'])
    expect(result.quiz.questions[1].sourceBlockIds).toEqual(['b4'])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('ghost')
    expect(result.warnings[0]).toContain('missing')
  })

  it('generates unique question ids when they are missing or duplicated', async () => {
    const provider = new ScriptedProvider([
      quizResponse([
        judgeQuestion({ id: 'q_keep' }),
        judgeQuestion({ id: 'q_keep' }),
        judgeQuestion({ id: undefined }),
        judgeQuestion({ id: '   ' })
      ])
    ])
    const result = await generateQuiz(provider, makeInput({ count: 4 }))
    const ids = result.quiz.questions.map((question) => question.id)

    expect(ids[0]).toBe('q_keep')
    expect(new Set(ids).size).toBe(4)
    for (const id of ids) expect(id.length).toBeGreaterThan(0)
    expect(result.attempts).toBe(1)
    expect(result.warnings).toEqual([])
  })

  it('clamps count to 1..20 and defaults it to 5', async () => {
    const cases: Array<[number | undefined, number]> = [
      [undefined, 5],
      [0, 1],
      [-3, 1],
      [2.9, 2],
      [1, 1],
      [20, 20],
      [20.9, 20],
      [100, 20]
    ]
    for (const [requested, expected] of cases) {
      const provider = new ScriptedProvider([quizResponse([judgeQuestion()])])
      const result = await generateQuiz(provider, makeInput({ count: requested }))
      expect(result.quiz.questions).toHaveLength(1)
      const payload = inputPayload(provider.requests[0])
      expect(payload.count).toBe(expected)
      expect(payload.difficulty).toBe(3)
      expect(provider.requests[0].maxTokens).toBeGreaterThan(0)
    }
  })

  it('rejects input with no text blocks as INVALID_REQUEST without calling the provider', async () => {
    const provider = new ScriptedProvider([])
    const blocks: QuizInput['blocks'] = [
      { id: 'b_div', type: 'divider', data: {} },
      { id: 'b_blank', type: 'paragraph', data: { text: '   \n\t ' } },
      { id: 'b_img', type: 'image', data: { assetPath: 'assets/originals/a.png' } }
    ]

    await expectProviderError(
      generateQuiz(provider, makeInput({ blocks })),
      'INVALID_REQUEST'
    )
    await expectProviderError(
      generateQuiz(provider, makeInput({ blocks: [] })),
      'INVALID_REQUEST'
    )
    expect(provider.requests).toHaveLength(0)
  })

  it('throws INVALID_JSON after exhausting retries and respects maxRetries: 0', async () => {
    const provider = new ScriptedProvider(['oops', 'oops', 'oops', 'oops'])
    await expectProviderError(
      generateQuiz(provider, makeInput({ count: 1 })),
      'INVALID_JSON'
    )
    expect(provider.requests).toHaveLength(3)

    const immediate = new ScriptedProvider(['oops', quizResponse([judgeQuestion()])])
    await expectProviderError(
      generateQuiz(immediate, makeInput({ count: 1 }), { maxRetries: 0 }),
      'INVALID_JSON'
    )
    expect(immediate.requests).toHaveLength(1)
  })

  it('does not retry auth, transport or rate-limit errors', async () => {
    for (const code of ['AUTH', 'NETWORK', 'TIMEOUT', 'SERVER', 'RATE_LIMIT'] as const) {
      const provider = new ScriptedProvider([
        new ProviderError(code, 'boom'),
        quizResponse([judgeQuestion()])
      ])
      const error = await expectProviderError(
        generateQuiz(provider, makeInput({ count: 1 })),
        code
      )
      expect(error.message).toBe('boom')
      expect(provider.requests).toHaveLength(1)
    }

    const generic = new ScriptedProvider([
      new Error('socket hang up'),
      quizResponse([judgeQuestion()])
    ])
    const wrapped = await expectProviderError(
      generateQuiz(generic, makeInput({ count: 1 })),
      'UNKNOWN'
    )
    expect(wrapped.message).toContain('socket hang up')
    expect(generic.requests).toHaveLength(1)
  })
})

describe('multi-source quiz generation', () => {
  type QuizBlock = NonNullable<QuizInput['blocks']>[number]

  const ALGEBRA_BLOCKS: QuizBlock[] = [
    {
      id: 'a1',
      type: 'paragraph',
      data: {
        text: '一元二次方程 ax^2+bx+c=0 的求根公式为 x=(-b±√(b²-4ac))/(2a)。'
      }
    },
    { id: 'a2', type: 'formula', data: { latex: 'x=(-b±√(b²-4ac))/(2a)' } }
  ]
  const PHYSICS_BLOCKS: QuizBlock[] = [
    {
      id: 'p1',
      type: 'paragraph',
      data: { text: '牛顿第二定律：物体加速度与合外力成正比，与质量成反比，F=ma。' }
    },
    {
      id: 'p2',
      type: 'list',
      data: {
        items: ['惯性：物体保持原有运动状态的性质。', '力是改变运动状态的原因。'],
        ordered: false
      }
    }
  ]

  function multiSource(): QuizSource[] {
    return [
      { noteId: 'nt_algebra', noteTitle: '一元二次方程', blocks: ALGEBRA_BLOCKS },
      { noteId: 'nt_physics', noteTitle: '牛顿运动定律', blocks: PHYSICS_BLOCKS }
    ]
  }

  it('builds a prompt containing every source while keeping the system prefix stable', () => {
    const messages = buildQuizMessages({ sources: multiSource(), count: 3, difficulty: 2 })

    expect(messages.map((message) => message.role)).toEqual(['system', 'user'])
    expect(messages[0].content).toBe(QUIZ_SYSTEM_PROMPT)
    expect(messages[0].content).not.toContain('nt_algebra')
    expect(messages[0].content).not.toContain('nt_physics')

    const payload = payloadFromMessages(messages)
    expect(payload.noteId).toBe('nt_algebra')
    expect(payload.noteTitle).toBe(QUIZ_MULTI_SOURCE_TITLE)
    expect(payload.sources).toEqual([
      { noteId: 'nt_algebra', noteTitle: '一元二次方程' },
      { noteId: 'nt_physics', noteTitle: '牛顿运动定律' }
    ])
    expect(payload.count).toBe(3)
    expect(payload.difficulty).toBe(2)
    const blocks = payload.blocks as Array<{ id: string; type: string; text: string }>
    expect(blocks.map((block) => block.id)).toEqual(['a1', 'a2', 'p1', 'p2'])
    expect(blocks[0].text).toContain('求根公式')
    expect(blocks[2].text).toContain('牛顿第二定律')

    // Source identity is in the dynamic <input-json> payload, not the stable prefix.
    expect(messages[1].content).toContain('nt_algebra')
    expect(messages[1].content).toContain('nt_physics')
    expect(messages[1].content).toContain('一元二次方程')
    expect(messages[1].content).toContain('牛顿运动定律')
  })

  it('derives question.sourceNoteIds from cited blocks across sources', async () => {
    const provider = new ScriptedProvider([
      quizResponse([
        judgeQuestion({
          id: 'q_both',
          stem: '跨来源综合题：同时引用代数与物理内容。',
          answer: true,
          sourceBlockIds: ['a1', 'p1', 'a2', 'p1']
        }),
        judgeQuestion({
          id: 'q_physics',
          stem: '物理题：惯性是什么？',
          answer: true,
          sourceBlockIds: ['p2']
        })
      ])
    ])

    const result = await generateQuiz(provider, { sources: multiSource(), count: 2 })

    expect(result.attempts).toBe(1)
    expect(result.warnings).toEqual([])
    expect(result.quiz.noteId).toBe('nt_algebra')
    expect(result.quiz.noteTitle).toBe(QUIZ_MULTI_SOURCE_TITLE)
    expect(result.quiz.sources).toEqual([
      { noteId: 'nt_algebra', noteTitle: '一元二次方程' },
      { noteId: 'nt_physics', noteTitle: '牛顿运动定律' }
    ])
    expect(result.quiz.questions).toHaveLength(2)

    const [both, physics] = result.quiz.questions
    expect(both.sourceBlockIds).toEqual(['a1', 'p1', 'a2'])
    expect(both.sourceNoteIds).toEqual(['nt_algebra', 'nt_physics'])
    expect(physics.sourceNoteIds).toEqual(['nt_physics'])
  })

  it('skips later duplicate block ids with a warning and keeps the first source mapping', async () => {
    const sources: QuizSource[] = [
      {
        noteId: 'nt_first',
        noteTitle: '第一篇',
        blocks: [
          { id: 'dup', type: 'paragraph', data: { text: '第一篇内容：光合作用把光能转化为化学能。' } }
        ]
      },
      {
        noteId: 'nt_second',
        noteTitle: '第二篇',
        blocks: [
          { id: 'dup', type: 'paragraph', data: { text: '第二篇内容：细胞呼吸释放能量。' } },
          { id: 'ok', type: 'paragraph', data: { text: '第二篇内容：蒸腾作用促进水分运输。' } }
        ]
      }
    ]
    const provider = new ScriptedProvider([
      quizResponse([judgeQuestion({ id: 'q_dup', sourceBlockIds: ['dup'] })])
    ])

    const result = await generateQuiz(provider, { sources, count: 1 })

    const payload = inputPayload(provider.requests[0])
    const blocks = payload.blocks as Array<{ id: string; text: string }>
    expect(blocks.map((block) => block.id)).toEqual(['dup', 'ok'])
    expect(blocks[0].text).toContain('光合作用')
    expect(blocks[0].text).not.toContain('细胞呼吸')

    expect(result.attempts).toBe(1)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('重复')
    expect(result.warnings[0]).toContain('dup')
    expect(result.quiz.questions[0].sourceBlockIds).toEqual(['dup'])
    expect(result.quiz.questions[0].sourceNoteIds).toEqual(['nt_first'])
    // Every requested source is still recorded for traceability/UI.
    expect(result.quiz.sources).toEqual([
      { noteId: 'nt_first', noteTitle: '第一篇' },
      { noteId: 'nt_second', noteTitle: '第二篇' }
    ])
  })

  it('keeps single-source semantics for both legacy and explicit sources input', async () => {
    const legacyProvider = new ScriptedProvider([quizResponse([judgeQuestion()])])
    const legacy = await generateQuiz(legacyProvider, makeInput({ count: 1 }))

    expect(legacy.quiz.noteId).toBe('nt_math')
    expect(legacy.quiz.noteTitle).toBe('函数与导数')
    expect(legacy.quiz.sources).toEqual([{ noteId: 'nt_math', noteTitle: '函数与导数' }])
    expect(legacy.quiz.questions[0].sourceNoteIds).toEqual(['nt_math'])
    const legacyPayload = inputPayload(legacyProvider.requests[0])
    expect(legacyPayload.noteId).toBe('nt_math')
    expect(legacyPayload.noteTitle).toBe('函数与导数')
    expect(legacyPayload.sources).toEqual([{ noteId: 'nt_math', noteTitle: '函数与导数' }])

    const explicitProvider = new ScriptedProvider([quizResponse([judgeQuestion()])])
    const explicit = await generateQuiz(explicitProvider, {
      sources: [{ noteId: 'nt_math', noteTitle: '函数与导数', blocks: NOTE_BLOCKS }],
      count: 1
    })

    expect(explicit.quiz.noteId).toBe('nt_math')
    expect(explicit.quiz.noteTitle).toBe('函数与导数')
    expect(explicit.quiz.sources).toHaveLength(1)
    expect(explicit.quiz.questions[0].sourceNoteIds).toEqual(['nt_math'])
  })

  it('applies one shared character cap across sources and reports truncation warnings', async () => {
    const longText = (seed: string): string => `${seed}${'学'.repeat(5_000)}`
    const sources: QuizSource[] = [
      {
        noteId: 'nt_a',
        noteTitle: '甲',
        blocks: [{ id: 'a1', type: 'paragraph', data: { text: longText('甲') } }]
      },
      {
        noteId: 'nt_b',
        noteTitle: '乙',
        blocks: [
          { id: 'b1', type: 'paragraph', data: { text: longText('乙') } },
          { id: 'b2', type: 'paragraph', data: { text: longText('丙') } },
          { id: 'b3', type: 'paragraph', data: { text: longText('丁') } }
        ]
      }
    ]
    const provider = new ScriptedProvider([
      quizResponse([
        judgeQuestion({ id: 'q_a', sourceBlockIds: ['a1'] }),
        judgeQuestion({ id: 'q_b', sourceBlockIds: ['b1'] })
      ])
    ])

    const result = await generateQuiz(provider, { sources, count: 2 })

    const payload = inputPayload(provider.requests[0])
    const blocks = payload.blocks as Array<{ id: string; text: string }>
    const totalChars = blocks.reduce((sum, block) => sum + block.text.length, 0)
    expect(totalChars).toBeLessThanOrEqual(MAX_TOTAL_TEXT_CHARS + 3)
    for (const block of blocks) {
      expect(block.text.length).toBeLessThanOrEqual(MAX_BLOCK_TEXT_CHARS + 1)
    }
    expect(blocks.map((block) => block.id)).not.toContain('b3')
    expect(result.attempts).toBe(1)
    expect(result.warnings.some((warning) => warning.includes('截断'))).toBe(true)
    expect(result.warnings.some((warning) => warning.includes('未纳入'))).toBe(true)
    expect(result.warnings.some((warning) => warning.includes('重复'))).toBe(false)
    expect(result.quiz.questions.map((question) => question.sourceNoteIds)).toEqual([
      ['nt_a'],
      ['nt_b']
    ])
  })
})

describe('gradeQuiz', () => {
  it('grades single, judge and fill answers with normalization and fill alternatives', () => {
    const questions: QuizQuestion[] = [
      {
        id: 's1',
        type: 'single',
        stem: '美国的首都？',
        options: ['New York', 'Washington'],
        answer: 'New York',
        explanation: '首都是 Washington。',
        sourceBlockIds: ['b1']
      },
      {
        id: 's2',
        type: 'single',
        stem: '2X 的小写形式？',
        options: ['2X', '2Y'],
        answer: '2X',
        sourceBlockIds: ['b1']
      },
      {
        id: 'j1',
        type: 'judge',
        stem: '判断一',
        answer: 'true',
        explanation: '正确。',
        sourceBlockIds: ['b1']
      },
      { id: 'j2', type: 'judge', stem: '判断二', answer: 'false', sourceBlockIds: ['b1'] },
      {
        id: 'f1',
        type: 'fill',
        stem: '填空一',
        answer: '光合作用 | photosynthesis',
        sourceBlockIds: ['b1']
      },
      { id: 'f2', type: 'fill', stem: '填空二', answer: '甲；乙', sourceBlockIds: ['b1'] },
      { id: 'f3', type: 'fill', stem: '填空三', answer: '甲 | 乙', sourceBlockIds: ['b1'] }
    ]

    const grade = gradeQuiz(questions, {
      s1: '  new   york ',
      s2: '2x',
      j1: '正确',
      j2: ' 错 ',
      f1: ' PHOTOSYNTHESIS ',
      f2: '乙',
      f3: '丙'
    })

    expect(grade.total).toBe(7)
    expect(grade.autoGraded).toBe(7)
    expect(grade.correct).toBe(6)
    expect(grade.score).toBe(86)
    expect(grade.details.map((detail) => detail.correct)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      false
    ])
    for (const detail of grade.details) expect(detail.needsManual).toBe(false)
    expect(grade.details[0].userAnswer).toBe('  new   york ')
    expect(grade.details[0].expected).toBe('New York')
    expect(grade.details[0].explanation).toBe('首都是 Washington。')
  })

  it('grades multiple answers as unordered sets from arrays or comma/Chinese-comma strings', () => {
    const base = {
      type: 'multiple' as const,
      stem: '多选题',
      options: ['A', 'B', 'C', 'D'],
      sourceBlockIds: ['b1']
    }
    const questions: QuizQuestion[] = [
      { ...base, id: 'm1', answer: 'A, C', explanation: '选 A 和 C。' },
      { ...base, id: 'm2', answer: 'A | C' },
      { ...base, id: 'm3', answer: 'A, C' },
      { ...base, id: 'm4', answer: 'A, C' }
    ]
    const answers: Record<string, QuizAnswer> = {
      m1: ['c', 'A'],
      m2: ' A ， C ',
      m3: ['a'],
      m4: ['a', 'b', 'c']
    }

    const grade = gradeQuiz(questions, answers)

    expect(grade.total).toBe(4)
    expect(grade.autoGraded).toBe(4)
    expect(grade.correct).toBe(2)
    expect(grade.score).toBe(50)
    expect(grade.details.map((detail) => detail.correct)).toEqual([true, true, false, false])
    expect(grade.details[0].userAnswer).toEqual(['c', 'A'])
    expect(grade.details[0].expected).toBe('A, C')
    expect(grade.details[0].explanation).toBe('选 A 和 C。')
  })

  it('never auto-scores short questions', () => {
    const questions: QuizQuestion[] = [
      {
        id: 's1',
        type: 'short',
        stem: '简述题一',
        answer: '参考答案',
        explanation: '按要点给分。',
        sourceBlockIds: ['b1']
      },
      { id: 's2', type: 'short', stem: '简述题二', answer: '另一答案', sourceBlockIds: ['b1'] },
      gradeSingle('g1'),
      gradeSingle('g2')
    ]

    const grade = gradeQuiz(questions, { s1: '我的回答', g1: 'A', g2: 'B' })

    expect(grade.total).toBe(4)
    expect(grade.autoGraded).toBe(2)
    expect(grade.correct).toBe(1)
    expect(grade.score).toBe(50)

    const [s1, s2, g1, g2] = grade.details
    expect(s1).toEqual({
      questionId: 's1',
      correct: null,
      userAnswer: '我的回答',
      expected: '参考答案',
      explanation: '按要点给分。',
      needsManual: true
    })
    expect(s2.correct).toBeNull()
    expect(s2.needsManual).toBe(true)
    expect(s2.userAnswer).toBeUndefined()
    expect('explanation' in s2).toBe(false)
    expect(g1.correct).toBe(true)
    expect(g2.correct).toBe(false)
    expect(g1.needsManual).toBe(false)
  })

  it('returns zero score when nothing is auto-graded', () => {
    const shortQuestions: QuizQuestion[] = [
      { id: 's1', type: 'short', stem: '一', answer: '参考答案', sourceBlockIds: ['b1'] },
      { id: 's2', type: 'short', stem: '二', answer: '另一答案', sourceBlockIds: ['b1'] }
    ]

    const grade = gradeQuiz(shortQuestions, { s1: 'x' })
    expect(grade.total).toBe(2)
    expect(grade.autoGraded).toBe(0)
    expect(grade.correct).toBe(0)
    expect(grade.score).toBe(0)
    expect(grade.details.every((detail) => detail.needsManual && detail.correct === null)).toBe(
      true
    )

    expect(gradeQuiz([], {})).toEqual({
      total: 0,
      autoGraded: 0,
      correct: 0,
      score: 0,
      details: []
    })
  })

  it('marks missing answers incorrect and ignores unknown answer keys', () => {
    const questions: QuizQuestion[] = [
      {
        id: 'q1',
        type: 'single',
        stem: '单选',
        options: ['A', 'B'],
        answer: 'A',
        sourceBlockIds: ['b1']
      },
      {
        id: 'q2',
        type: 'multiple',
        stem: '多选',
        options: ['A', 'B'],
        answer: 'A, B',
        sourceBlockIds: ['b1']
      },
      { id: 'q3', type: 'judge', stem: '判断', answer: 'true', sourceBlockIds: ['b1'] },
      { id: 'q4', type: 'fill', stem: '填空', answer: '甲', sourceBlockIds: ['b1'] }
    ]

    const grade = gradeQuiz(questions, { unrelated: 'A' })

    expect(grade.total).toBe(4)
    expect(grade.autoGraded).toBe(4)
    expect(grade.correct).toBe(0)
    expect(grade.score).toBe(0)
    for (const detail of grade.details) {
      expect(detail.correct).toBe(false)
      expect(detail.needsManual).toBe(false)
      expect(detail.userAnswer).toBeUndefined()
      expect(detail.expected).toBe(questions.find((q) => q.id === detail.questionId)?.answer)
    }
  })

  it('rounds scores to the nearest integer', () => {
    const questions = [gradeSingle('q1'), gradeSingle('q2'), gradeSingle('q3')]

    const twoOfThree = gradeQuiz(questions, { q1: 'A', q2: 'a', q3: 'B' })
    expect(twoOfThree.correct).toBe(2)
    expect(twoOfThree.autoGraded).toBe(3)
    expect(twoOfThree.score).toBe(67)

    const oneOfThree = gradeQuiz(questions, { q1: 'A', q2: 'B', q3: 'B' })
    expect(oneOfThree.correct).toBe(1)
    expect(oneOfThree.score).toBe(33)
  })

  it('is deterministic and does not mutate its inputs', () => {
    const questions: QuizQuestion[] = [
      gradeSingle('q1'),
      {
        id: 'q2',
        type: 'multiple',
        stem: '多选',
        options: ['A', 'B', 'C'],
        answer: 'A, C',
        explanation: '选 A 和 C。',
        sourceBlockIds: ['b1']
      },
      { id: 'q3', type: 'short', stem: '简答', answer: '参考答案', sourceBlockIds: ['b1'] }
    ]
    const answers: Record<string, QuizAnswer> = {
      q1: 'A',
      q2: ['C', 'A'],
      q3: '我的回答'
    }
    const questionsBefore: unknown = JSON.parse(JSON.stringify(questions))
    const answersBefore: unknown = JSON.parse(JSON.stringify(answers))

    const first = gradeQuiz(questions, answers)
    const second = gradeQuiz(questions, answers)

    expect(second).toEqual(first)
    expect(first.score).toBe(100)
    expect(first.autoGraded).toBe(2)
    expect(first.correct).toBe(2)
    expect(first.details.map((detail) => detail.questionId)).toEqual(['q1', 'q2', 'q3'])
    expect(Array.isArray(first.details[1].userAnswer)).toBe(true)
    expect(JSON.parse(JSON.stringify(questions))).toEqual(questionsBefore)
    expect(JSON.parse(JSON.stringify(answers))).toEqual(answersBefore)
  })
})
