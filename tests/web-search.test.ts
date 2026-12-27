import { describe, expect, it } from 'vitest'
import { parseBingSearchHtml, searchWeb } from '../src/core/web-search'

const HTML = `
<html><body>
<ol id="b_results">
  <li class="b_algo">
    <h2><a href="https://example.com/a?x=1&amp;y=2">导数 <strong>例题</strong></a></h2>
    <p class="b_lineclamp3">导数的几何意义是函数图像切线的斜率。</p>
  </li>
  <li class="b_algo">
    <h2><a href="javascript:alert(1)">不安全的链接</a></h2>
    <p>不应被返回。</p>
  </li>
  <li class="b_algo">
    <h2><a href="https://example.com/a?x=1&y=2">重复链接</a></h2>
    <p>不应重复返回。</p>
  </li>
  <li class="b_algo">
    <h2><a href="https://example.org/b">第二道题</a></h2>
    <p>第二道题的摘要。</p>
  </li>
</ol>
</body></html>
`

describe('web search', () => {
  it('parses safe Bing results, decodes entities and de-duplicates URLs', () => {
    const results = parseBingSearchHtml(HTML, 5)
    expect(results).toHaveLength(2)
    expect(results[0]).toEqual({
      title: '导数 例题',
      url: 'https://example.com/a?x=1&y=2',
      snippet: '导数的几何意义是函数图像切线的斜率。'
    })
    expect(results[1].url).toBe('https://example.org/b')
  })

  it('searches with the requested query and limit using an injectable fetch', async () => {
    let requestedUrl = ''
    const results = await searchWeb('函数的导数', {
      limit: 1,
      searchUrl: (query) => `https://search.test/?q=${encodeURIComponent(query)}`,
      fetchImpl: (async (input: RequestInfo | URL) => {
        requestedUrl = String(input)
        return new Response(HTML, { status: 200 })
      }) as typeof fetch
    })
    expect(requestedUrl).toBe('https://search.test/?q=' + encodeURIComponent('函数的导数'))
    expect(results).toHaveLength(1)
    expect(results[0].title).toBe('导数 例题')
  })

  it('rejects empty queries and unsuccessful responses', async () => {
    await expect(searchWeb('   ')).rejects.toThrow(/检索关键词/)
    await expect(
      searchWeb('导数', {
        fetchImpl: (async () => new Response('', { status: 503 })) as typeof fetch
      })
    ).rejects.toThrow(/HTTP 503/)
  })
})
