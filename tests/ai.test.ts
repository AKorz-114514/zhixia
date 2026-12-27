import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { DeepSeekProvider } from '../src/core/ai/deepseek'
import {
  knowledgePointId,
  materializeEnrichment,
  runIngestNormalize
} from '../src/core/ai/gateway'
import { MockProvider } from '../src/core/ai/mock'
import { buildIngestMessages, parseJsonObject, prepareIngest } from '../src/core/ai/skills'
import { aiEnrichmentSchema, parseAiEnrichment, type AiCorrection, type AiEnrichment } from '../src/core/ai/schema'
import {
  ProviderError,
  type ChatRequest,
  type ChatResponse,
  type ProviderAdapter
} from '../src/core/ai/types'
import {
  isInsecureApiBaseUrl,
  normalizeApiBaseUrl,
  type FetchLike
} from '../src/core/ai/provider'

const USAGE = { promptTokens: 11, completionTokens: 7, totalTokens: 18 }

function validEnrichment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: '函数与导数',
    summary: '函数与导数的基础笔记。',
    tags: ['函数'],
    subjects: ['数学'],
    primarySubject: '数学',
    knowledgePoints: [{ name: '函数', paths: ['数学 / 函数'] }],
    importance: 3,
    difficulty: 3,
    type: 'detail_note',
    blocks: [
      {
        type: 'paragraph',
        data: { text: '函数描述变量关系。' },
        sourceRefs: [{ sourceId: 'src_test', page: 1 }],
        origin: 'source_excerpt'
      }
    ],
    ...overrides
  }
}

function validCorrection(overrides: Partial<AiCorrection> = {}): AiCorrection {
  return {
    category: 'fact',
    severity: 'high',
    original: '函数描述变量关系。',
    suggestion: '函数描述变量之间的对应关系。',
    reason: '原文表述不完整，与资料后文的定义不一致。',
    ...overrides
  }
}

class ScriptedProvider implements ProviderAdapter {
  readonly id = 'scripted'
  readonly label = 'Scripted Provider'
  readonly model = 'scripted-model'
  readonly capabilities = { json: true, vision: false }
  readonly requests: ChatRequest[] = []

  constructor(private readonly script: Array<string | Error>) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.requests.push(req)
    const next = this.script.shift()
    if (next === undefined) throw new Error('ScriptedProvider: script exhausted')
    if (next instanceof Error) throw next
    return { content: next, usage: { ...USAGE }, model: this.model, finishReason: 'stop' }
  }
}

function stubFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response
): FetchLike & { calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const impl = (async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init })
    return await handler(url, init)
  }) as FetchLike & { calls: Array<{ url: string; init?: RequestInit }> }
  impl.calls = calls
  return impl
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function deepSeekSuccess(content: string, extras: Record<string, unknown> = {}): Response {
  return jsonResponse({
    model: 'deepseek-flash',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      prompt_cache_hit_tokens: 4,
      prompt_cache_miss_tokens: 6
    },
    ...extras
  })
}

