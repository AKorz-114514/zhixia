import { describe, expect, it } from 'vitest'
import {
  summarizeVerification,
  verifyNote,
  type VerifyInput
} from '../src/core/verify'
import {
  ProviderError,
  type ChatRequest,
  type ChatResponse,
  type ProviderAdapter,
  type ProviderUsage
} from '../src/core/ai/types'

const USAGE: ProviderUsage = { promptTokens: 11, completionTokens: 7, totalTokens: 18 }

type ScriptStep =
  | string
  | Error
  | { content: string; usage?: ProviderUsage }

/** Small scripted ProviderAdapter: no network, records every request. */
class ScriptedProvider implements ProviderAdapter {
  readonly id = 'scripted'
  readonly label = 'Scripted Provider'
  readonly model = 'scripted-model'
  readonly capabilities = { json: true, vision: false }
  readonly requests: ChatRequest[] = []

  constructor(private readonly script: ScriptStep[]) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.requests.push(req)
    const next = this.script.shift()
    if (next === undefined) throw new Error('ScriptedProvider: script exhausted')
    if (next instanceof Error) throw next
    if (typeof next === 'string') {
      return { content: next, usage: { ...USAGE }, model: this.model, finishReason: 'stop' }
    }
    return {
      content: next.content,
      usage: { ...(next.usage ?? USAGE) },
      model: this.model,
      finishReason: 'stop'
    }
  }
}

const WATER_BLOCK = {
  id: 'b1',
  type: 'paragraph' as const,
  data: { text: '水在标准大气压下的沸点是 100 摄氏度。' }
}

const EARTH_BLOCK = {
  id: 'b2',
  type: 'paragraph' as const,
  data: { text: '地球是太阳系中距离太阳第三近的行星。' }
}

const LIST_BLOCK = {
  id: 'b3',
  type: 'list' as const,
  data: { items: ['光合作用发生在叶绿体中。', '呼吸作用发生在线粒体中。'] }
}

const INPUT: VerifyInput = {
  noteId: 'note_1',
  noteTitle: '科学笔记',
  blocks: [
    WATER_BLOCK,
    EARTH_BLOCK,
    LIST_BLOCK,
    { id: 'b4', type: 'divider', data: {} },
    { id: 'b5', type: 'paragraph', data: { text: '   ' } }
  ]
}

interface TestClaim {
  id: string
  statement: string
  status: string
  confidence: number
  evidence: Array<{ blockId: string; quote: string }>
  rationale?: string
  suggestedFix?: string
}

function makeClaim(overrides: Partial<TestClaim> = {}): TestClaim {
  return {
    id: 'c1',
    statement: '水在标准大气压下的沸点是 100 摄氏度。',
    status: 'supported',
    confidence: 0.9,
    evidence: [{ blockId: 'b1', quote: '水在标准大气压下的沸点是 100 摄氏度。' }],
    ...overrides
  }
}

function claimsJson(claims: unknown[]): string {
  return JSON.stringify({ claims })
}

function parsePromptPayload(request: ChatRequest): {
  noteId: string
  noteTitle: string
  blocks: Array<{ id: string; type: string; text: string }>
} {
  const userContent = request.messages[1].content
  const match = /<input-json>([\s\S]*?)<\/input-json>/.exec(userContent)
  if (!match) throw new Error('missing <input-json> envelope')
  return JSON.parse(match[1]) as {
    noteId: string
    noteTitle: string
    blocks: Array<{ id: string; type: string; text: string }>
  }
}

