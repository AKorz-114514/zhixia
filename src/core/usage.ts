/**
 * Local AI usage ledger and conservative cost estimates.
 *
 * Prices are estimates in USD per million tokens at DeepSeek list prices
 * (peak-hours). Real bills remain authoritative. Unknown models are recorded
 * with costUsd = null rather than pretending to know their price.
 */
import type { ProviderUsage } from './ai/types'
import { newId } from './ids'

export type UsageKind = 'chat' | 'ocr' | 'asr'

export interface UsageEvent {
  id: string
  at: string
  kind: UsageKind
  provider: string
  model?: string
  operation?: string
  noteId?: string
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  cacheHitTokens?: number
  cacheMissTokens?: number
  /** OCR pages or ASR seconds, depending on kind. */
  units?: number
  costUsd: number | null
}

export interface UsageSummary {
  todayCostUsd: number
  totalCostUsd: number
  todayCalls: number
  totalCalls: number
  todayTokens: number
  totalTokens: number
  cacheHitTokens: number
  cacheMissTokens: number
  unknownCostCalls: number
}

export interface ChatUsageInput {
  provider: string
  model?: string
  usage: ProviderUsage
  operation?: string
  noteId?: string
  at?: string
}

const MILLION = 1_000_000

/** USD per million tokens: [cache hit input, cache miss input, output]. */
export const DEEPSEEK_PRICES: Readonly<Record<string, readonly [number, number, number]>> = {
  'deepseek-flash': [0.003, 0.15, 0.6],
  'deepseek-v4-pro': [0.022, 0.66, 1.98]
}

export const DEEPSEEK_OCR_USD_PER_PAGE = 0.225 / 1000
export const DEEPSEEK_ASR_USD_PER_HOUR = 0.116

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0
}

