/**
 * Lightweight public web search used by the "联网搜题" quiz mode.
 *
 * Only a query string is sent; no note body is uploaded. Search snippets are
 * treated as untrusted reference data. This module is pure (fetch is injected
 * in tests) so it can be reused outside Electron.
 */

export interface WebSearchResult {
  title: string
  url: string
  snippet: string
}

export interface WebSearchOptions {
  limit?: number
  signal?: AbortSignal
  timeoutMs?: number
  /** Injectable fetch for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch
  /** Injectable request implementation; defaults to Bing HTML search. */
  searchUrl?: (query: string) => string
}

const DEFAULT_LIMIT = 5
const MAX_LIMIT = 8
export const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 15_000

function decodeHtml(value: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    ensp: ' ', emsp: ' ', thinsp: ' ', middot: '·', hellip: '…',
    ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', mdash: '—', ndash: '–'
  }
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&([a-z]+);/gi, (match, name: string) => named[name.toLowerCase()] ?? match)
}

function stripHtml(value: string): string {
  return decodeHtml(
    value
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim()
}

function attr(href: string): string {
  return decodeHtml(href.trim().replace(/&amp;/g, '&'))
}

function safeUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined
  } catch {
    return undefined
  }
}

/** Parse Bing's server-rendered result list. Exported for deterministic tests. */
export function parseBingSearchHtml(html: string, limit = DEFAULT_LIMIT): WebSearchResult[] {
  const safeLimit = Math.min(MAX_LIMIT, Math.max(1, Number(limit) || DEFAULT_LIMIT))
  const out: WebSearchResult[] = []
  const seen = new Set<string>()
  const items = html.split(/<li[^>]+class="[^"]*\bb_algo\b[^"]*"/i).slice(1)
  for (const item of items) {
    const anchor = /<h2[^>]*>[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i.exec(item)
    if (!anchor) continue
    const url = safeUrl(attr(anchor[1]))
    if (!url || seen.has(url)) continue
    const title = stripHtml(anchor[2])
    if (!title) continue
    const snippetMatch =
      /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(item) ||
      /<p[^>]*>([\s\S]*?)<\/p>/i.exec(item)
    const snippet = snippetMatch ? stripHtml(snippetMatch[1]) : ''
    seen.add(url)
    out.push({ title: title.slice(0, 160), url, snippet: snippet.slice(0, 500) })
    if (out.length >= safeLimit) break
  }
  return out
}

function defaultSearchUrl(query: string): string {
  const params = new URLSearchParams({
    q: query,
    mkt: 'zh-CN',
    setlang: 'zh-Hans',
    count: '10'
  })
  return `https://www.bing.com/search?${params.toString()}`
}

/**
 * Search public pages for related exercise questions. Any failure is thrown
 * with a short, user-presentable message; callers may fall back to local notes.
 */
export async function searchWeb(query: string, options: WebSearchOptions = {}): Promise<WebSearchResult[]> {
  const q = query.trim().slice(0, 200)
  if (!q) throw new Error('联网搜题需要先有一个检索关键词。')
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(options.limit) || DEFAULT_LIMIT))
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持联网检索。')
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? DEFAULT_WEB_SEARCH_TIMEOUT_MS
  let timedOut = false
  const timer = timeoutMs > 0
    ? setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    : undefined
  const onAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetchImpl((options.searchUrl ?? defaultSearchUrl)(q), {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.7'
      },
      signal: controller.signal
    })
    if (!response.ok) throw new Error(`联网检索失败（HTTP ${response.status}）`)
    const html = await response.text()
    const results = parseBingSearchHtml(html, limit)
    if (results.length === 0) throw new Error('联网检索没有返回可用结果。')
    return results
  } catch (error) {
    if (options.signal?.aborted) throw new Error('联网检索已取消。')
    if (timedOut) throw new Error('联网检索超时，请稍后重试。')
    if (error instanceof Error) throw error
    throw new Error('联网检索失败。')
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
