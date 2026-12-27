import { describe, expect, it } from 'vitest'
import {
  DEEPSEEK_ASR_MAX_BYTES,
  recognizeFile,
  resolveDeepSeekToolUrl,
  transcribeFile
} from '../src/core/ai/deepseek-tools'
import type { FetchLike } from '../src/core/ai/provider'
import { ProviderError } from '../src/core/ai/types'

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

const API_KEY = 'sk-test-secret-123'

describe('DeepSeek tool URL resolution', () => {
  it('accepts the public base, a /v1 base, and a chat completions URL', () => {
    expect(resolveDeepSeekToolUrl('https://api.deepseek.com', 'ocr')).toBe('https://api.deepseek.com/v1/tools/ocr')
    expect(resolveDeepSeekToolUrl('https://api.deepseek.com/v1/', 'asr')).toBe('https://api.deepseek.com/v1/tools/asr')
    expect(resolveDeepSeekToolUrl('https://api.deepseek.com/v1/chat/completions', 'ocr')).toBe(
      'https://api.deepseek.com/v1/tools/ocr'
    )
    expect(resolveDeepSeekToolUrl('', 'ocr')).toBe('https://api.deepseek.com/v1/tools/ocr')
  })
})

describe('recognizeFile (OCR)', () => {
  it('posts multipart file + purpose and parses pages', async () => {
    const fetch = stubFetch(async () =>
      new Response(
        '\n' +
          JSON.stringify({
            id: 'ocr_1',
            purpose: 'rich_layout_recognition',
            page_count: 2,
            pages: [
              { index: 0, text: '<｜ref｜>第一页<｜/ref｜>', finish_reason: 'stop' },
              { index: 1, text: '第二页', finish_reason: 'length' }
            ]
          }),
        { status: 200 }
      )
    )

    const result = await recognizeFile({
      apiKey: API_KEY,
      baseUrl: 'https://api.deepseek.com/v1',
      fileName: 'scan.pdf',
      mimeType: 'application/pdf',
      data: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      purpose: 'rich_layout_recognition',
      fetchImpl: fetch
    })

    expect(fetch.calls).toHaveLength(1)
    expect(fetch.calls[0].url).toBe('https://api.deepseek.com/v1/tools/ocr')
    const headers = new Headers(fetch.calls[0].init?.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`)
    const form = fetch.calls[0].init?.body as FormData
    expect(form.get('purpose')).toBe('rich_layout_recognition')
    const file = form.get('file') as File
    expect(file.name).toBe('scan.pdf')
    expect(file.type).toBe('application/pdf')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([0x25, 0x50, 0x44, 0x46]))
    expect(result).toMatchObject({
      id: 'ocr_1',
      purpose: 'rich_layout_recognition',
      pageCount: 2,
      pages: [
        { index: 0, text: '<｜ref｜>第一页<｜/ref｜>', finishReason: 'stop' },
        { index: 1, text: '第二页', finishReason: 'length' }
      ]
    })
  })

  it('defaults to text_recognition and rejects an empty page list', async () => {
    const fetch = stubFetch(() =>
      new Response(JSON.stringify({ id: 'ocr_2', purpose: 'text_recognition', page_count: 0, pages: [] }), { status: 200 })
    )
    await expect(
      recognizeFile({
        apiKey: API_KEY,
        fileName: 'image.png',
        mimeType: 'image/png',
        data: new Uint8Array([1]),
        fetchImpl: fetch
      })
    ).rejects.toMatchObject({ code: 'EMPTY_CONTENT' })
    const form = fetch.calls[0].init?.body as FormData
    expect(form.get('purpose')).toBe('text_recognition')
  })
})

describe('transcribeFile (ASR)', () => {
  it('posts only the file and returns text + duration', async () => {
    const fetch = stubFetch(() =>
      new Response(
        JSON.stringify({ request_id: 'asr_1', text: '这是一段转写。', duration_ms: 3000 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    const result = await transcribeFile({
      apiKey: API_KEY,
      fileName: 'speech.ogg',
      mimeType: 'audio/ogg',
      data: new Uint8Array([0x4f, 0x67, 0x67, 0x53]),
      fetchImpl: fetch
    })
    expect(fetch.calls[0].url).toBe('https://api.deepseek.com/v1/tools/asr')
    const form = fetch.calls[0].init?.body as FormData
    expect(form.get('purpose')).toBeNull()
    expect((form.get('file') as File).name).toBe('speech.ogg')
    expect(result).toEqual({ requestId: 'asr_1', text: '这是一段转写。', durationMs: 3000 })
  })

  it('rejects files above the 8 MiB ASR limit before uploading', async () => {
    const fetch = stubFetch(() => new Response('{}', { status: 200 }))
    await expect(
      transcribeFile({
        apiKey: API_KEY,
        fileName: 'big.wav',
        mimeType: 'audio/wav',
        data: new Uint8Array(DEEPSEEK_ASR_MAX_BYTES + 1),
        fetchImpl: fetch
      })
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(fetch.calls).toHaveLength(0)
  })
})

describe('DeepSeek tool errors', () => {
  it('maps HTTP status and redacts the API key', async () => {
    const fetch = stubFetch(
      () =>
        new Response(JSON.stringify({ error: { message: `bad key ${API_KEY}` } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        })
    )
    try {
      await recognizeFile({
        apiKey: API_KEY,
        fileName: 'a.png',
        mimeType: 'image/png',
        data: new Uint8Array([1]),
        fetchImpl: fetch
      })
      throw new Error('expected failure')
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError)
      const providerError = error as ProviderError
      expect(providerError.code).toBe('AUTH')
      expect(providerError.message).not.toContain(API_KEY)
      expect(providerError.message).toContain('[REDACTED]')
    }
  })

  it('maps an error object returned with HTTP 200', async () => {
    const fetch = stubFetch(
      () =>
        new Response(
          JSON.stringify({ error: { code: 'gateway_timeout_error', message: 'upstream timeout' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    )
    await expect(
      transcribeFile({
        apiKey: API_KEY,
        fileName: 'a.wav',
        mimeType: 'audio/wav',
        data: new Uint8Array([1]),
        fetchImpl: fetch
      })
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
  })

  it('requires an API key', async () => {
    const fetch = stubFetch(() => new Response('{}', { status: 200 }))
    await expect(
      transcribeFile({
        apiKey: ' ',
        fileName: 'a.wav',
        mimeType: 'audio/wav',
        data: new Uint8Array([1]),
        fetchImpl: fetch
      })
    ).rejects.toMatchObject({ code: 'AUTH' })
    expect(fetch.calls).toHaveLength(0)
  })
})
