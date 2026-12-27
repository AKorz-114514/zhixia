/**
 * Provider contract shared by every AI adapter used in the Zhixia desktop app.
 * No runtime dependency on Electron / Node network APIs in this file.
 */

export type ProviderErrorCode =
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'MODEL_UNAVAILABLE'
  | 'INVALID_REQUEST'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'SERVER'
  | 'CONTENT_FILTER'
  | 'INVALID_JSON'
  | 'SCHEMA'
  | 'EMPTY_CONTENT'
  | 'BUDGET_EXCEEDED'
  | 'USER_ABORT'
  | 'UNKNOWN'

/** Error codes that may succeed when the exact same request is tried again. */
export const RETRYABLE_PROVIDER_ERROR_CODES: ReadonlySet<ProviderErrorCode> = new Set<ProviderErrorCode>([
  'RATE_LIMIT',
  'TIMEOUT',
  'NETWORK',
  'SERVER',
  'INVALID_JSON',
  'SCHEMA',
  'EMPTY_CONTENT'
])

export function isRetryableProviderErrorCode(code: ProviderErrorCode): boolean {
  return RETRYABLE_PROVIDER_ERROR_CODES.has(code)
}

export interface ProviderErrorInit {
  /** HTTP status when the failure came from an API response. */
  status?: number
  /** Overrides the default retryability for the given code. */
  retryable?: boolean
}

export class ProviderError extends Error {
  code: ProviderErrorCode
  status?: number
  retryable: boolean

  constructor(code: ProviderErrorCode, message: string, init: ProviderErrorInit = {}) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    this.status = init.status
    this.retryable = init.retryable ?? RETRYABLE_PROVIDER_ERROR_CODES.has(code)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

export function isProviderError(value: unknown): value is ProviderError {
  return value instanceof ProviderError
}

export interface ProviderUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheHitTokens?: number
  cacheMissTokens?: number
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ChatRequest {
  model: string
  messages: ChatMessage[]
  temperature?: number
  maxTokens?: number
  jsonMode?: boolean
  signal?: AbortSignal
}

export interface ChatResponse {
  content: string
  usage: ProviderUsage
  model: string
  finishReason?: string
}

export interface ProviderAdapter {
  id: string
  label: string
  model: string
  capabilities: { json: boolean; vision?: boolean }
  chat(req: ChatRequest): Promise<ChatResponse>
}
