import { describe, expect, it } from 'vitest'
import { MockProvider } from '../src/core/ai/mock'
import { ProviderError, type ChatRequest, type ChatResponse, type ProviderAdapter } from '../src/core/ai/types'
import {
  buildDiagramMessages,
  diagramSvgFromBlocks,
  generateDiagram,
  normalizeDiagramPayload,
  validateDiagramSvg
} from '../src/core/ai/diagram'

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 520"><rect width="900" height="520" fill="#fff"/><text x="20" y="40">导数</text></svg>'

class FakeProvider implements ProviderAdapter {
  id = 'fake'
  label = 'Fake'
  model = 'fake-model'
  capabilities = { json: true as const }
  calls: ChatRequest[] = []
  constructor(private content: string) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.calls.push(req)
    return { content: this.content, model: 'fake-model', usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 } }
  }
}

describe('AI diagram generation', () => {
  it('builds messages with blocks and instruction, applying a character budget', () => {
    const input = {
      title: '导数',
      instruction: '画成思维导图',
      blocks: [
        { id: 'b1', type: 'heading', text: '导数' },
        { id: 'b2', type: 'paragraph', text: '导数描述瞬时变化率' }
      ]
    }
    const { messages, warnings } = buildDiagramMessages(input)
    expect(messages[0].role).toBe('system')
    expect(messages[1].content).toContain('"instruction":"画成思维导图"')
    expect(messages[1].content).toContain('导数描述瞬时变化率')
    expect(warnings).toEqual([])
  })

  it('normalizes a valid payload and defaults alt/caption', () => {
    const result = normalizeDiagramPayload({ title: '函数图', svg: SVG })
    expect(result.title).toBe('函数图')
    expect(result.alt).toBe('函数图')
    expect(result.caption).toBe('')
  })

  it('rejects scripts, event handlers and external references', () => {
    expect(() => validateDiagramSvg('<svg><script>alert(1)</script></svg>')).toThrow(ProviderError)
    expect(() => validateDiagramSvg('<svg onload="x()"></svg>')).toThrow(ProviderError)
    expect(() => validateDiagramSvg('<svg><image href="https://x.test/a.png"/></svg>')).toThrow(ProviderError)
  })

  it('generates a diagram and returns usage', async () => {
    const provider = new FakeProvider(JSON.stringify({ title: '导数图', svg: SVG, caption: '结构图' }))
    const result = await generateDiagram(provider, {
      title: '导数',
      blocks: [{ id: 'b1', type: 'paragraph', text: '导数描述瞬时变化率' }]
    })
    expect(result.title).toBe('导数图')
    expect(result.svg).toContain('<svg')
    expect(result.usage.totalTokens).toBe(30)
    expect(provider.calls).toHaveLength(1)
    expect(provider.calls[0].jsonMode).toBe(true)
  })

  it('retries once after invalid JSON and then succeeds', async () => {
    const good = JSON.stringify({ title: '图', svg: SVG })
    const provider = new FakeProvider('not json')
    provider.chat = (req: ChatRequest) => {
      provider.calls.push(req)
      const content = provider.calls.length === 1 ? 'not json' : good
      return Promise.resolve({ content, model: 'm', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
    }
    const result = await generateDiagram(provider, {
      title: '图',
      blocks: [{ id: 'b1', type: 'paragraph', text: '内容' }]
    })
    expect(result.title).toBe('图')
    expect(provider.calls).toHaveLength(2)
  })

  it('rejects when no blocks have text', async () => {
    const provider = new FakeProvider(JSON.stringify({ title: '图', svg: SVG }))
    await expect(generateDiagram(provider, { title: '空', blocks: [] })).rejects.toThrow('没有可用于画图')
  })

  it('supports the mock provider for the diagram skill', async () => {
    const provider = new MockProvider()
    const result = await generateDiagram(provider, {
      title: '导数',
      blocks: [
        { id: 'b1', type: 'paragraph', text: '导数描述瞬时变化率' },
        { id: 'b2', type: 'paragraph', text: '导数可用于判断单调性' }
      ]
    })
    expect(result.title).toBe('导数')
    expect(result.svg).toContain('导数描述瞬时变化率')
    expect(result.alt).toContain('演示模式')
  })

  it('renders a deterministic local fallback SVG', () => {
    const svg = diagramSvgFromBlocks({
      title: '测试',
      blocks: [{ id: 'b1', type: 'paragraph', text: '内容 < & >' }]
    })
    expect(svg).toContain('&lt; &amp; &gt;')
  })
})