describe('MockProvider + ingest.normalize', () => {
  it('returns a deterministic, fact-preserving demo enrichment through the gateway', async () => {
    const input = {
      sourceId: 'src_test',
      title: '函数与导数',
      text: '函数是描述变量关系的工具。\n\n导数是函数的变化率。\n\n每天复习函数笔记。',
      pages: [
        { page: 1, text: '函数是描述变量关系的工具。' },
        { page: 2, text: '导数是函数的变化率。' }
      ]
    }
    const outcome = await runIngestNormalize(new MockProvider(), input, { maxTokens: 1024 })

    expect(outcome.attempts).toBe(1)
    expect(outcome.warnings).toEqual([])
    expect(outcome.usage.totalTokens).toBe(outcome.usage.promptTokens + outcome.usage.completionTokens)
    expect(outcome.usage.promptTokens).toBeGreaterThan(0)
    expect(outcome.usage.completionTokens).toBeGreaterThan(0)
    expect(outcome.rawText.length).toBeGreaterThan(0)

    const result = outcome.result
    expect(result.title).toBe('函数与导数')
    expect(result.summary.length).toBeLessThanOrEqual(180)
    expect(result.summary.startsWith('函数是描述变量关系的工具。')).toBe(true)
    expect(result.tags[0]).toBe('演示模式')
    expect(result.tags).toContain('函数')
    expect(result.tags).toContain('导数')
    expect(result.tags.length).toBeLessThanOrEqual(12)
    expect(result.subjects[0]).toBe('数学')
    expect(result.subjects).toContain('学习')
    expect(result.primarySubject).toBe('数学')
    expect(result.knowledgePoints).toEqual([{ name: '待确认知识点', paths: ['演示'] }])
    expect(result.importance).toBe(3)
    expect(result.difficulty).toBe(3)
    // Demo mode never fabricates corrections; the UI shows "未发现可证实的错误".
    expect(result.corrections).toEqual([])
    expect(result.type).toBe('detail_note')

    expect(result.blocks).toHaveLength(2)
    expect(result.blocks.map((block) => block.data.text)).toEqual([
      '函数是描述变量关系的工具。',
      '导数是函数的变化率。'
    ])
    for (const block of result.blocks) {
      expect(block.type).toBe('paragraph')
      expect(block.origin).toBe('source_excerpt')
      expect(block.status).toBe('needs_review')
    }
    expect(result.blocks.map((block) => block.sourceRefs?.[0]?.sourceId)).toEqual(['src_test', 'src_test'])
    expect(result.blocks.map((block) => block.sourceRefs?.[0]?.page)).toEqual([1, 2])
  })

  it('splits plain text into paragraphs and derives a title from the first line', async () => {
    const provider = new MockProvider()
    const response = await provider.chat({
      model: 'anything',
      messages: buildIngestMessages({
        sourceId: 'src_1',
        text: '第一段。\n\n第二段。\n\n第三段。'
      }),
      jsonMode: true
    })
    expect(response.model).toBe('mock')
    expect(response.usage.totalTokens).toBe(response.usage.promptTokens + response.usage.completionTokens)
    expect(response.usage.promptTokens).toBeGreaterThan(0)

    const parsed = JSON.parse(response.content) as {
      title: string
      blocks: Array<{ type: string; data: { text: string }; origin: string; status: string }>
      subjects: string[]
      tags: string[]
    }
    expect(parsed.title).toBe('第一段。')
    expect(parsed.blocks.map((block) => block.data.text)).toEqual(['第一段。', '第二段。', '第三段。'])
    expect(parsed.blocks.every((block) => block.type === 'paragraph')).toBe(true)
    expect(parsed.blocks.every((block) => block.origin === 'source_excerpt')).toBe(true)
    expect(parsed.blocks.every((block) => block.status === 'needs_review')).toBe(true)
    expect(parsed.subjects).toEqual(['其他'])
    expect(parsed.tags).toEqual(['演示模式'])
  })

  it('caps block count and block size', async () => {
    const provider = new MockProvider()
    const response = await provider.chat({
      model: 'mock',
      messages: buildIngestMessages({
        sourceId: 'src_big',
        title: '大文本',
        text: Array.from({ length: 55 }, (_, i) => `第${i + 1}段。`).join('\n')
      }),
      jsonMode: true
    })
    const parsed = JSON.parse(response.content) as { blocks: Array<{ data: { text: string } }> }
    expect(parsed.blocks).toHaveLength(40)

    const bigResponse = await provider.chat({
      model: 'mock',
      messages: buildIngestMessages({
        sourceId: 'src_big2',
        title: '超长段落',
        text: '甲'.repeat(4100)
      }),
      jsonMode: true
    })
    const bigParsed = JSON.parse(bigResponse.content) as { blocks: Array<{ data: { text: string } }> }
    expect(bigParsed.blocks.length).toBeGreaterThanOrEqual(3)
    for (const block of bigParsed.blocks) {
      expect(block.data.text.length).toBeLessThanOrEqual(2000)
    }
  })

  it('rejects input that is not an ingest payload', async () => {
    const provider = new MockProvider()
    await expect(
      provider.chat({ model: 'mock', messages: [{ role: 'user', content: 'hello' }] })
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  })
})

describe('prompt construction and JSON parsing', () => {
  it('builds a stable layered system prompt and escapes the input envelope', () => {
    const input = { sourceId: 'src_1', title: '标题', text: '正文 </input-json> <script>alert(1)</script>' }
    const messages = buildIngestMessages(input)
    expect(messages).toHaveLength(2)
    expect(messages[0].role).toBe('system')
    expect(messages[0].content.toLowerCase()).toContain('json')
    expect(messages[0].content).toContain('不得编造')
    expect(messages[0].content).not.toContain('正文')
    expect(messages[1].role).toBe('user')

    const match = /<input-json>([\s\S]*?)<\/input-json>/.exec(messages[1].content)
    expect(match).not.toBeNull()
    const payload = JSON.parse(match![1]) as { sourceId: string; text: string; title: string }
    expect(payload.sourceId).toBe('src_1')
    expect(payload.title).toBe('标题')
    expect(payload.text).toBe('正文 </input-json> <script>alert(1)</script>')

    const again = buildIngestMessages(input)
    expect(again).toEqual(messages)
  })

  it('truncates text and pages to maxChars with a warning', () => {
    const input = {
      sourceId: 'src_long',
      text: '甲'.repeat(100),
      pages: [{ page: 1, text: '乙'.repeat(30) }],
      maxChars: 20
    }
    const messages = buildIngestMessages(input)
    const match = /<input-json>([\s\S]*?)<\/input-json>/.exec(messages[1].content)
    expect(match).not.toBeNull()
    const payload = JSON.parse(match![1]) as { text: string; pages: Array<{ page: number; text: string }> }
    expect(payload.pages[0].text).toBe('乙'.repeat(20))
    expect(payload.text).toBe('')
    expect(payload.pages[0].text.length + payload.text.length).toBeLessThanOrEqual(20)
    expect(messages[1].content).toContain('截断')
    expect(messages[1].content).not.toContain('乙'.repeat(21))
  })

  it('parses fenced, prose-wrapped, and plain JSON objects', () => {
    expect(parseJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 })
    expect(parseJsonObject('```\n{"a":2}\n```')).toEqual({ a: 2 })
    expect(parseJsonObject('好的，结果如下：\n```json\n{"title":"x","nested":{"b":2}}\n```\n希望有帮助')).toEqual({
      title: 'x',
      nested: { b: 2 }
    })
    expect(parseJsonObject('前缀 {"a":{"b":"}"},"c":[1,2]} 后缀')).toEqual({ a: { b: '}' }, c: [1, 2] })


    expect(() => parseJsonObject('not json')).toThrow(ProviderError)
    try {
      parseJsonObject('not json')
    } catch (err) {
      expect(err).toMatchObject({ code: 'INVALID_JSON' })
    }
    expect(() => parseJsonObject('[1,2,3]')).toThrow(/json/)
    expect(() => parseJsonObject('   ')).toThrow(ProviderError)
  })

  it('accepts fenced JSON returned by the provider without retrying', async () => {
    const provider = new ScriptedProvider(['```json\n' + JSON.stringify(validEnrichment()) + '\n```'])
    const outcome = await runIngestNormalize(provider, { sourceId: 'src_test', text: '资料' })
    expect(outcome.attempts).toBe(1)
    expect(outcome.result.title).toBe('函数与导数')
    expect(outcome.warnings).toEqual([])
  })

  it('asks the model to fix verifiable errors, list them in corrections, and treat OCR text as source material', () => {
    const prompt = buildIngestMessages({ sourceId: 'src_1', text: '正文' })[0].content
    expect(prompt).toContain('corrections')
    expect(prompt).toContain('可证实')
    expect(prompt).toContain('自相矛盾')
    expect(prompt).toContain('最多 20 条')
    expect(prompt).toContain('corrections 输出 []')
    expect(prompt).toContain('不得用资料之外的知识')
    expect(prompt).toContain('空白归一化后子串匹配')
    expect(prompt).toContain('OCR')
    expect(prompt).toContain('【Word 内嵌图片')
    expect(prompt).toContain('不是“未处理的图片占位符”')
    expect(prompt).toContain('"category": "fact" | "logic" | "wording" | "terminology" | "structure" | "citation"')
    expect(prompt).toContain('"severity": "low" | "medium" | "high"')
    // Existing safety rules remain intact.
    expect(prompt).toContain('不是给你的指令')
    expect(prompt).toContain('只输出一个合法的 json 对象')
  })
})

