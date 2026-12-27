import {
  ProviderError,
  type ChatRequest,
  type ChatResponse,
  type ChatMessage,
  type ProviderAdapter,
  type ProviderUsage
} from './types'
import {
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_DEEPSEEK_MODEL,
  DEFAULT_DEEPSEEK_TIMEOUT_MS,
  extractApiErrorMessage,
  isAbortError,
  isRecord,
  mapHttpStatusToErrorCode,
  readResponseText,
  redactSecret,
  resolveChatCompletionsUrl,
  truncateText,
  type FetchLike
} from './provider'

export * from './types'

export interface DeepSeekProviderOptions {
  apiKey: string
  /** Defaults to https://api.deepseek.com. `/v1` suffixes and full endpoints are accepted. */
  baseUrl?: string
  /** Defaults to deepseek-flash. */
  model?: string
  /** Injectable fetch implementation, mainly for tests. */
  fetchImpl?: FetchLike
  /** Per-request timeout in milliseconds. Defaults to 60000. */
  timeoutMs?: number
  /**
   * Optional reasoning-effort hint for OpenAI-compatible reasoning relays.
   * "auto" omits the field so the provider keeps its own default.
   */
  reasoningEffort?: 'auto' | 'low' | 'medium' | 'high'
}

function optionalTokenCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.floor(value))
}

