import { describe, expect, it } from 'vitest'
import { ImportError, type ParsedImport } from '../src/core/importers/types'
import {
  fetchVideoUrl,
  isVideoPageUrl,
  type VideoUrlParsedImport
} from '../src/core/importers/video-url'

// All tests use synthetic strings and an injected fetch: no network access.

const BVID = 'BV1xx411c7mD'
const VIDEO_URL = `https://www.bilibili.com/video/${BVID}`

const SUBTITLE_ZH_SRT = [
  '1',
  '00:00:01,000 --> 00:00:03,000',
  '第一条字幕',
  '',
  '2',
  '00:00:04,000 --> 00:00:06,000',
  '第二条字幕',
  ''
].join('\n')

const SUBTITLE_ONE = ['1', '00:00:00,000 --> 00:00:01,000', '中文主字幕', ''].join('\n')
const SUBTITLE_TWO = ['1', '00:00:00,000 --> 00:00:01,000', '中文字幕二', ''].join('\n')

type FetchCall = { url: string; init?: RequestInit }

function stubFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response): {
  impl: typeof fetch
  calls: FetchCall[]
} {
  const calls: FetchCall[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, init })
    return await handler(url, init)
  }) as unknown as typeof fetch
  return { impl, calls }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function viewData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bvid: BVID,
    aid: 12345,
    title: '测试视频',
    desc: '这是视频简介',
    owner: { name: '测试UP主' },
    pubdate: 1700000000,
    duration: 125,
    cid: 987654,
    pages: [{ cid: 987654, page: 1, part: 'P1', duration: 125 }],
    ...overrides
  }
}

function viewResponse(overrides: Record<string, unknown> = {}): Response {
  return jsonResponse({ code: 0, message: '0', data: viewData(overrides) })
}

function playerResponse(subtitles: unknown[]): Response {
  return jsonResponse({ code: 0, message: '0', data: { subtitle: { subtitles } } })
}

async function captureError(promise: Promise<unknown>): Promise<ImportError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ImportError)
    return error as ImportError
  }
  throw new Error('预期 fetchVideoUrl 抛出错误，但它成功了')
}

function assertVideoImportShape(result: ParsedImport): void {
  expect(result.kind).toBe('video')
  expect(result.sourceKind).toBe('video')
  expect(result.mimeType).toBe('text/plain')
  expect(result.images).toEqual([])
  expect(result.pages[0]?.page).toBe(1)
  expect(result.pages[0]?.text).toBe(result.text)
}

describe('isVideoPageUrl', () => {
  it('accepts Bilibili video pages on www/mobile and with query/hash', () => {
    expect(isVideoPageUrl(VIDEO_URL)).toBe(true)
    expect(isVideoPageUrl(`${VIDEO_URL}?p=1&spm_id_from=333.999`)).toBe(true)
    expect(isVideoPageUrl(`${VIDEO_URL}/`)).toBe(true)
    expect(isVideoPageUrl(`${VIDEO_URL}#reply`)).toBe(true)
    expect(isVideoPageUrl(`https://m.bilibili.com/video/${BVID}`)).toBe(true)
    expect(isVideoPageUrl('https://bilibili.com/video/BV1xx411c7mD')).toBe(true)
    expect(isVideoPageUrl('http://www.bilibili.com/video/av12345')).toBe(true)
    // A missing scheme is tolerated.
    expect(isVideoPageUrl(`www.bilibili.com/video/${BVID}`)).toBe(true)
  })

  it('rejects short links, non-video pages, other hosts and invalid input', () => {
    expect(isVideoPageUrl('https://b23.tv/abc123')).toBe(false)
    expect(isVideoPageUrl('https://www.bilibili.com/video/')).toBe(false)
    expect(isVideoPageUrl('https://www.bilibili.com/video/BV')).toBe(false)
    expect(isVideoPageUrl('https://www.bilibili.com/video/av')).toBe(false)
    expect(isVideoPageUrl('https://www.bilibili.com/bangumi/play/ep1')).toBe(false)
    expect(isVideoPageUrl('https://www.bilibili.com/read/cv1')).toBe(false)
    expect(isVideoPageUrl('https://space.bilibili.com/1')).toBe(false)
    expect(isVideoPageUrl(`https://example.com/video/${BVID}`)).toBe(false)
    expect(isVideoPageUrl(`ftp://www.bilibili.com/video/${BVID}`)).toBe(false)
    expect(isVideoPageUrl('javascript:alert(1)')).toBe(false)
    expect(isVideoPageUrl('')).toBe(false)
    expect(isVideoPageUrl('   ')).toBe(false)
    expect(isVideoPageUrl(null as unknown as string)).toBe(false)
  })
})

