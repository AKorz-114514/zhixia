import type { SearchResult } from '../search'
import { truncateText } from './provider'
import { parseJsonObject } from './skills'
import {
  ProviderError,
  type ChatMessage,
  type ProviderAdapter,
  type ProviderUsage
} from './types'

export const SEARCH_EXPAND_SYSTEM_PROMPT = `你是本地知识库的检索助手。用户会给出一个检索词，请只根据通用语义知识，给出 3-8 个可能出现在相关笔记中的中文关键词，以及 0-4 个更完整的检索短语（同义表达、相关概念或更具体的说法）。不要编造事实，不要输出与检索无关的内容，也不要调用任何工具。只输出一个 json 对象，格式为 {"keywords":["词1","词2"],"queries":["短语1","短语2"]}。`

export interface SearchExpansion {
  keywords: string[]
  queries: string[]
}

export interface SearchExpandOptions {
  maxRetries?: number
  maxTokens?: number
  signal?: AbortSignal
}

export interface SearchExpandResult {
  expansion: SearchExpansion
  usage: ProviderUsage
  attempts: number
  rawText: string
}

function cleanTerm(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, 40)
}

function uniqueTerms(values: unknown, limit: number): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const term = cleanTerm(value)
    if (!term) continue
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(term)
    if (out.length >= limit) break
  }
  return out
}

/** Parse and clamp an expansion response. Empty or malformed arrays are rejected. */
export function parseSearchExpansion(raw: string): SearchExpansion {
  const parsed = parseJsonObject(raw)
  const keywords = uniqueTerms(parsed.keywords, 8)
  const queries = uniqueTerms(parsed.queries, 4)
  if (keywords.length === 0 && queries.length === 0) {
    throw new ProviderError('SCHEMA', '检索扩展没有返回可用的关键词')
  }
  return { keywords, queries }
}

export function buildSearchExpandMessages(query: string): ChatMessage[] {
  return [
    { role: 'system', content: SEARCH_EXPAND_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `请为下面的检索词生成同义/相关关键词与检索短语。检索词：\n<input>${truncateText(query, 200)}</input>`
    }
  ]
}

function correctionMessage(detail: string): string {
  return `上一次输出不是有效的检索扩展 json（${truncateText(detail, 200)}）。请只输出 {"keywords":[...],"queries":[...]} 形式的一个 json 对象，不要包含 Markdown 或其他文字。`
}

/** Run the AI helper only for query expansion; the caller falls back to local FTS on failure. */
export async function runSearchExpand(
  provider: ProviderAdapter,
  query: string,
  options: SearchExpandOptions = {}
): Promise<SearchExpandResult> {
  const maxRetries = Math.max(0, Math.min(2, Math.floor(options.maxRetries ?? 1)))
  let messages = buildSearchExpandMessages(query)
  let attempts = 0
  for (let attemptIndex = 0; attemptIndex <= maxRetries; attemptIndex++) {
    attempts = attemptIndex + 1
    let response
    try {
      response = await provider.chat({
        model: provider.model,
        messages,
        temperature: 0.2,
        maxTokens: options.maxTokens ?? 500,
        jsonMode: true,
        ...(options.signal ? { signal: options.signal } : {})
      })
    } catch (error) {
      if (error instanceof ProviderError) throw error
      throw new ProviderError('UNKNOWN', error instanceof Error ? error.message : String(error))
    }
    const rawText = response.content
    try {
      const expansion = parseSearchExpansion(rawText)
      return { expansion, usage: response.usage, attempts, rawText }
    } catch (error) {
      if (attemptIndex >= maxRetries) throw error
      messages = [
        ...messages,
        { role: 'assistant' as const, content: truncateText(rawText, 2000) },
        {
          role: 'user' as const,
          content: correctionMessage(error instanceof Error ? error.message : String(error))
        }
      ]
    }
  }
  throw new ProviderError('SCHEMA', '检索扩展失败')
}

/**
 * Merge local query results with expansion results without duplicates.
 * Found notes are kept in the order of the original query, then expansions.
 */
export function mergeSearchResults(
  primary: SearchResult,
  expansions: readonly SearchResult[],
  limit: number
): SearchResult {
  const seen = new Set<string>()
  const hits = []
  for (const result of [primary, ...expansions]) {
    for (const hit of result.hits) {
      if (seen.has(hit.note.id)) continue
      seen.add(hit.note.id)
      hits.push(hit)
      if (hits.length >= limit) break
    }
    if (hits.length >= limit) break
  }
  return {
    hits,
    total: hits.length,
    tookMs: primary.tookMs + expansions.reduce((sum, result) => sum + result.tookMs, 0),
    queryMode: primary.queryMode
  }
}
