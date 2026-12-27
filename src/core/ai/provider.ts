import { ProviderError, type ProviderErrorCode } from './types'

export * from './types'

export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com'
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash'
/** Long-form note organization can take well over a minute; give the API room to finish. */
export const DEFAULT_DEEPSEEK_TIMEOUT_MS = 180_000

/**
 * Normalize a user-supplied API base URL. Custom OpenAI-compatible relays are
 * commonly served over plain HTTP inside a LAN or tunnel, so both schemes are
 * accepted; the settings UI warns explicitly before an insecure URL is used.
 * Credentials, query strings and fragments are rejected to keep the endpoint
 * unambiguous and avoid leaking secrets through URLs.
 */
export function normalizeApiBaseUrl(raw: string): string {
  const trimmed = (typeof raw === 'string' ? raw : '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error('Base URL 必须以 http:// 或 https:// 开头')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Base URL 格式无效，请填写完整的服务地址')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Base URL 不能包含用户名或密码')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Base URL 不能包含查询参数或锚点')
  }
  return parsed.toString().replace(/\/+$/, '')
}

/** True when a non-loopback API endpoint would send the key in cleartext. */
export function isInsecureApiBaseUrl(raw: string): boolean {
  try {
    const parsed = new URL((raw || '').trim())
    if (parsed.protocol !== 'http:') return false
    return !['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/** Minimal fetch signature accepted by providers (easy to stub in tests). */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Resolve the chat completions endpoint from a base URL.
 * Accepts `https://api.deepseek.com`, `.../v1`, and a full `.../chat/completions`
 * URL without duplicating the suffix.
 */
export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = (typeof baseUrl === 'string' ? baseUrl : '').trim().replace(/\/+$/, '')
  const base = trimmed || DEFAULT_DEEPSEEK_BASE_URL
  if (/\/chat\/completions$/i.test(base)) return base
  return `${base}/chat/completions`
}

/** Replace an API key (and any literal bearer token) in text before it reaches an error message. */
export function redactSecret(text: string, secret?: string): string {
  let out = text
  if (secret) out = out.split(secret).join('[REDACTED]')
  return out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars))}…`
}

/** Rough token estimate from character length; deterministic and dependency free. */
export function estimateTokens(text: string): number {
  if (!text) return 0
  const chars = Array.from(text).length
  return Math.max(1, Math.ceil(chars / 4))
}

/** True when an API error message looks like a content-policy / moderation rejection. */
export function looksLikeContentFilter(message: string): boolean {
  return /content[\s_-]*(filter|policy|moderation)|content_filter|moderation|safety|inappropriate|sensitive content|content (violation|blocked)|内容(审核|过滤|安全|违规)|敏感内容|违规内容|不当内容/i.test(
    message
  )
}

/** Map an HTTP failure status (plus API error text) to a ProviderErrorCode. */
export function mapHttpStatusToErrorCode(status: number, message = ''): ProviderErrorCode {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 402) return 'BUDGET_EXCEEDED'
  if (status === 404) return 'MODEL_UNAVAILABLE'
  if (status === 408) return 'TIMEOUT'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400 || status === 422) {
    return looksLikeContentFilter(message) ? 'CONTENT_FILTER' : 'INVALID_REQUEST'
  }
  if (status >= 500) return 'SERVER'
  if (status >= 400) return 'INVALID_REQUEST'
  return 'UNKNOWN'
}

/** Extract a concise human message from a provider error response body. */
export function extractApiErrorMessage(bodyText: string): string {
  const trimmed = bodyText.trim()
  if (!trimmed) return ''
  try {
    const data: unknown = JSON.parse(trimmed)
    if (isRecord(data)) {
      if (isRecord(data.error)) {
        if (typeof data.error.message === 'string') return truncateText(data.error.message, 500)
        if (typeof data.error.msg === 'string') return truncateText(data.error.msg, 500)
        if (typeof data.error.code === 'string') return truncateText(data.error.code, 500)
        if (typeof data.error.type === 'string') return truncateText(data.error.type, 500)
      }
      if (typeof data.message === 'string') return truncateText(data.message, 500)
      if (typeof data.msg === 'string') return truncateText(data.msg, 500)
      if (typeof data.error === 'string') return truncateText(data.error, 500)
    }
  } catch {
    // Not JSON; fall through to the raw (truncated) body.
  }
  return truncateText(trimmed, 500)
}

/** Read a response body as text, tolerating minimal fetch stubs that only implement json(). */
export async function readResponseText(res: Response): Promise<string> {
  const candidate = res as unknown as {
    text?: () => Promise<string>
    json?: () => Promise<unknown>
  }
  if (typeof candidate.text === 'function') {
    try {
      return await candidate.text()
    } catch (err) {
      // An aborted body is a timeout/user abort, not a malformed API payload.
      if (isAbortError(err)) throw err
      // Fall through and try json() once for minimal fetch stubs.
    }
  }
  if (typeof candidate.json === 'function') {
    try {
      return JSON.stringify(await candidate.json())
    } catch {
      return ''
    }
  }
  return ''
}

export function isAbortError(err: unknown): boolean {
  if (!isRecord(err)) return false
  return err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.name === 'TimeoutError'
}

/** Convert an unknown thrown value into a ProviderError without leaking secrets. */
export function toProviderError(err: unknown, secret?: string): ProviderError {
  if (err instanceof ProviderError) return err
  const message = err instanceof Error ? err.message : String(err)
  return new ProviderError('UNKNOWN', redactSecret(truncateText(message, 500), secret))
}