describe('fetchVideoUrl', () => {
  it('parses view + player + subtitle, picking the Chinese track and normalizing // URLs', async () => {
    const { impl, calls } = stubFetch((url) => {
      if (url.startsWith('https://api.bilibili.com/x/web-interface/view?')) return viewResponse()
      if (url.startsWith('https://api.bilibili.com/x/player/v2?')) {
        return playerResponse([
          { lan: 'zh-CN', lan_doc: '中文（中国）', subtitle_url: '//sub.example/zh.srt' }
        ])
      }
      if (url === 'https://sub.example/zh.srt') return new Response(SUBTITLE_ZH_SRT, { status: 200 })
      throw new Error(`unexpected fetch: ${url}`)
    })

    const result = await fetchVideoUrl(VIDEO_URL, { fetchImpl: impl })

    expect(result.title).toBe('测试视频')
    expect(result.author).toBe('测试UP主')
    expect(result.publishedAt).toBe('2023-11-14T22:13:20.000Z')
    expect(result.finalUrl).toBe(`https://www.bilibili.com/video/${BVID}`)
    expect(result.text).toBe('第一条字幕第二条字幕')
    expect(result.warnings).toEqual([])
    assertVideoImportShape(result)
    expect((result as VideoUrlParsedImport).durationSeconds).toBe(125)

    // view + player + one subtitle body
    expect(calls).toHaveLength(3)
    expect(calls[0].url).toBe(
      `https://api.bilibili.com/x/web-interface/view?bvid=${BVID}`
    )
    expect(calls[1].url).toBe(
      `https://api.bilibili.com/x/player/v2?cid=987654&bvid=${BVID}`
    )
    // Protocol-relative subtitle_url was upgraded to https.
    expect(calls[2].url).toBe('https://sub.example/zh.srt')

    for (const call of calls) {
      const headers = new Headers(call.init?.headers)
      expect(headers.get('referer')).toBe('https://www.bilibili.com/')
      expect(headers.get('user-agent')).toMatch(/^Mozilla\/5\.0/)
      expect(headers.get('accept-language')).toBeTruthy()
    }
  })

  it('keeps the description and warns when there are no public subtitles (av URL)', async () => {
    const { impl, calls } = stubFetch((url) => {
      if (url.startsWith('https://api.bilibili.com/x/web-interface/view?')) return viewResponse()
      if (url.startsWith('https://api.bilibili.com/x/player/v2?')) return playerResponse([])
      throw new Error(`unexpected fetch: ${url}`)
    })

    const result = await fetchVideoUrl('https://www.bilibili.com/video/av12345?p=1', {
      fetchImpl: impl
    })

    expect(calls[0].url).toBe('https://api.bilibili.com/x/web-interface/view?aid=12345')
    expect(calls[1].url).toBe(`https://api.bilibili.com/x/player/v2?cid=987654&bvid=${BVID}`)
    expect(calls).toHaveLength(2)

    expect(result.text).toBe('这是视频简介')
    expect(result.pages).toEqual([{ page: 1, text: '这是视频简介' }])
    expect(result.warnings).toEqual(['未找到公开字幕，仅保留视频简介'])
    expect(result.finalUrl).toBe(`https://www.bilibili.com/video/${BVID}`)
    assertVideoImportShape(result)
  })

  it('falls back to the description when a subtitle track cannot be fetched', async () => {
    const { impl } = stubFetch((url) => {
      if (url.startsWith('https://api.bilibili.com/x/web-interface/view?')) return viewResponse()
      if (url.startsWith('https://api.bilibili.com/x/player/v2?')) {
        return playerResponse([
          { lan: 'zh-CN', lan_doc: '中文（中国）', subtitle_url: '//sub.example/zh.srt' }
        ])
      }
      if (url === 'https://sub.example/zh.srt') {
        return new Response('forbidden', { status: 403 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const result = await fetchVideoUrl(VIDEO_URL, { fetchImpl: impl })

    expect(result.text).toBe('这是视频简介')
    expect(result.warnings).toEqual(['未找到公开字幕，仅保留视频简介'])
    assertVideoImportShape(result)
  })

  it('falls back to the description when the player API returns a non-zero code', async () => {
    const { impl } = stubFetch((url) => {
      if (url.startsWith('https://api.bilibili.com/x/web-interface/view?')) return viewResponse()
      if (url.startsWith('https://api.bilibili.com/x/player/v2?')) {
        return jsonResponse({ code: -400, message: 'bad cid' })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const result = await fetchVideoUrl(VIDEO_URL, { fetchImpl: impl })

    expect(result.text).toBe('这是视频简介')
    expect(result.warnings).toEqual(['未找到公开字幕，仅保留视频简介'])
  })

  it('sorts Chinese tracks first, takes at most two, and ignores other tracks', async () => {
    const { impl, calls } = stubFetch((url) => {
      if (url.startsWith('https://api.bilibili.com/x/web-interface/view?')) return viewResponse()
      if (url.startsWith('https://api.bilibili.com/x/player/v2?')) {
        return playerResponse([
          { lan: 'en-US', lan_doc: 'English', subtitle_url: '//sub.example/en.vtt' },
          { lan: 'zh-CN', lan_doc: '中文（中国）', subtitle_url: '//sub.example/zh-cn.srt' },
          { lan: 'zh-Hans', lan_doc: '中文（简体）', subtitle_url: 'https://sub.example/zh-hans.srt' },
          { lan: 'ai-zh', lan_doc: '中文（自动生成）', subtitle_url: '//sub.example/ai-zh.srt' }
        ])
      }
      if (url === 'https://sub.example/zh-cn.srt') return new Response(SUBTITLE_ONE)
      if (url === 'https://sub.example/zh-hans.srt') return new Response(SUBTITLE_TWO)
      throw new Error(`unexpected fetch: ${url}`)
    })

    const result = await fetchVideoUrl(VIDEO_URL, { fetchImpl: impl })

    const subtitleCalls = calls
      .map((call) => call.url)
      .filter((url) => url.startsWith('https://sub.example/'))
    expect(subtitleCalls).toEqual([
      'https://sub.example/zh-cn.srt',
      'https://sub.example/zh-hans.srt'
    ])
    expect(calls.map((call) => call.url)).not.toContain('https://sub.example/en.vtt')
    expect(calls.map((call) => call.url)).not.toContain('https://sub.example/ai-zh.srt')
    expect(result.text).toBe('中文主字幕\n\n中文字幕二')
    expect(result.warnings).toEqual([])
  })

  it('deduplicates repeated track URLs and identical subtitle text', async () => {
    const { impl, calls } = stubFetch((url) => {
      if (url.startsWith('https://api.bilibili.com/x/web-interface/view?')) return viewResponse()
      if (url.startsWith('https://api.bilibili.com/x/player/v2?')) {
        return playerResponse([
          { lan: 'zh-CN', lan_doc: '中文（中国）', subtitle_url: '//sub.example/zh.srt' },
          { lan: 'zh-CN', lan_doc: '中文重复', subtitle_url: 'https://sub.example/zh.srt' },
          { lan: 'zh-Hans', lan_doc: '中文（简体）', subtitle_url: '//sub.example/zh2.srt' }
        ])
      }
      if (url === 'https://sub.example/zh.srt' || url === 'https://sub.example/zh2.srt') {
        return new Response(SUBTITLE_ONE)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const result = await fetchVideoUrl(VIDEO_URL, { fetchImpl: impl })

    // The duplicate URL is fetched only once, and identical text appears once.
    expect(
      calls.map((call) => call.url).filter((url) => url.startsWith('https://sub.example/'))
    ).toEqual(['https://sub.example/zh.srt', 'https://sub.example/zh2.srt'])
    expect(result.text).toBe('中文主字幕')
    expect(result.warnings).toEqual([])
  })

  it('parses Bilibili JSON subtitle files with a body array', async () => {
    const { impl } = stubFetch((url) => {
      if (url.startsWith('https://api.bilibili.com/x/web-interface/view?')) return viewResponse()
      if (url.startsWith('https://api.bilibili.com/x/player/v2?')) {
        return playerResponse([
          { lan: 'zh-CN', lan_doc: '中文（中国）', subtitle_url: '//sub.example/zh.json' }
        ])
      }
      if (url === 'https://sub.example/zh.json') {
        return jsonResponse({
          body: [
            { from: 1, to: 2, content: '甲' },
            { from: 2.5, to: 3, content: '乙' }
          ]
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const result = await fetchVideoUrl(VIDEO_URL, { fetchImpl: impl })

    expect(result.text).toBe('甲乙')
    expect(result.warnings).toEqual([])
  })
})

describe('fetchVideoUrl errors', () => {
  it('rejects unsupported URLs before making any request', async () => {
    const { impl, calls } = stubFetch(() => {
      throw new Error('fetch must not be called for unsupported URLs')
    })

    const unsupported = [
      'https://www.bilibili.com/video/avxyz',
      'https://www.bilibili.com/bangumi/play/ep123',
      'https://www.bilibili.com/read/cv123',
      'https://b23.tv/abcdef',
      'https://example.com/video/BV1xx411c7mD',
      'ftp://www.bilibili.com/video/BV1xx411c7mD',
      '',
      'not a url'
    ]
    for (const url of unsupported) {
      const error = await captureError(fetchVideoUrl(url, { fetchImpl: impl }))
      expect(error.code).toBe('UNSUPPORTED_URL')
      expect(error.message).toContain('b23.tv')
    }
    expect(calls).toHaveLength(0)
  })

  it('maps a non-zero view API code to API_ERROR', async () => {
    const { impl } = stubFetch(() => jsonResponse({ code: -404, message: '啥都木有' }))

    const error = await captureError(fetchVideoUrl(VIDEO_URL, { fetchImpl: impl }))

    expect(error.code).toBe('API_ERROR')
    expect(error.message).toContain('code -404')
    expect(error.message).toContain('啥都木有')
  })

  it('maps HTTP 403 to HTTP_ERROR', async () => {
    const { impl } = stubFetch(() => new Response('forbidden', { status: 403 }))

    const error = await captureError(fetchVideoUrl(VIDEO_URL, { fetchImpl: impl }))

    expect(error.code).toBe('HTTP_ERROR')
    expect(error.message).toContain('403')
  })

  it('maps invalid JSON to PARSE_ERROR', async () => {
    const { impl } = stubFetch(
      () =>
        new Response('<html>not json</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })
    )

    const error = await captureError(fetchVideoUrl(VIDEO_URL, { fetchImpl: impl }))

    expect(error.code).toBe('PARSE_ERROR')
    expect(error.message).toContain('JSON')
  })

  it('maps a timeout to TIMEOUT', async () => {
    const hangingFetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (!signal) return
        if (signal.aborted) {
          reject(new Error('aborted'))
          return
        }
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })) as unknown as typeof fetch

    const error = await captureError(
      fetchVideoUrl(VIDEO_URL, { fetchImpl: hangingFetch, timeoutMs: 10 })
    )

    expect(error.code).toBe('TIMEOUT')
    expect(error.message).toContain('超时')
  })
})