describe('verifyNote: grounded verification', () => {
  it('accepts grounded claims with evidence and sends only textual blocks to the model', async () => {
    const provider = new ScriptedProvider([
      claimsJson([
        makeClaim(),
        makeClaim({
          id: 'c2',
          statement: '地球是太阳系中距离太阳最近的行星。',
          status: 'contradicted',
          confidence: 0.8,
          evidence: [{ blockId: 'b2', quote: '地球是太阳系中距离太阳第三近的行星。' }],
          suggestedFix: '把「最近」改为「第三近」。'
        }),
        makeClaim({
          id: 'c3',
          statement: '呼吸作用只发生在细胞核中。',
          status: 'uncertain',
          confidence: 0.35,
          evidence: [],
          rationale: '笔记只说明呼吸作用发生在线粒体中。'
        })
      ])
    ])

    const result = await verifyNote(provider, INPUT)

    expect(result.attempts).toBe(1)
    expect(result.usage).toEqual(USAGE)
    expect(result.warnings).toEqual([])
    expect(result.claims).toHaveLength(3)
    expect(result.claims[0]).toMatchObject({
      id: 'c1',
      statement: '水在标准大气压下的沸点是 100 摄氏度。',
      status: 'supported',
      confidence: 0.9,
      evidence: [{ blockId: 'b1', quote: '水在标准大气压下的沸点是 100 摄氏度。' }]
    })
    expect(result.claims[1]).toMatchObject({
      id: 'c2',
      status: 'contradicted',
      confidence: 0.8,
      evidence: [{ blockId: 'b2', quote: '地球是太阳系中距离太阳第三近的行星。' }],
      suggestedFix: '把「最近」改为「第三近」。'
    })
    expect(result.claims[2]).toMatchObject({
      id: 'c3',
      status: 'uncertain',
      confidence: 0.35,
      evidence: [],
      rationale: '笔记只说明呼吸作用发生在线粒体中。'
    })
    // suggestedFix is only returned as a suggestion; never auto-applied anywhere.
    expect(result.claims[1].evidence[0].blockId).toBe('b2')

    expect(provider.requests).toHaveLength(1)
    const request = provider.requests[0]
    expect(request.model).toBe('scripted-model')
    expect(request.jsonMode).toBe(true)
    expect(request.messages[0].role).toBe('system')
    expect(request.messages[0].content).toContain('证据')
    expect(request.messages[0].content).toContain('json')
    // The system prompt is stable and must not embed the note's text.
    expect(request.messages[0].content).not.toContain('水在标准大气压')
    expect(request.messages[1].role).toBe('user')

    const payload = parsePromptPayload(request)
    expect(payload.noteId).toBe('note_1')
    expect(payload.noteTitle).toBe('科学笔记')
    // Divider and whitespace-only paragraph are ignored.
    expect(payload.blocks.map((block) => block.id)).toEqual(['b1', 'b2', 'b3'])
    expect(payload.blocks[2].text).toContain('光合作用发生在叶绿体中。')
    expect(payload.blocks[2].text).toContain('呼吸作用发生在线粒体中。')
  })

  it('accepts an evidence quote when only the amount of whitespace differs', async () => {
    const blocks: VerifyInput['blocks'] = [
      { id: 'w1', type: 'paragraph', data: { text: '水的沸点在标准大气压 下是 100    摄氏度。' } }
    ]
    const provider = new ScriptedProvider([
      claimsJson([
        makeClaim({
          statement: '水的沸点是 100 摄氏度。',
          evidence: [{ blockId: 'w1', quote: '水的沸点在标准大气压 下是 100 摄氏度。' }]
        })
      ])
    ])

    const result = await verifyNote(provider, { noteId: 'note_w', noteTitle: '水', blocks })

    expect(result.claims).toHaveLength(1)
    expect(result.claims[0].status).toBe('supported')
    expect(result.claims[0].evidence).toHaveLength(1)
    expect(result.warnings).toEqual([])
  })

  it('accepts JSON wrapped in Markdown code fences without retrying', async () => {
    const provider = new ScriptedProvider(['```json\n' + claimsJson([makeClaim()]) + '\n```'])

    const result = await verifyNote(provider, INPUT)

    expect(result.attempts).toBe(1)
    expect(result.claims).toHaveLength(1)
    expect(result.claims[0].status).toBe('supported')
  })

  it('returns no claims when the model reports nothing factually checkable', async () => {
    const provider = new ScriptedProvider([claimsJson([])])

    const result = await verifyNote(provider, INPUT)

    expect(result.attempts).toBe(1)
    expect(result.claims).toEqual([])
    expect(result.warnings).toEqual([])
  })
})