function modelKey(model: string | undefined): string {
  const normalized = (model ?? '').trim().toLowerCase().replace(/^deepseek\//, '')
  if (normalized in DEEPSEEK_PRICES) return normalized
  if (normalized.startsWith('deepseek-v4-pro')) return 'deepseek-v4-pro'
  if (normalized.startsWith('deepseek-flash')) return 'deepseek-flash'
  return normalized
}

/** Estimate a chat request cost in USD. Returns null for unknown models. */
export function estimateChatCost(input: ChatUsageInput): number | null {
  if (input.provider === 'mock') return 0
  const key = modelKey(input.model)
  const price = DEEPSEEK_PRICES[key]
  if (!price) return null
  const usage = input.usage
  const promptTokens = finiteNonNegative(usage.promptTokens)
  const completionTokens = finiteNonNegative(usage.completionTokens)
  const hit = finiteNonNegative(usage.cacheHitTokens)
  const miss = usage.cacheMissTokens !== undefined
    ? finiteNonNegative(usage.cacheMissTokens)
    : Math.max(0, promptTokens - hit)
  return (
    (hit * price[0] + miss * price[1] + completionTokens * price[2]) / MILLION
  )
}

export function estimateOcrCost(pageCount: number): number {
  return finiteNonNegative(pageCount) * DEEPSEEK_OCR_USD_PER_PAGE
}

export function estimateAsrCost(durationMs: number): number {
  return (finiteNonNegative(durationMs) / 3_600_000) * DEEPSEEK_ASR_USD_PER_HOUR
}

/** A budget of 0 means unlimited. The check is inclusive at the limit. */
export function isBudgetExceeded(todayCostUsd: number, dailyBudgetUsd: number): boolean {
  const limit = finiteNonNegative(dailyBudgetUsd)
  return limit > 0 && finiteNonNegative(todayCostUsd) >= limit
}

export function createChatUsageEvent(input: ChatUsageInput): UsageEvent {
  const usage = input.usage
  const promptTokens = finiteNonNegative(usage.promptTokens)
  const completionTokens = finiteNonNegative(usage.completionTokens)
  return {
    id: newId('usage'),
    at: input.at ?? new Date().toISOString(),
    kind: 'chat',
    provider: input.provider,
    model: input.model,
    ...(input.operation ? { operation: input.operation } : {}),
    ...(input.noteId ? { noteId: input.noteId } : {}),
    promptTokens,
    completionTokens,
    totalTokens: finiteNonNegative(usage.totalTokens) || promptTokens + completionTokens,
    cacheHitTokens: finiteNonNegative(usage.cacheHitTokens),
    cacheMissTokens: usage.cacheMissTokens !== undefined
      ? finiteNonNegative(usage.cacheMissTokens)
      : Math.max(0, promptTokens - finiteNonNegative(usage.cacheHitTokens)),
    costUsd: estimateChatCost(input)
  }
}

export function createToolUsageEvent(input: {
  kind: Exclude<UsageKind, 'chat'>
  provider: string
  operation?: string
  noteId?: string
  units: number
  at?: string
}): UsageEvent {
  const units = finiteNonNegative(input.units)
  return {
    id: newId('usage'),
    at: input.at ?? new Date().toISOString(),
    kind: input.kind,
    provider: input.provider,
    model: input.kind === 'ocr' ? 'ocr' : 'asr',
    ...(input.operation ? { operation: input.operation } : {}),
    ...(input.noteId ? { noteId: input.noteId } : {}),
    units,
    costUsd: input.kind === 'ocr' ? estimateOcrCost(units) : estimateAsrCost(units)
  }
}

export function localDayKey(value: string | Date): string {
  const date = typeof value === 'string' ? new Date(value) : value
  if (Number.isNaN(date.getTime())) return ''
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Aggregate ledger entries. Costs with null are counted as unknown, not zero. */
export function summarizeUsage(events: readonly UsageEvent[], now = new Date()): UsageSummary {
  const today = localDayKey(now)
  let todayCostUsd = 0
  let totalCostUsd = 0
  let todayCalls = 0
  let totalCalls = 0
  let todayTokens = 0
  let totalTokens = 0
  let cacheHitTokens = 0
  let cacheMissTokens = 0
  let unknownCostCalls = 0
  for (const event of events) {
    const tokens = finiteNonNegative(event.totalTokens)
    totalCalls += 1
    totalTokens += tokens
    if (event.costUsd === null || event.costUsd === undefined) unknownCostCalls += 1
    else totalCostUsd += event.costUsd
    if (localDayKey(event.at) === today) {
      todayCalls += 1
      todayTokens += tokens
      if (event.costUsd !== null && event.costUsd !== undefined) todayCostUsd += event.costUsd
    }
    cacheHitTokens += finiteNonNegative(event.cacheHitTokens)
    cacheMissTokens += finiteNonNegative(event.cacheMissTokens)
  }
  return {
    todayCostUsd,
    totalCostUsd,
    todayCalls,
    totalCalls,
    todayTokens,
    totalTokens,
    cacheHitTokens,
    cacheMissTokens,
    unknownCostCalls
  }
}

export function normalizeUsageEvent(value: unknown): UsageEvent | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const kind = raw.kind
  if (kind !== 'chat' && kind !== 'ocr' && kind !== 'asr') return null
  if (typeof raw.id !== 'string' || typeof raw.at !== 'string' || typeof raw.provider !== 'string') return null
  const cost = raw.costUsd
  return {
    id: raw.id,
    at: raw.at,
    kind,
    provider: raw.provider,
    ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
    ...(typeof raw.operation === 'string' ? { operation: raw.operation } : {}),
    ...(typeof raw.noteId === 'string' ? { noteId: raw.noteId } : {}),
    ...(typeof raw.promptTokens === 'number' ? { promptTokens: raw.promptTokens } : {}),
    ...(typeof raw.completionTokens === 'number' ? { completionTokens: raw.completionTokens } : {}),
    ...(typeof raw.totalTokens === 'number' ? { totalTokens: raw.totalTokens } : {}),
    ...(typeof raw.cacheHitTokens === 'number' ? { cacheHitTokens: raw.cacheHitTokens } : {}),
    ...(typeof raw.cacheMissTokens === 'number' ? { cacheMissTokens: raw.cacheMissTokens } : {}),
    ...(typeof raw.units === 'number' ? { units: raw.units } : {}),
    costUsd: typeof cost === 'number' && Number.isFinite(cost) ? cost : null
  }
}
