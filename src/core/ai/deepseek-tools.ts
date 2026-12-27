/**
 * DeepSeek official tool APIs (OCR / Speech-to-Text).
 *
 * These endpoints are separate from the OpenAI-compatible chat API:
 *   POST https://api.deepseek.com/v1/tools/ocr
 *   POST https://api.deepseek.com/v1/tools/asr
 *
 * See https://api-docs.deepseek.com/guides/ocr/ and
 * https://api-docs.deepseek.com/guides/asr/.
 */
import {
  DEFAULT_DEEPSEEK_BASE_URL,
  extractApiErrorMessage,
  isAbortError,
  isRecord,
  mapHttpStatusToErrorCode,
  readResponseText,
  redactSecret,
  truncateText,
  type FetchLike
} from './provider'
import { ProviderError } from './types'

export const DEEPSEEK_OCR_PATH = '/v1/tools/ocr'
export const DEEPSEEK_ASR_PATH = '/v1/tools/asr'
export const DEEPSEEK_OCR_TIMEOUT_MS = 180_000
export const DEEPSEEK_ASR_TIMEOUT_MS = 600_000
export const DEEPSEEK_OCR_MAX_BYTES = 100 * 1024 * 1024
export const DEEPSEEK_ASR_MAX_BYTES = 8 * 1024 * 1024
export const DEEPSEEK_ASR_MAX_SECONDS = 120

export type OcrPurpose = 'text_recognition' | 'rich_layout_recognition'

export interface OcrPage {
  index: number
  text: string
  finishReason?: string
}

export interface OcrResult {
  id: string
  purpose: string
  pageCount: number
  pages: OcrPage[]
}

export interface AsrResult {
  requestId: string
  text: string
  durationMs: number
}

export interface DeepSeekToolOptions {
  apiKey: string
  baseUrl?: string
  fetchImpl?: FetchLike
  signal?: AbortSignal
  timeoutMs?: number
}

export interface RecognizeOptions extends DeepSeekToolOptions {
  fileName: string
  mimeType: string
  data: Uint8Array
  purpose?: OcrPurpose
}

export interface TranscribeOptions extends DeepSeekToolOptions {
  fileName: string
  mimeType: string
  data: Uint8Array
}

/**
 * Resolve a DeepSeek tool URL. Accepts the public base URL, a `/v1` base,
 * or a full `/chat/completions` URL for convenience.
 */
export function resolveDeepSeekToolUrl(baseUrl: string | undefined, tool: 'ocr' | 'asr'): string {
  let base = (typeof baseUrl === 'string' ? baseUrl.trim() : '') || DEFAULT_DEEPSEEK_BASE_URL
  base = base.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '')
  if (base.endsWith('/v1')) return `${base}/tools/${tool}`
  return `${base}/v1/tools/${tool}`
}

function requireApiKey(options: DeepSeekToolOptions): string {
  const apiKey = typeof options?.apiKey === 'string' ? options.apiKey.trim() : ''
  if (!apiKey) throw new ProviderError('AUTH', '缺少 DeepSeek API Key（请在设置中配置）。')
  return apiKey
}

function effectiveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function mapToolTransportError(
  err: unknown,
  apiKey: string,
  timeoutMs: number,
  externalAborted: boolean,
  timedOut: boolean
): ProviderError {
  if (err instanceof ProviderError) return err
  if (timedOut) return new ProviderError('TIMEOUT', `DeepSeek 工具请求超时（${timeoutMs}ms）。`)
  if (externalAborted) return new ProviderError('USER_ABORT', 'DeepSeek 工具请求已取消。')
  if (isAbortError(err)) return new ProviderError('TIMEOUT', 'DeepSeek 工具请求被中止。')
  if (err instanceof TypeError) {
    return new ProviderError(
      'NETWORK',
      `DeepSeek 工具网络请求失败：${truncateText(redactSecret(err.message || 'fetch failed', apiKey), 300)}`
    )
  }
  const message = err instanceof Error ? err.message : String(err)
  return new ProviderError('UNKNOWN', `DeepSeek 工具请求失败：${truncateText(redactSecret(message, apiKey), 300)}`)
}

function parseJsonObjectAfterNewlines(raw: string): Record<string, unknown> {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw new ProviderError('INVALID_JSON', 'DeepSeek 工具返回了无法解析的 json 响应体。')
  }
  if (!isRecord(data)) throw new ProviderError('INVALID_JSON', 'DeepSeek 工具响应体不是 json 对象。')
  if (isRecord(data.error)) {
    const code = typeof data.error.code === 'string' ? data.error.code : ''
    const message = extractApiErrorMessage(raw)
    const errorCode = /timeout/i.test(`${code} ${message}`) ? 'TIMEOUT' : 'SERVER'
    throw new ProviderError(errorCode, `DeepSeek 工具请求失败：${truncateText(message || '服务返回错误', 500)}`)
  }
  return data
}