describe('verifyNote: local evidence validation', () => {
  it('drops hallucinated quotes and unknown block ids, then downgrades ungrounded verdicts', async () => {
    const provider = new ScriptedProvider([
      claimsJson([
        makeClaim({
          id: 'c1',
          evidence: [
            { blockId: 'b1', quote: '水在标准大气压下的沸点是 50 摄氏度。' },
            { blockId: 'b_missing', quote: '水在标准大气压下的沸点是 100 摄氏度。' }
          ]
        }),
        makeClaim({
          id: 'c2',
          statement: '地球是太阳系中距离太阳第三近的行星。',
          status: 'contradicted',
          evidence: [
            { blockId: 'b2', quote: '地球是太阳系中距离太阳第三近的行星。' },
            { blockId: 'b2', quote: '地球是太阳系中最大的行星。' }
          ]
        })
      ])
    ])

    const result = await verifyNote(provider, INPUT)

    expect(result.attempts).toBe(1)
    // All evidence for c1 was invalid -> no ungrounded verdict survives.
    expect(result.claims[0].status).toBe('uncertain')
    expect(result.claims[0].evidence).toEqual([])
    // c2 keeps the valid evidence and its verdict; the hallucinated quote is dropped.
    expect(result.claims[1].status).toBe('contradicted')
    expect(result.claims[1].evidence).toEqual([
      { blockId: 'b2', quote: '地球是太阳系中距离太阳第三近的行星。' }
    ])

    expect(result.warnings.some((warning) => warning.includes('b1') && warning.includes('证据'))).toBe(true)
    expect(result.warnings.some((warning) => warning.includes('b_missing'))).toBe(true)
    expect(result.warnings.some((warning) => warning.includes('b2') && warning.includes('最大的行星'))).toBe(false)
    expect(result.warnings.some((warning) => warning.includes('降级') && warning.includes('uncertain'))).toBe(true)
  })

  it('downgrades supported and contradicted claims that have no evidence at all', async () => {
    const provider = new ScriptedProvider([
      claimsJson([
        makeClaim({ id: 'c1', status: 'supported', evidence: [] }),
        makeClaim({
          id: 'c2',
          statement: '地球是距离太阳最近的行星。',
          status: 'contradicted',
          evidence: []
        }),
        makeClaim({
          id: 'c3',
          statement: '某个无法判断的断言。',
          status: 'uncertain',
          confidence: 0.2,
          evidence: [],
          rationale: '证据不足。'
        })
      ])
    ])

    const result = await verifyNote(provider, INPUT)

    expect(result.claims.map((claim) => claim.status)).toEqual(['uncertain', 'uncertain', 'uncertain'])
    expect(result.claims[0].evidence).toEqual([])
    expect(result.claims[1].evidence).toEqual([])
    const downgradeWarnings = result.warnings.filter((warning) => warning.includes('降级为 uncertain'))
    expect(downgradeWarnings).toHaveLength(2)
    expect(downgradeWarnings[0]).toContain('supported')
    expect(downgradeWarnings[1]).toContain('contradicted')
    expect(result.warnings.some((warning) => warning.includes('c3'))).toBe(false)
  })

  it('drops empty or whitespace-only quotes and downgrades the claim instead of retrying', async () => {
    const provider = new ScriptedProvider([
      claimsJson([
        makeClaim({
          id: 'c1',
          evidence: [
            { blockId: 'b1', quote: '' },
            { blockId: 'b1', quote: '   ' }
          ]
        })
      ])
    ])

    const result = await verifyNote(provider, INPUT)

    expect(result.attempts).toBe(1)
    expect(result.claims[0].status).toBe('uncertain')
    expect(result.claims[0].evidence).toEqual([])
    expect(result.warnings.filter((warning) => warning.includes('已丢弃该证据'))).toHaveLength(2)
    expect(result.warnings.some((warning) => warning.includes('降级为 uncertain'))).toBe(true)
  })

  it('clamps to 12 claims and makes duplicate claim ids unique', async () => {
    const claims = Array.from({ length: 15 }, (_, index) =>
      makeClaim({
        id: 'dup',
        statement: `可核查断言 ${index + 1}。`,
        status: 'uncertain',
        confidence: 0.5,
        evidence: []
      })
    )
    const provider = new ScriptedProvider([claimsJson(claims)])

    const result = await verifyNote(provider, INPUT)

    expect(result.claims).toHaveLength(12)
    expect(result.claims.map((claim) => claim.statement)).toEqual(
      Array.from({ length: 12 }, (_, index) => `可核查断言 ${index + 1}。`)
    )
    const ids = result.claims.map((claim) => claim.id)
    expect(new Set(ids).size).toBe(12)
    expect(ids[0]).toBe('dup')
    expect(ids[1]).toBe('dup_2')
    expect(result.warnings.some((warning) => warning.includes('15') && warning.includes('12'))).toBe(true)
    expect(result.warnings.some((warning) => warning.includes('重复'))).toBe(true)
  })

  it('clamps and rounds confidence while trimming optional text', async () => {
    const provider = new ScriptedProvider([
      claimsJson([
        makeClaim({ id: 'c1', confidence: 1.7, rationale: '  证据充分。  ' }),
        makeClaim({
          id: 'c2',
          statement: '无法判断的断言。',
          status: 'uncertain',
          confidence: -0.25,
          evidence: [],
          rationale: '   ',
          suggestedFix: '  '
        }),
        makeClaim({
          id: 'c3',
          statement: '另一个无法判断的断言。',
          status: 'uncertain',
          confidence: 0.4567,
          evidence: [],
          suggestedFix: '  补充来源。 '
        })
      ])
    ])

    const result = await verifyNote(provider, INPUT)

    expect(result.claims.map((claim) => claim.confidence)).toEqual([1, 0, 0.46])
    expect(result.claims[0].rationale).toBe('证据充分。')
    expect(result.claims[1]).not.toHaveProperty('rationale')
    expect(result.claims[1]).not.toHaveProperty('suggestedFix')
    expect(result.claims[2].suggestedFix).toBe('补充来源。')
  })

  it('enforces the status enum, statement length, and evidence count via schema', async () => {
    const invalidClaims: TestClaim[] = [
      makeClaim({ status: 'maybe' }),
      makeClaim({ statement: '长'.repeat(501) }),
      makeClaim({
        evidence: Array.from({ length: 6 }, () => ({
          blockId: 'b1',
          quote: '水在标准大气压下的沸点是 100 摄氏度。'
        }))
      })
    ]

    for (const invalidClaim of invalidClaims) {
      const provider = new ScriptedProvider([claimsJson([invalidClaim])])
      await expect(verifyNote(provider, INPUT, { maxRetries: 0 })).rejects.toMatchObject({
        code: 'SCHEMA',
        retryable: true
      })
      expect(provider.requests).toHaveLength(1)
    }
  })
})

