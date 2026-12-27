import { describe, expect, it, vi } from 'vitest'
import {
  buildSearchExpandMessages,
  mergeSearchResults,
  parseSearchExpansion,
  runSearchExpand
} from '../src/core/ai/search-expand'
import type { ProviderAdapter } from '../src/core/ai/types'
import type { SearchResult } from '../src/core/search'

function result(ids: string[]): SearchResult {
  return {
    hits: ids.map((id, index) => ({
      note: {
        id,
        title: id,
        path: `${id}.not`,
        summary: '',
        metadata: {
          subjects: [],
          primarySubject: '',
          knowledgePoints: [],
          importance: 3,
          difficulty: 3,
          types: ['detail_note'],
          status: 'needs_review',
          tags: []
        },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        revision: 1,
        blockCount: 1,
        sourceCount: 0
      },
      snippet: '',
      score: 1 - index * 0.1
    })),
    total: ids.length,
    tookMs: 1,
    queryMode: 'fts'
  }
}

describe('AI search expansion parsing', () => {
  it('builds a query-only message without note content', () => {
    const messages = buildSearchExpandMessages('导数描述的是变化快慢')
    expect(messages).toHaveLength(2)
    expect(messages[0].role).toBe('system')
    expect(messages[1].content).toContain('导数描述的是变化快慢')
    expect(messages[1].content).toContain('<input>')
  })

  it('trims, deduplicates and caps expansion terms', () => {
    const parsed = parseSearchExpansion(JSON.stringify({
      keywords: [' 导数 ', '变化率', '导数', '', 42],
      queries: ['导数与瞬时速度', '导数与瞬时速度', 'a'.repeat(80)]
    }))
    expect(parsed.keywords).toEqual(['导数', '变化率'])
    expect(parsed.queries[0]).toBe('导数与瞬时速度')
    expect(parsed.queries[1]).toHaveLength(40)
  })

  it('rejects an empty expansion', () => {
    expect(() => parseSearchExpansion('{"keywords":[],"queries":[]}')).toThrow(/没有返回/)
    expect(() => parseSearchExpansion('not json')).toThrow()
  })

  it('merges original and expansion results without duplicate notes', () => {
    const merged = mergeSearchResults(
      result(['a', 'b']),
      [result(['b', 'c', 'd']), result(['a', 'e'])],
      4
    )
    expect(merged.hits.map((hit) => hit.note.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(merged.total).toBe(4)
  })

  it('retries invalid json and returns the successful attempt usage', async () => {
    const chat = vi.fn()
      .mockResolvedValueOnce({
        content: '{"keywords":[]}',
        usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
        model: 'fake'
      })
      .mockResolvedValueOnce({
        content: '{"keywords":["导数","瞬时速度"],"queries":["变化率"]}',
        usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 },
        model: 'fake'
      })
    const provider = { id: 'fake', label: 'Fake', model: 'fake', capabilities: {}, chat } as unknown as ProviderAdapter
    const expanded = await runSearchExpand(provider, '导数', { maxRetries: 1 })
    expect(chat).toHaveBeenCalledTimes(2)
    expect(expanded.attempts).toBe(2)
    expect(expanded.expansion.keywords).toEqual(['导数', '瞬时速度'])
    expect(expanded.usage.totalTokens).toBe(18)
  })
})
