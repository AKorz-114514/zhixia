import { describe, expect, it } from 'vitest'
import {
  DEEPSEEK_OCR_USD_PER_PAGE,
  createChatUsageEvent,
  createToolUsageEvent,
  estimateAsrCost,
  estimateChatCost,
  estimateOcrCost,
  isBudgetExceeded,
  localDayKey,
  normalizeUsageEvent,
  summarizeUsage,
  type UsageEvent
} from '../src/core/usage'

describe('usage cost estimation', () => {
  it('prices DeepSeek flash peak tokens with cache split', () => {
    const cost = estimateChatCost({
      provider: 'deepseek',
      model: 'deepseek-flash',
      usage: { promptTokens: 100_000, cacheHitTokens: 80_000, cacheMissTokens: 20_000, completionTokens: 10_000, totalTokens: 110_000 }
    })
    expect(cost).toBeCloseTo(0.00924, 8)
  })

  it('uses prompt total as cache miss when cache fields are absent', () => {
    const cost = estimateChatCost({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      usage: { promptTokens: 1_000, completionTokens: 1_000, totalTokens: 2_000 }
    })
    expect(cost).toBeCloseTo(0.00264, 8)
  })

  it('returns null for unknown models and zero for mock', () => {
    expect(estimateChatCost({
      provider: 'openai',
      model: 'gpt-4.1-mini',
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
    })).toBeNull()
    expect(estimateChatCost({
      provider: 'mock',
      model: 'mock',
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
    })).toBe(0)
  })

  it('prices OCR pages and ASR hours', () => {
    expect(estimateOcrCost(1000)).toBeCloseTo(0.225, 8)
    expect(estimateOcrCost(1)).toBeCloseTo(0.000225, 8)
    expect(estimateAsrCost(3_600_000)).toBeCloseTo(0.116, 8)
  })

  it('creates chat and tool events with normalized token fields', () => {
    const chat = createChatUsageEvent({
      provider: 'deepseek',
      model: 'deepseek-flash',
      usage: { promptTokens: 100, cacheHitTokens: 60, completionTokens: 20, totalTokens: 120 },
      operation: 'quiz.generate',
      at: '2026-05-09T01:00:00.000Z'
    })
    expect(chat.costUsd).not.toBeNull()
    expect(chat.cacheMissTokens).toBe(40)
    expect(chat.totalTokens).toBe(120)
    const ocr = createToolUsageEvent({
      kind: 'ocr',
      provider: 'deepseek',
      units: 10,
      at: '2026-05-09T01:00:00.000Z'
    })
    expect(ocr.costUsd).toBeCloseTo(0.00225, 8)
    expect(ocr.kind).toBe('ocr')
  })
})

describe('daily budget guard', () => {
  it('treats zero as unlimited and blocks once today reaches the limit', () => {
    expect(isBudgetExceeded(5, 0)).toBe(false)
    expect(isBudgetExceeded(0, 0.01)).toBe(false)
    expect(isBudgetExceeded(0.009, 0.01)).toBe(false)
    expect(isBudgetExceeded(0.01, 0.01)).toBe(true)
    expect(isBudgetExceeded(0.02, 0.01)).toBe(true)
  })

  it('ignores negative budget and cost values', () => {
    expect(isBudgetExceeded(5, -1)).toBe(false)
    expect(isBudgetExceeded(-5, 0.01)).toBe(false)
  })
})

describe('usage summary and ledger normalization', () => {
  const local = (year: number, month: number, day: number, hour = 9) =>
    new Date(year, month - 1, day, hour, 0, 0).toISOString()

  function event(overrides: Partial<UsageEvent>): UsageEvent {
    return {
      id: 'usage_1',
      at: local(2026, 5, 9),
      kind: 'chat',
      provider: 'deepseek',
      model: 'deepseek-flash',
      totalTokens: 100,
      costUsd: 0.1,
      ...overrides
    }
  }

  it('separates today and lifetime totals by local calendar day', () => {
    const summary = summarizeUsage([
      event({ id: 'a', at: local(2026, 5, 8), costUsd: 0.2, totalTokens: 100 }),
      event({ id: 'b', at: local(2026, 5, 9, 8), costUsd: 0.3, totalTokens: 200 }),
      event({ id: 'c', at: local(2026, 5, 9, 23), costUsd: 0.4, totalTokens: 300 })
    ], new Date(2026, 4, 9, 12))
    expect(summary.todayCostUsd).toBeCloseTo(0.7, 8)
    expect(summary.totalCostUsd).toBeCloseTo(0.9, 8)
    expect(summary.todayCalls).toBe(2)
    expect(summary.totalCalls).toBe(3)
    expect(summary.todayTokens).toBe(500)
    expect(summary.totalTokens).toBe(600)
  })

  it('does not count unknown costs as zero', () => {
    const summary = summarizeUsage([
      event({ costUsd: null }),
      event({ id: 'usage_2', costUsd: 0.25 })
    ], new Date(2026, 4, 9, 12))
    expect(summary.todayCostUsd).toBeCloseTo(0.25, 8)
    expect(summary.unknownCostCalls).toBe(1)
  })

  it('normalizes persisted events and drops malformed values', () => {
    const normalized = normalizeUsageEvent({
      id: 'usage_1',
      at: '2026-05-09T01:00:00.000Z',
      kind: 'chat',
      provider: 'deepseek',
      totalTokens: 5,
      costUsd: 0.1
    })
    expect(normalized?.totalTokens).toBe(5)
    expect(normalizeUsageEvent({ id: 'x', at: 'bad', kind: 'other', provider: 'x' })).toBeNull()
  })

  it('generates a local day key independent of ISO timezone suffix', () => {
    const value = new Date(2026, 4, 9, 0, 30)
    expect(localDayKey(value)).toBe('2026-05-09')
    expect(localDayKey(value.toISOString())).toBe('2026-05-09')
  })
})