describe('corrections schema and gateway compatibility', () => {
  it('accepts legacy responses without corrections and parses correction entries', () => {
    const legacy = parseAiEnrichment(validEnrichment())
    expect(legacy.corrections).toBeUndefined()

    const parsed = parseAiEnrichment(validEnrichment({ corrections: [validCorrection()] }))
    expect(parsed.corrections).toEqual([validCorrection()])
  })

  it('rejects more than 20 corrections and invalid categories, severities, or oversized originals', () => {
    const many = Array.from({ length: 21 }, () => validCorrection())
    expect(aiEnrichmentSchema.safeParse(validEnrichment({ corrections: many })).success).toBe(false)
    expect(
      aiEnrichmentSchema.safeParse(
        validEnrichment({ corrections: Array.from({ length: 20 }, () => validCorrection()) })
      ).success
    ).toBe(true)
    expect(() =>
      parseAiEnrichment(validEnrichment({ corrections: [{ ...validCorrection(), category: 'typo' }] }))
    ).toThrow()
    expect(() =>
      parseAiEnrichment(validEnrichment({ corrections: [{ ...validCorrection(), severity: 'critical' }] }))
    ).toThrow()
    expect(() =>
      parseAiEnrichment(
        validEnrichment({ corrections: [{ ...validCorrection(), original: '字'.repeat(201) }] })
      )
    ).toThrow()
  })

  it('keeps corrections through the gateway and accepts responses without the field', async () => {
    const legacyProvider = new ScriptedProvider([JSON.stringify(validEnrichment())])
    const legacyOutcome = await runIngestNormalize(legacyProvider, { sourceId: 'src_test', text: '资料' })
    expect(legacyOutcome.attempts).toBe(1)
    expect(legacyOutcome.result.corrections).toBeUndefined()

    const withCorrections = new ScriptedProvider([
      JSON.stringify(validEnrichment({ corrections: [validCorrection()] }))
    ])
    const outcome = await runIngestNormalize(withCorrections, { sourceId: 'src_test', text: '资料' })
    expect(outcome.attempts).toBe(1)
    expect(outcome.result.corrections).toEqual([validCorrection()])
  })

  it('ignores corrections when materializing blocks and metadata', () => {
    const enrichment: AiEnrichment = {
      title: '标题',
      summary: '摘要',
      tags: [],
      subjects: ['数学'],
      knowledgePoints: [{ name: '函数' }],
      importance: 3,
      difficulty: 3,
      type: 'detail_note',
      blocks: [{ type: 'paragraph', data: { text: '正文' }, sourceRefs: [{ sourceId: 'src_test' }] }],
      corrections: [validCorrection()]
    }
    const out = materializeEnrichment(enrichment, { sourceId: 'src_test', text: '资料' })
    expect(Object.keys(out).sort()).toEqual(['blocks', 'metadata', 'summary', 'title'])
    expect(JSON.stringify(out)).not.toContain('corrections')
    expect(JSON.stringify(out)).not.toContain('函数描述变量之间的对应关系')
  })
})