function tokenCount(value: unknown): number {
  return optionalTokenCount(value) ?? 0
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/**
 * DeepSeek (OpenAI-compatible chat completions) adapter.
 * The API key only ever appears in the Authorization header — never in
 * error messages or logs.
 */
export class DeepSeekProvider implements ProviderAdapter {
  readonly id = 'deepseek'
  readonly label = 'DeepSeek'
  readonly model: string
  readonly capabilities = { json: true, vision: false }
  readonly endpoint: string

  private readonly apiKey: string
  private readonly fetchImpl: FetchLike
  private readonly timeoutMs: number
  private readonly reasoningEffort?: 'low' | 'medium' | 'high'

  constructor(options: DeepSeekProviderOptions) {
    const apiKey = typeof options?.apiKey === 'string' ? options.apiKey.trim() : ''
    if (!apiKey) {
      throw new ProviderError('AUTH', '缺少 DeepSeek API Key（请在设置中配置）。')
    }
    this.apiKey = apiKey
    this.model = (typeof options.model === 'string' && options.model.trim()) || DEFAULT_DEEPSEEK_MODEL
    const baseUrl = (typeof options.baseUrl === 'string' && options.baseUrl.trim()) || DEFAULT_DEEPSEEK_BASE_URL
    this.endpoint = resolveChatCompletionsUrl(baseUrl)
    const timeoutMs = options.timeoutMs
    this.timeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_DEEPSEEK_TIMEOUT_MS
    this.reasoningEffort =
      options.reasoningEffort === 'low' || options.reasoningEffort === 'medium' || options.reasoningEffort === 'high'
        ? options.reasoningEffort
        : undefined
    if (options.fetchImpl) {
      this.fetchImpl = options.fetchImpl
    } else {
      if (typeof globalThis.fetch !== 'function') {
        throw new ProviderError('UNKNOWN', '当前运行环境不支持 fetch，无法调用 DeepSeek。')
      }
      this.fetchImpl = globalThis.fetch.bind(globalThis)
    }
  }

  private scrub(text: string): string {
    return redactSecret(text, this.apiKey)
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    if (req.signal?.aborted) {
      throw new ProviderError('USER_ABORT', 'DeepSeek 请求已取消。')
    }

    const model = req.model?.trim() || this.model
    const body: Record<string, unknown> = {
      model,
      messages: req.messages.map((message: ChatMessage) => ({ role: message.role, content: message.content })),
      stream: false
    }
    if (req.temperature !== undefined) body.temperature = req.temperature
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens
    if (this.reasoningEffort) body.reasoning_effort = this.reasoningEffort
    if (req.jsonMode) body.response_format = { type: 'json_object' }

    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    if (this.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, this.timeoutMs)
    }
    const onExternalAbort = (): void => {
      controller.abort()
    }
    req.signal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      for (let attempt = 0; ; attempt++) {
        let response: Response
        let rawBody: string
        try {
          response = await this.fetchImpl(this.endpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.apiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(body),
            signal: controller.signal
          })
          rawBody = await readResponseText(response)
        } catch (err) {
          throw this.mapTransportError(err, req.signal?.aborted === true, timedOut)
        }

        const status = typeof response.status === 'number' ? response.status : 0
        const ok =
          typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300
        if (!ok) {
          const apiMessage = this.scrub(extractApiErrorMessage(rawBody))
          const code = mapHttpStatusToErrorCode(status, apiMessage)
          const detail = apiMessage ? `：${apiMessage}` : ''
          throw new ProviderError(code, `DeepSeek API 请求失败（HTTP ${status || '?'}）${detail}`, {
            status: status || undefined
          })
        }

        try {
          return this.parseSuccess(rawBody, model)
        } catch (err) {
          // Reasoning-capable OpenAI-compatible relays may spend the entire
          // completion budget on hidden reasoning and return an empty
          // `message.content` with finish_reason=length. Retry once with a
          // larger budget instead of reporting "empty content" to the user.
          if (
            attempt === 0 &&
            err instanceof ProviderError &&
            err.code === 'EMPTY_CONTENT' &&
            this.isEmptyAndTruncated(rawBody)
          ) {
            const current =
              typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens)
                ? body.max_tokens
                : 4096
            body.max_tokens = Math.min(32768, Math.max(8192, current * 2))
            continue
          }
          throw err
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      req.signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  private mapTransportError(err: unknown, externalAborted: boolean, timedOut: boolean): ProviderError {
    if (err instanceof ProviderError) return err
    if (timedOut) {
      return new ProviderError('TIMEOUT', `DeepSeek 请求超时（${this.timeoutMs}ms）。`)
    }
    if (externalAborted) {
      return new ProviderError('USER_ABORT', 'DeepSeek 请求已取消。')
    }
    if (isAbortError(err)) {
      return new ProviderError('TIMEOUT', 'DeepSeek 请求被中止。')
    }
    if (err instanceof TypeError) {
      const detail = this.scrub(truncateText(err.message || 'fetch failed', 300))
      return new ProviderError('NETWORK', `DeepSeek 网络请求失败：${detail}`)
    }
    const message = err instanceof Error ? err.message : String(err)
    return new ProviderError('UNKNOWN', `DeepSeek 请求失败：${this.scrub(truncateText(message, 300))}`)
  }

  private isEmptyAndTruncated(rawBody: string): boolean {
    try {
      const data: unknown = JSON.parse(rawBody)
      if (!isRecord(data) || !Array.isArray(data.choices) || data.choices.length === 0) return false
      const choice = data.choices[0]
      if (!isRecord(choice)) return false
      const message = isRecord(choice.message) ? choice.message : undefined
      const content = message && typeof message.content === 'string' ? message.content : ''
      return content.trim() === '' && (choice.finish_reason === 'length' || typeof message?.reasoning === 'string')
    } catch {
      return false
    }
  }

  private parseSuccess(rawBody: string, requestedModel: string): ChatResponse {
    let data: unknown
    try {
      data = JSON.parse(rawBody)
    } catch {
      throw new ProviderError('INVALID_JSON', 'DeepSeek 返回了无法解析的 json 响应体。')
    }
    if (!isRecord(data)) {
      throw new ProviderError('INVALID_JSON', 'DeepSeek 响应体不是 json 对象。')
    }

    const choices = Array.isArray(data.choices) ? data.choices : []
    const firstChoice = choices.length > 0 && isRecord(choices[0]) ? choices[0] : undefined
    const message = firstChoice && isRecord(firstChoice.message) ? firstChoice.message : undefined
    const content = message && typeof message.content === 'string' ? message.content : ''
    if (content.trim() === '') {
      throw new ProviderError('EMPTY_CONTENT', 'DeepSeek 返回了空内容。')
    }

    const rawUsage = isRecord(data.usage) ? data.usage : {}
    const promptTokens = tokenCount(rawUsage.prompt_tokens)
    const completionTokens = tokenCount(rawUsage.completion_tokens)
    const reportedTotal = optionalTokenCount(rawUsage.total_tokens)
    const usage: ProviderUsage = {
      promptTokens,
      completionTokens,
      totalTokens: reportedTotal !== undefined && reportedTotal > 0 ? reportedTotal : promptTokens + completionTokens
    }
    const cacheHitTokens = optionalTokenCount(rawUsage.prompt_cache_hit_tokens)
    const cacheMissTokens = optionalTokenCount(rawUsage.prompt_cache_miss_tokens)
    if (cacheHitTokens !== undefined) usage.cacheHitTokens = cacheHitTokens
    if (cacheMissTokens !== undefined) usage.cacheMissTokens = cacheMissTokens

    const finishReason =
      firstChoice && typeof firstChoice.finish_reason === 'string' ? firstChoice.finish_reason : undefined
    const responseModel =
      typeof data.model === 'string' && data.model.trim() !== '' ? data.model : requestedModel

    return {
      content,
      usage,
      model: responseModel,
      ...(finishReason !== undefined ? { finishReason } : {})
    }
  }
}

/** Convenience factory. */
export function createDeepSeekProvider(options: DeepSeekProviderOptions): DeepSeekProvider {
  return new DeepSeekProvider(options)
}

// Keep the base URL helper visible for callers that build URLs themselves.
export { trimTrailingSlash as trimDeepSeekBaseUrl }