async function multipartRequest(
  options: DeepSeekToolOptions,
  endpoint: string,
  fields: Record<string, string>,
  file: { fileName: string; mimeType: string; data: Uint8Array },
  fallbackTimeoutMs: number
): Promise<Record<string, unknown>> {
  const apiKey = requireApiKey(options)
  if (options.signal?.aborted) throw new ProviderError('USER_ABORT', 'DeepSeek 工具请求已取消。')
  if (typeof globalThis.fetch !== 'function' && !options.fetchImpl) {
    throw new ProviderError('UNKNOWN', '当前运行环境不支持 fetch，无法调用 DeepSeek。')
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const timeoutMs = effectiveTimeout(options.timeoutMs, fallbackTimeoutMs)

  const form = new FormData()
  if (fields.purpose !== undefined) form.set('purpose', fields.purpose)
  const bytes = new Uint8Array(file.data)
  form.set('file', new Blob([bytes], { type: file.mimeType || 'application/octet-stream' }), file.fileName)

  const controller = new AbortController()
  let timedOut = false
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          controller.abort()
        }, timeoutMs)
      : undefined
  const onExternalAbort = (): void => controller.abort()
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })

  try {
    let response: Response
    let rawBody: string
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: controller.signal
      })
      rawBody = await readResponseText(response)
    } catch (err) {
      throw mapToolTransportError(err, apiKey, timeoutMs, options.signal?.aborted === true, timedOut)
    }

    const status = typeof response.status === 'number' ? response.status : 0
    const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300
    if (!ok) {
      const apiMessage = redactSecret(extractApiErrorMessage(rawBody), apiKey)
      const code = mapHttpStatusToErrorCode(status, apiMessage)
      throw new ProviderError(code, `DeepSeek 工具请求失败（HTTP ${status || '?'}）${apiMessage ? `：${apiMessage}` : ''}`, {
        status: status || undefined
      })
    }

    return parseJsonObjectAfterNewlines(rawBody)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined
}

/**
 * Recognize OCR text page by page. The uploaded file is not stored by the
 * DeepSeek Files API and is not passed to a chat model.
 */
export async function recognizeFile(options: RecognizeOptions): Promise<OcrResult> {
  if (!options.data || options.data.byteLength === 0) {
    throw new ProviderError('INVALID_REQUEST', '待识别文件为空。')
  }
  if (options.data.byteLength > DEEPSEEK_OCR_MAX_BYTES) {
    throw new ProviderError('INVALID_REQUEST', '文件超过 OCR 单文件 100 MiB 限制。')
  }
  const endpoint = resolveDeepSeekToolUrl(options.baseUrl, 'ocr')
  const data = await multipartRequest(
    options,
    endpoint,
    { purpose: options.purpose ?? 'text_recognition' },
    options,
    DEEPSEEK_OCR_TIMEOUT_MS
  )

  const rawPages = Array.isArray(data.pages) ? data.pages : []
  const pages: OcrPage[] = []
  for (const [position, raw] of rawPages.entries()) {
    if (!isRecord(raw)) continue
    const text = typeof raw.text === 'string' ? raw.text : ''
    pages.push({
      index: optionalNumber(raw.index) ?? position,
      text,
      ...(typeof raw.finish_reason === 'string' ? { finishReason: raw.finish_reason } : {})
    })
  }
  if (pages.length === 0) {
    throw new ProviderError('EMPTY_CONTENT', 'DeepSeek OCR 没有返回任何页面文本。')
  }
  if (!pages.some((page) => page.text.trim() !== '')) {
    throw new ProviderError('EMPTY_CONTENT', 'DeepSeek OCR 返回了空文本。')
  }

  const pageCount = optionalNumber(data.page_count) ?? pages.length
  const id = typeof data.id === 'string' ? data.id : ''
  const purpose = typeof data.purpose === 'string' ? data.purpose : (options.purpose ?? 'text_recognition')
  return { id, purpose, pageCount: Math.max(pageCount, pages.length), pages }
}

/**
 * Transcribe a 16-bit PCM WAV or Ogg Opus file. DeepSeek currently accepts one
 * file per request, at most 8 MiB and 120 seconds, with no streaming.
 */
export async function transcribeFile(options: TranscribeOptions): Promise<AsrResult> {
  if (!options.data || options.data.byteLength === 0) {
    throw new ProviderError('INVALID_REQUEST', '待转写音频为空。')
  }
  if (options.data.byteLength > DEEPSEEK_ASR_MAX_BYTES) {
    throw new ProviderError('INVALID_REQUEST', '音频超过 DeepSeek ASR 单文件 8 MiB 限制，请压缩或切分后再试。')
  }
  const endpoint = resolveDeepSeekToolUrl(options.baseUrl, 'asr')
  const data = await multipartRequest(options, endpoint, {}, options, DEEPSEEK_ASR_TIMEOUT_MS)

  if (typeof data.text !== 'string') {
    throw new ProviderError('INVALID_JSON', 'DeepSeek ASR 响应缺少 text 字段。')
  }
  if (data.text.trim() === '') {
    throw new ProviderError('EMPTY_CONTENT', 'DeepSeek ASR 返回了空转写。')
  }
  return {
    requestId: typeof data.request_id === 'string' ? data.request_id : '',
    text: data.text,
    durationMs: optionalNumber(data.duration_ms) ?? 0
  }
}