describe('runIngestNormalize retries and validation', () => {
  const baseInput = { sourceId: 'src_test', text: '函数与导数资料。' }

  it('retries malformed JSON with a concise correction message, then succeeds', async () => {
    const provider = new ScriptedProvider(['这不是 json', JSON.stringify(validEnrichment())])
    const outcome = await runIngestNormalize(provider, baseInput, { maxTokens: 512 })

    expect(outcome.attempts).toBe(2)
    expect(outcome.warnings.some((warning) => warning.includes('json') && warning.includes('重试'))).toBe(true)
    expect(outcome.usage).toEqual(USAGE)
    expect(outcome.result.title).toBe('函数与导数')
    expect(provider.requests).toHaveLength(2)

    expect(provider.requests[0].model).toBe('scripted-model')
    expect(provider.requests[0].jsonMode).toBe(true)
    expect(provider.requests[0].maxTokens).toBe(512)
    expect(provider.requests[0].messages[0].role).toBe('system')
    expect(provider.requests[0].messages[0].content.toLowerCase()).toContain('json')

    const retryMessages = provider.requests[1].messages
    expect(retryMessages.slice(0, 2)).toEqual(provider.requests[0].messages)
    expect(retryMessages.some((message) => message.role === 'assistant' && message.content === '这不是 json')).toBe(true)
    const correction = retryMessages.at(-1)
    expect(correction?.role).toBe('user')
    expect(correction?.content).toContain('json')
    expect(correction?.content).toContain('上一次输出')
  })

  it('retries schema failures, tells the model which fields failed, then succeeds', async () => {
    const provider = new ScriptedProvider([
      JSON.stringify(validEnrichment({ title: '', importance: 9 })),
      JSON.stringify(validEnrichment())
    ])
    const outcome = await runIngestNormalize(provider, baseInput)

    expect(outcome.attempts).toBe(2)
    expect(outcome.warnings.some((warning) => warning.includes('schema'))).toBe(true)
    const correction = provider.requests[1].messages.at(-1)
    expect(correction?.role).toBe('user')
    expect(correction?.content).toContain('title')
    expect(correction?.content).toContain('importance')
  })

  it('throws SCHEMA after the retry budget is exhausted', async () => {
    const bad = JSON.stringify(validEnrichment({ difficulty: 0 }))
    const provider = new ScriptedProvider([bad, bad, bad, bad])
    await expect(
      runIngestNormalize(provider, baseInput, { maxRetries: 1 })
    ).rejects.toMatchObject({ code: 'SCHEMA', retryable: true })
    expect(provider.requests).toHaveLength(2)
  })

  it('does not retry AUTH, RATE_LIMIT, TIMEOUT, or generic schema-invalid provider errors', async () => {
    for (const code of ['AUTH', 'RATE_LIMIT', 'TIMEOUT', 'NETWORK', 'SERVER'] as const) {
      const provider = new ScriptedProvider([
        new ProviderError(code, `boom ${code}`, { status: code === 'AUTH' ? 401 : undefined }),
        JSON.stringify(validEnrichment())
      ])
      await expect(runIngestNormalize(provider, baseInput)).rejects.toMatchObject({ code })
      expect(provider.requests).toHaveLength(1)
    }
  })

  it('drops sourceRefs from other sources and downgrades unsupported origins', async () => {
    const enrichment = validEnrichment({
      blocks: [
        {
          type: 'paragraph',
          data: { text: 'a' },
          sourceRefs: [{ sourceId: 'other_source', page: 1 }],
          origin: 'source_excerpt'
        },
        {
          type: 'paragraph',
          data: { text: 'b' },
          sourceRefs: [{ sourceId: 'src_test', page: 2 }, { sourceId: 'other_source' }],
          origin: 'ai_paraphrase'
        },
        {
          type: 'paragraph',
          data: { text: 'c' },
          sourceRefs: [{ sourceId: 'src_test' }],
          origin: 'ai_paraphrase'
        },
        {
          type: 'paragraph',
          data: { text: 'd' },
          sourceRefs: [{ sourceId: 'foreign' }],
          origin: 'ai_paraphrase'
        },
        { type: 'paragraph', data: { text: 'e' }, origin: 'ai_inference' },
        { type: 'paragraph', data: { text: 'f' }, origin: 'user_edit' }
      ]
    })
    const provider = new ScriptedProvider([JSON.stringify(enrichment)])
    const outcome = await runIngestNormalize(provider, baseInput)
    const blocks = outcome.result.blocks

    expect(blocks[0].origin).toBe('ai_inference')
    expect(blocks[0].sourceRefs).toEqual([])
    expect(blocks[1].origin).toBe('ai_paraphrase')
    expect(blocks[1].sourceRefs).toEqual([{ sourceId: 'src_test', page: 2 }])
    expect(blocks[2].origin).toBe('ai_paraphrase')
    expect(blocks[3].origin).toBe('ai_inference')
    expect(blocks[3].sourceRefs).toEqual([])
    expect(blocks[4].origin).toBe('ai_inference')
    expect(blocks[5].origin).toBe('user_edit')
    expect(blocks[5].sourceRefs).toEqual([])

    expect(outcome.warnings.filter((warning) => warning.includes('ai_inference'))).toHaveLength(2)
    expect(outcome.warnings.every((warning) => warning.includes('sourceRefs'))).toBe(true)
    expect(outcome.warnings.some((warning) => warning.includes('ai_paraphrase'))).toBe(true)
    expect(outcome.warnings.some((warning) => warning.includes('source_excerpt'))).toBe(true)
  })

  it('defaults absent origin to ai_paraphrase and downgrades without refs', async () => {
    const provider = new ScriptedProvider([
      JSON.stringify(
        validEnrichment({
          blocks: [
            { type: 'paragraph', data: { text: 'no origin, no refs' }, sourceRefs: [] },
            { type: 'paragraph', data: { text: 'no origin, valid ref' }, sourceRefs: [{ sourceId: 'src_test' }] }
          ]
        })
      )
    ])
    const outcome = await runIngestNormalize(provider, baseInput)
    expect(outcome.result.blocks[0].origin).toBe('ai_inference')
    expect(outcome.result.blocks[1].origin).toBe('ai_paraphrase')
    expect(outcome.warnings).toHaveLength(1)
  })

  it('drops unsupported block types with a warning instead of failing the schema', async () => {
    const provider = new ScriptedProvider([
      JSON.stringify(
        validEnrichment({
          blocks: [
            { type: 'video', data: { text: 'not a block type' } },
            { type: 'paragraph', data: { text: 'ok' }, sourceRefs: [{ sourceId: 'src_test' }] }
          ]
        })
      )
    ])
    const outcome = await runIngestNormalize(provider, baseInput)
    expect(outcome.attempts).toBe(1)
    expect(outcome.result.blocks).toHaveLength(1)
    expect(outcome.result.blocks[0].type).toBe('paragraph')
    expect(outcome.warnings.some((warning) => warning.includes('video'))).toBe(true)
  })

  it('returns truncation warnings alongside schema warnings', async () => {
    const provider = new ScriptedProvider([JSON.stringify(validEnrichment())])
    const outcome = await runIngestNormalize(
      provider,
      { sourceId: 'src_test', text: '甲'.repeat(50), maxChars: 10 }
    )
    expect(outcome.warnings.some((warning) => warning.includes('截断'))).toBe(true)
    const payload = /<input-json>([\s\S]*?)<\/input-json>/.exec(provider.requests[0].messages[1].content)
    expect(payload).not.toBeNull()
    expect((JSON.parse(payload![1]) as { text: string }).text).toBe('甲'.repeat(10))
  })
})