describe('verifyNote: retries and error handling', () => {
  it('retries malformed JSON with a concise correction, then succeeds', async () => {
    const provider = new ScriptedProvider(['这不是 json', claimsJson([makeClaim()])])

    const result = await verifyNote(provider, INPUT)

    expect(result.attempts).toBe(2)
    expect(result.claims).toHaveLength(1)
    expect(result.warnings.some((warning) => warning.includes('json') && warning.includes('重试'))).toBe(true)
    expect(provider.requests).toHaveLength(2)

    const firstMessages = provider.requests[0].messages
    const retryMessages = provider.requests[1].messages
    expect(retryMessages.slice(0, firstMessages.length)).toEqual(firstMessages)
    expect(retryMessages.some((message) => message.role === 'assistant' && message.content === '这不是 json')).toBe(true)
    const correction = retryMessages.at(-1)
    expect(correction?.role).toBe('user')
    expect(correction?.content).toContain('json')
    expect(correction?.content).toContain('上一次输出')
  })

  it('retries SCHEMA failures with field-specific correction, then succeeds', async () => {
    const bad = claimsJson([makeClaim({ statement: '   ' })])
    const firstUsage: ProviderUsage = { promptTokens: 5, completionTokens: 2, totalTokens: 7 }
    const secondUsage: ProviderUsage = { promptTokens: 11, completionTokens: 7, totalTokens: 18 }
    const provider = new ScriptedProvider([
      { content: bad, usage: firstUsage },
      { content: claimsJson([makeClaim()]), usage: secondUsage }
    ])

    const result = await verifyNote(provider, INPUT)

    expect(result.attempts).toBe(2)
    expect(result.claims).toHaveLength(1)
    // Consistent with runIngestNormalize: usage is the successful attempt's usage.
    expect(result.usage).toEqual(secondUsage)
    expect(result.warnings.some((warning) => warning.includes('schema') && warning.includes('重试'))).toBe(true)
    expect(provider.requests).toHaveLength(2)

    const retryMessages = provider.requests[1].messages
    expect(retryMessages.slice(0, 2)).toEqual(provider.requests[0].messages)
    expect(retryMessages.some((message) => message.role === 'assistant' && message.content === bad)).toBe(true)
    const correction = retryMessages.at(-1)
    expect(correction?.role).toBe('user')
    expect(correction?.content).toContain('claims.0.statement')
    expect(correction?.content).toContain('schema')
  })

  it('throws INVALID_JSON after the retry budget is exhausted', async () => {
    const provider = new ScriptedProvider(['bad', 'still bad', '{broken'])
    await expect(verifyNote(provider, INPUT)).rejects.toMatchObject({
      code: 'INVALID_JSON',
      retryable: true
    })
    expect(provider.requests).toHaveLength(3)

    const zeroRetryProvider = new ScriptedProvider(['bad', claimsJson([makeClaim()])])
    await expect(verifyNote(zeroRetryProvider, INPUT, { maxRetries: 0 })).rejects.toMatchObject({
      code: 'INVALID_JSON'
    })
    expect(zeroRetryProvider.requests).toHaveLength(1)
  })

  it('throws SCHEMA after the retry budget is exhausted', async () => {
    const bad = claimsJson([makeClaim({ status: 'maybe' })])
    const provider = new ScriptedProvider([bad, bad, bad, bad])

    await expect(verifyNote(provider, INPUT, { maxRetries: 1 })).rejects.toMatchObject({
      code: 'SCHEMA',
      retryable: true
    })
    expect(provider.requests).toHaveLength(2)
  })

  it('does not retry auth, rate-limit, transport, or server errors', async () => {
    for (const code of ['AUTH', 'RATE_LIMIT', 'NETWORK', 'TIMEOUT', 'SERVER'] as const) {
      const provider = new ScriptedProvider([
        new ProviderError(code, `boom ${code}`, { status: code === 'AUTH' ? 401 : undefined }),
        claimsJson([makeClaim()])
      ])
      await expect(verifyNote(provider, INPUT)).rejects.toMatchObject({ code })
      expect(provider.requests).toHaveLength(1)
    }

    const genericProvider = new ScriptedProvider([new Error('socket hang up'), claimsJson([makeClaim()])])
    await expect(verifyNote(genericProvider, INPUT)).rejects.toMatchObject({ code: 'UNKNOWN' })
    expect(genericProvider.requests).toHaveLength(1)
  })

  it('rejects notes without textual blocks before calling the provider', async () => {
    const provider = new ScriptedProvider([claimsJson([])])
    const blankInput: VerifyInput = {
      noteId: 'note_blank',
      noteTitle: '空白笔记',
      blocks: [
        { id: 'b1', type: 'divider', data: {} },
        { id: 'b2', type: 'paragraph', data: { text: '   ' } },
        { id: 'b3', type: 'image', data: { assetPath: 'assets/a.png' } }
      ]
    }

    await expect(verifyNote(provider, blankInput)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      retryable: false
    })
    expect(provider.requests).toHaveLength(0)
  })

  it('throws USER_ABORT without calling the provider when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const provider = new ScriptedProvider([claimsJson([makeClaim()])])

    await expect(verifyNote(provider, INPUT, { signal: controller.signal })).rejects.toMatchObject({
      code: 'USER_ABORT',
      retryable: false
    })
    expect(provider.requests).toHaveLength(0)
  })
})

describe('summarizeVerification', () => {
  it('counts claims by status for a UI summary', () => {
    const claims = [
      { status: 'supported' as const },
      { status: 'contradicted' as const },
      { status: 'uncertain' as const },
      { status: 'supported' as const },
      { status: 'uncertain' as const }
    ]
    expect(summarizeVerification(claims)).toEqual({
      supported: 2,
      contradicted: 1,
      uncertain: 2,
      total: 5
    })
    expect(summarizeVerification([])).toEqual({ supported: 0, contradicted: 0, uncertain: 0, total: 0 })
  })
})