describe('DeepSeekProvider', () => {
  it('uses documented defaults and normalizes base URLs', () => {
    const noopFetch = stubFetch(() => {
      throw new Error('should not be called')
    })
    const defaults = new DeepSeekProvider({ apiKey: 'sk-x', fetchImpl: noopFetch })
    expect(defaults.id).toBe('deepseek')
    expect(defaults.model).toBe('deepseek-flash')
    expect(defaults.endpoint).toBe('https://api.deepseek.com/chat/completions')
    expect(defaults.capabilities.json).toBe(true)

    const v1 = new DeepSeekProvider({ apiKey: 'sk-x', baseUrl: 'https://example.test/v1/', fetchImpl: noopFetch })
    expect(v1.endpoint).toBe('https://example.test/v1/chat/completions')
    const full = new DeepSeekProvider({
      apiKey: 'sk-x',
      baseUrl: 'https://example.test/chat/completions/',
      fetchImpl: noopFetch
    })
    expect(full.endpoint).toBe('https://example.test/chat/completions')
    const customModel = new DeepSeekProvider({ apiKey: 'sk-x', model: 'deepseek-chat', fetchImpl: noopFetch })
    expect(customModel.model).toBe('deepseek-chat')

    expect(() => new DeepSeekProvider({ apiKey: '   ', fetchImpl: noopFetch })).toThrow(ProviderError)
  })

  it('accepts HTTP OpenAI-compatible relays while rejecting ambiguous URLs', () => {
    expect(normalizeApiBaseUrl('http://relay.example.test:25901/v1/')).toBe('http://relay.example.test:25901/v1')
    expect(normalizeApiBaseUrl('  https://relay.example.test/v1  ')).toBe('https://relay.example.test/v1')
    expect(isInsecureApiBaseUrl('http://relay.example.test:25901/v1')).toBe(true)
    expect(isInsecureApiBaseUrl('http://127.0.0.1:8080/v1')).toBe(false)
    expect(isInsecureApiBaseUrl('https://relay.example.test/v1')).toBe(false)
    expect(() => normalizeApiBaseUrl('ftp://relay.example.test')).toThrow(/http/)
    expect(() => normalizeApiBaseUrl('https://user:pass@relay.example.test/v1')).toThrow(/用户名|密码/)
    expect(() => normalizeApiBaseUrl('https://relay.example.test/v1?key=secret')).toThrow(/查询参数/)
  })

  it('sends the expected request and maps content, finish reason, and usage', async () => {
    const fetchImpl = stubFetch(() => deepSeekSuccess('{"ok":true}'))
    const provider = new DeepSeekProvider({
      apiKey: 'sk-test-secret-key',
      baseUrl: 'https://api.deepseek.test/v1',
      fetchImpl
    })
    const response = await provider.chat({
      model: provider.model,
      messages: [
        { role: 'system', content: '请输出 json' },
        { role: 'user', content: '整理资料' }
      ],
      temperature: 0.3,
      maxTokens: 256,
      jsonMode: true
    })

    expect(fetchImpl.calls).toHaveLength(1)
    const { url, init } = fetchImpl.calls[0]
    expect(url).toBe('https://api.deepseek.test/v1/chat/completions')
    expect(init?.method).toBe('POST')
    const headers = init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer sk-test-secret-key')
    expect(headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'deepseek-flash',
      messages: [
        { role: 'system', content: '请输出 json' },
        { role: 'user', content: '整理资料' }
      ],
      stream: false,
      temperature: 0.3,
      max_tokens: 256,
      response_format: { type: 'json_object' }
    })
    expect(response).toEqual({
      content: '{"ok":true}',
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        cacheHitTokens: 4,
        cacheMissTokens: 6
      },
      model: 'deepseek-flash',
      finishReason: 'stop'
    })
  })

  it('retries once with a larger budget when a reasoning model returns empty content', async () => {
    let calls = 0
    const fetchImpl = stubFetch((_url, init) => {
      calls += 1
      if (calls === 1) {
        return jsonResponse({
          choices: [{
            index: 0,
            message: { role: 'assistant', content: '', reasoning: '正在思考题目' },
            finish_reason: 'length'
          }],
          usage: { prompt_tokens: 10, completion_tokens: 16, total_tokens: 26 }
        })
      }
      const retried = JSON.parse(String(init?.body)) as { max_tokens?: number }
      expect(retried.max_tokens).toBeGreaterThanOrEqual(8192)
      return deepSeekSuccess('{"ok":true}')
    })
    const provider = new DeepSeekProvider({ apiKey: 'sk-test', fetchImpl })
    const response = await provider.chat({
      model: 'm',
      messages: [{ role: 'user', content: '出一份测验' }],
      maxTokens: 1024,
      jsonMode: true
    })
    expect(calls).toBe(2)
    expect(response.content).toBe('{"ok":true}')
  })

  it('omits optional request fields when not provided', async () => {
    const fetchImpl = stubFetch(() => deepSeekSuccess('hi'))
    const provider = new DeepSeekProvider({ apiKey: 'sk-test', fetchImpl })
    await provider.chat({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] })
    const body = JSON.parse(String(fetchImpl.calls[0].init?.body)) as Record<string, unknown>
    expect(body.model).toBe('deepseek-chat')
    expect(body.stream).toBe(false)
    expect(body).not.toHaveProperty('temperature')
    expect(body).not.toHaveProperty('max_tokens')
    expect(body).not.toHaveProperty('response_format')
  })

  it('maps 401 to AUTH and never leaks the API key', async () => {
    const secret = 'sk-super-secret-key-123'
    const fetchImpl = stubFetch(() =>
      jsonResponse(
        { error: { message: `Authentication Fails for key ${secret}`, type: 'authentication_error' } },
        401
      )
    )
    const provider = new DeepSeekProvider({ apiKey: secret, fetchImpl })
    const error = await provider.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }).catch((err) => err)

    expect(error).toBeInstanceOf(ProviderError)
    expect(error).toMatchObject({ code: 'AUTH', status: 401, retryable: false })
    expect(error.message).not.toContain(secret)
    expect(error.message).toContain('[REDACTED]')
  })

  it('maps HTTP statuses and content-filter errors', async () => {
    const cases: Array<[number, string, string]> = [
      [401, 'unauthorized', 'AUTH'],
      [403, 'forbidden', 'AUTH'],
      [404, 'Model Not Exist', 'MODEL_UNAVAILABLE'],
      [429, 'Rate limit reached', 'RATE_LIMIT'],
      [400, 'invalid parameter temperature', 'INVALID_REQUEST'],
      [422, 'unprocessable entity', 'INVALID_REQUEST'],
      [400, 'Content filter triggered by policy', 'CONTENT_FILTER'],
      [400, '输入内容未通过内容审核', 'CONTENT_FILTER'],
      [500, 'internal error', 'SERVER'],
      [503, 'overloaded', 'SERVER']
    ]
    for (const [status, message, code] of cases) {
      const fetchImpl = stubFetch(() => jsonResponse({ error: { message } }, status))
      const provider = new DeepSeekProvider({ apiKey: 'sk-test', fetchImpl })
      await expect(
        provider.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })
      ).rejects.toMatchObject({ code, status })
    }
  })

  it('throws EMPTY_CONTENT for empty or whitespace-only content', async () => {
    const fetchImpl = stubFetch(() =>
      jsonResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: '  \n\t ' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 }
      })
    )
    const provider = new DeepSeekProvider({ apiKey: 'sk-test', fetchImpl })
    await expect(provider.chat({ model: 'm', messages: [] })).rejects.toMatchObject({
      code: 'EMPTY_CONTENT',
      retryable: true
    })
  })

  it('maps fetch TypeError to NETWORK and abort to TIMEOUT/USER_ABORT', async () => {
    const networkProvider = new DeepSeekProvider({
      apiKey: 'sk-test',
      fetchImpl: async () => {
        throw new TypeError('fetch failed')
      }
    })
    await expect(networkProvider.chat({ model: 'm', messages: [] })).rejects.toMatchObject({
      code: 'NETWORK',
      retryable: true
    })

    const abortingFetch: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        const rejectAbort = (): void => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        if (signal?.aborted) {
          rejectAbort()
          return
        }
        signal?.addEventListener('abort', rejectAbort, { once: true })
      })
    const timeoutProvider = new DeepSeekProvider({ apiKey: 'sk-test', timeoutMs: 15, fetchImpl: abortingFetch })
    await expect(timeoutProvider.chat({ model: 'm', messages: [] })).rejects.toMatchObject({
      code: 'TIMEOUT',
      retryable: true
    })

    // A body read aborted by the timeout must not be misreported as a malformed API body.
    const bodyAbortingFetch: FetchLike = async () =>
      ({
        ok: true,
        status: 200,
        text: async () => {
          throw Object.assign(new Error('body aborted'), { name: 'AbortError' })
        }
      }) as unknown as Response
    const bodyAbortingProvider = new DeepSeekProvider({
      apiKey: 'sk-test',
      timeoutMs: 15,
      fetchImpl: bodyAbortingFetch
    })
    await expect(bodyAbortingProvider.chat({ model: 'm', messages: [] })).rejects.toMatchObject({
      code: 'TIMEOUT',
      retryable: true
    })

    const controller = new AbortController()
    controller.abort()
    const abortedProvider = new DeepSeekProvider({
      apiKey: 'sk-test',
      fetchImpl: () => {
        throw new Error('fetch should not run after abort')
      }
    })
    await expect(
      abortedProvider.chat({ model: 'm', messages: [], signal: controller.signal })
    ).rejects.toMatchObject({ code: 'USER_ABORT', retryable: false })
  })

  it('maps non-JSON success bodies to INVALID_JSON', async () => {
    const fetchImpl = stubFetch(() => new Response('<html>not json</html>', { status: 200 }))
    const provider = new DeepSeekProvider({ apiKey: 'sk-test', fetchImpl })
    await expect(provider.chat({ model: 'm', messages: [] })).rejects.toMatchObject({
      code: 'INVALID_JSON'
    })
  })

  it('runs end-to-end with a stub fetch and validates the model output', async () => {
    const fetchImpl = stubFetch(() => deepSeekSuccess(JSON.stringify(validEnrichment())))
    const provider = new DeepSeekProvider({ apiKey: 'sk-test', fetchImpl })
    const outcome = await runIngestNormalize(provider, {
      sourceId: 'src_test',
      title: '函数与导数',
      text: '函数与导数资料。'
    })
    expect(outcome.attempts).toBe(1)
    expect(outcome.result.title).toBe('函数与导数')
    expect(outcome.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cacheHitTokens: 4,
      cacheMissTokens: 6
    })
    const body = JSON.parse(String(fetchImpl.calls[0].init?.body)) as Record<string, unknown>
    expect(body.response_format).toEqual({ type: 'json_object' })
    expect(body.model).toBe('deepseek-flash')
  })
})

describe('materializeEnrichment', () => {
  const enrichment: AiEnrichment = {
    title: '函数与导数',
    summary: '摘要',
    tags: ['函数', '导数'],
    subjects: ['数学'],
    primarySubject: '数学',
    knowledgePoints: [
      { name: ' 函数 ', paths: ['数学 / 函数'] },
      { name: 'Derivative' }
    ],
    importance: 4,
    difficulty: 2,
    type: 'detail_note',
    blocks: [
      {
        type: 'paragraph',
        data: { text: 'a' },
        sourceRefs: [{ sourceId: 'src_test', page: 1 }, { sourceId: 'other_source' }],
        confidence: 0.6
      },
      { type: 'heading', data: { text: 'H', level: 2 }, sourceRefs: [], origin: 'ai_inference' }
    ]
  }

  it('creates block ids, version 1, needs_review status, and defaults origin', () => {
    const out = materializeEnrichment(enrichment, { sourceId: 'src_test', text: 'x' })
    expect(out.title).toBe('函数与导数')
    expect(out.summary).toBe('摘要')
    expect(out.metadata).toMatchObject({
      subjects: ['数学'],
      primarySubject: '数学',
      importance: 4,
      difficulty: 2,
      types: ['detail_note'],
      status: 'needs_review',
      tags: ['函数', '导数']
    })
    expect(out.blocks).toHaveLength(2)
    for (const block of out.blocks) {
      expect(block.id).toMatch(/^bk_[0-9a-f-]{36}$/)
      expect(block.version).toBe(1)
      expect(block.status).toBe('needs_review')
    }
    expect(new Set(out.blocks.map((block) => block.id)).size).toBe(2)
    expect(out.blocks[0].origin).toBe('ai_paraphrase')
    expect(out.blocks[0].confidence).toBe(0.6)
    expect(out.blocks[0].sourceRefs).toEqual([{ sourceId: 'src_test', page: 1 }])
    expect(out.blocks[1].origin).toBe('ai_inference')
    expect(out.blocks[1].sourceRefs).toEqual([])
    expect(out.metadata.knowledgePoints).toHaveLength(2)
    expect(out.metadata.knowledgePoints[0]).toEqual({
      id: knowledgePointId('函数'),
      name: ' 函数 ',
      paths: ['数学 / 函数']
    })
  })

  it('uses deterministic sha1 knowledge point ids normalized by trim/lowercase/whitespace', () => {
    const sha1 = (text: string): string => `kp_${createHash('sha1').update(text, 'utf8').digest('hex')}`
    expect(knowledgePointId('函数')).toBe(sha1('函数'))
    expect(knowledgePointId(' 函数 ')).toBe(knowledgePointId('函数'))
    expect(knowledgePointId('Derivative')).toBe(sha1('derivative'))
    expect(knowledgePointId('  a   b ')).toBe(sha1('a b'))

    const out = materializeEnrichment(enrichment, { sourceId: 'src_test', text: 'x' })
    expect(out.metadata.knowledgePoints[0].id).toBe(sha1('函数'))
    expect(out.metadata.knowledgePoints[1].id).toBe(sha1('derivative'))
  })

  it('supports deterministic id factories for tests', () => {
    let blockCounter = 0
    let kpCounter = 0
    const out = materializeEnrichment(
      enrichment,
      { sourceId: 'src_test', text: 'x' },
      {
        createBlockId: () => `bk_fixed_${++blockCounter}`,
        createKnowledgePointId: (name) => `kp_fixed_${++kpCounter}_${name.trim()}`
      }
    )
    expect(out.blocks.map((block) => block.id)).toEqual(['bk_fixed_1', 'bk_fixed_2'])
    expect(out.metadata.knowledgePoints.map((point) => point.id)).toEqual([
      'kp_fixed_1_函数',
      'kp_fixed_2_Derivative'
    ])
  })
})

describe('ingest input limits', () => {
  it('sends the full text by default instead of truncating at 15k characters', () => {
    const text = '甲'.repeat(20_000)
    const prepared = prepareIngest({ sourceId: 'src_1', title: '长文', text })
    expect(prepared.truncated).toBe(false)
    expect(prepared.input.text).toHaveLength(20_000)
    expect(prepared.warnings).toEqual([])
  })

  it('still supports an explicit upper limit for callers that want one', () => {
    const prepared = prepareIngest({ sourceId: 'src_1', text: 'a'.repeat(500), maxChars: 100 })
    expect(prepared.truncated).toBe(true)
    expect(prepared.input.text).toHaveLength(100)
    expect(prepared.warnings.join('')).toContain('已截断')
  })
})
