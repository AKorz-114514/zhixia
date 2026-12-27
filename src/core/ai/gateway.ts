import { createHash } from 'node:crypto'
import type { ZodError } from 'zod'
import { blockTypeSchema } from '../schema'
import { newBlockId } from '../ids'
import type { Block, NoteMetadata, SourceRef } from '../types'
import { aiEnrichmentSchema, type AiEnrichment } from './schema'
import {
  ProviderError,
  type ChatMessage,
  type ChatResponse,
  type ProviderAdapter,
  type ProviderUsage
} from './types'
import { isRecord, truncateText } from './provider'
import { parseJsonObject, prepareIngest, type IngestInput } from './skills'

export * from './types'
export * from './skills'
export * from './schema'

const BLOCK_TYPES = new Set<string>(blockTypeSchema.options)
const MAX_CORRECTION_ISSUES_CHARS = 600
const MAX_ECHO_CHARS = 4000

export interface RunIngestOptions {
  /** Total retries after the first attempt (INVALID_JSON / SCHEMA only). Defaults to 2. */
  maxRetries?: number
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
}

export interface IngestNormalizeResult {
  result: AiEnrichment
  usage: ProviderUsage
  /** Number of provider.chat calls made (1 + retries). */
  attempts: number
  warnings: string[]
  /** The final raw content returned by the provider. */
  rawText: string
}

export interface MaterializeOptions {
  /** Override the block id generator (useful for deterministic tests). */
  createBlockId?: () => string
  /** Override the knowledge point id function (defaults to `kp_<sha1>`). */
  createKnowledgePointId?: (name: string) => string
}

export interface MaterializedEnrichment {
  title: string
  summary: string
  metadata: NoteMetadata
  blocks: Block[]
}

function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err
  const message = err instanceof Error ? err.message : String(err)
  return new ProviderError('UNKNOWN', truncateText(message, 500))
}

function formatValidationIssues(error: ZodError): string {
  const text = error.issues
    .map((issue) => {
      const path = issue.path.map((part) => String(part)).join('.') || '(root)'
      return `${path}: ${issue.message}`
    })
    .join('; ')
  return truncateText(text, MAX_CORRECTION_ISSUES_CHARS)
}

function buildCorrectionMessage(kind: 'INVALID_JSON' | 'SCHEMA', detail: string): string {
  if (kind === 'INVALID_JSON') {
    return `上一次输出不是有效的 json 对象（${truncateText(detail, 300)}）。请只输出一个符合系统提示中 json 结构的对象，不要包含 Markdown 代码块、注释或额外文字。`
  }
  return `上一次输出未通过 json schema 校验（${detail}）。请修正这些字段后只输出一个符合 schema 的 json 对象，不要包在 Markdown 代码块中。`
}

/** Drop blocks with unsupported block types (warning + recovery) before schema validation. */
function removeUnsupportedBlocks(
  parsed: Record<string, unknown>,
  warnings: string[]
): Record<string, unknown> {
  const rawBlocks = parsed.blocks
  if (!Array.isArray(rawBlocks)) return parsed

  const kept: unknown[] = []
  const dropped = new Map<string, number>()
  for (const block of rawBlocks) {
    if (isRecord(block) && typeof block.type === 'string' && !BLOCK_TYPES.has(block.type)) {
      dropped.set(block.type, (dropped.get(block.type) ?? 0) + 1)
      continue
    }
    kept.push(block)
  }
  if (dropped.size === 0) return parsed
  for (const [type, count] of dropped) {
    warnings.push(`已忽略不支持的块类型：${type}（${count} 个）。`)
  }
  return { ...parsed, blocks: kept }
}

/**
 * Keep only sourceRefs that point at the ingest source. A block that claims
 * to be excerpted/paraphrased but has no valid reference is downgraded to
 * `ai_inference` instead of being silently trusted.
 */
function applySourceRefRules(
  enrichment: AiEnrichment,
  input: IngestInput,
  warnings: string[]
): AiEnrichment {
  const blocks = enrichment.blocks.map((block, index) => {
    const sourceRefs: SourceRef[] = (block.sourceRefs ?? []).filter((ref) => ref.sourceId === input.sourceId)
    let origin = block.origin ?? 'ai_paraphrase'
    if ((origin === 'source_excerpt' || origin === 'ai_paraphrase') && sourceRefs.length === 0) {
      warnings.push(
        `第 ${index + 1} 个内容块（${block.type}）缺少有效的来源引用（sourceRefs），origin 已从 ${origin} 降级为 ai_inference。`
      )
      origin = 'ai_inference'
    }
    return { ...block, sourceRefs, origin }
  })
  return { ...enrichment, blocks }
}

/**
 * Run the `ingest.normalize` skill against a provider.
 * Malformed json and schema failures get a concise correction message and are
 * retried (default 2 retries); transport/auth/rate-limit errors are never
 * retried here.
 */
export async function runIngestNormalize(
  provider: ProviderAdapter,
  input: IngestInput,
  options: RunIngestOptions = {}
): Promise<IngestNormalizeResult> {
  const prepared = prepareIngest(input)
  const baseWarnings = prepared.warnings
  const retryWarnings: string[] = []
  let messages: ChatMessage[] = prepared.messages

  const requestedRetries = options.maxRetries
  const maxRetries =
    typeof requestedRetries === 'number' && Number.isFinite(requestedRetries)
      ? Math.max(0, Math.floor(requestedRetries))
      : 2
  let attempts = 0

  for (let attemptIndex = 0; attemptIndex <= maxRetries; attemptIndex++) {
    attempts = attemptIndex + 1

    let response: ChatResponse
    try {
      response = await provider.chat({
        model: provider.model,
        messages,
        temperature: options.temperature ?? 0.2,
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        jsonMode: true,
        ...(options.signal !== undefined ? { signal: options.signal } : {})
      })
    } catch (err) {
      throw asProviderError(err)
    }

    const rawText = typeof response.content === 'string' ? response.content : ''
    const attemptWarnings: string[] = []

    let parsed: Record<string, unknown>
    try {
      parsed = parseJsonObject(rawText)
    } catch (err) {
      const parseError = asProviderError(err)
      if (parseError.code !== 'INVALID_JSON' || attemptIndex >= maxRetries) throw parseError
      retryWarnings.push(`第 ${attempts} 次输出不是有效的 json，已追加纠正提示并重试。`)
      messages = [
        ...messages,
        { role: 'assistant', content: truncateText(rawText, MAX_ECHO_CHARS) },
        { role: 'user', content: buildCorrectionMessage('INVALID_JSON', parseError.message) }
      ]
      continue
    }

    const sanitized = removeUnsupportedBlocks(parsed, attemptWarnings)
    const validation = aiEnrichmentSchema.safeParse(sanitized)
    if (!validation.success) {
      const issueText = formatValidationIssues(validation.error)
      const schemaError = new ProviderError('SCHEMA', `AI 输出未通过 schema 校验：${issueText}`)
      if (attemptIndex >= maxRetries) throw schemaError
      retryWarnings.push(`第 ${attempts} 次输出未通过 schema 校验，已追加纠正提示并重试。`)
      messages = [
        ...messages,
        { role: 'assistant', content: truncateText(rawText, MAX_ECHO_CHARS) },
        { role: 'user', content: buildCorrectionMessage('SCHEMA', issueText) }
      ]
      continue
    }

    const enrichment = validation.data as AiEnrichment
    const result = applySourceRefRules(enrichment, input, attemptWarnings)
    return {
      result,
      usage: response.usage,
      attempts,
      warnings: [...baseWarnings, ...retryWarnings, ...attemptWarnings],
      rawText
    }
  }

  throw new ProviderError('UNKNOWN', 'runIngestNormalize 未能完成。')
}

/** Normalize a knowledge point name before hashing (trim, collapse spaces, lowercase). */
export function normalizeKnowledgePointName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Deterministic knowledge point id: `kp_<sha1(hex)>` of the normalized name. */
export function knowledgePointId(name: string): string {
  const digest = createHash('sha1').update(normalizeKnowledgePointName(name), 'utf8').digest('hex')
  return `kp_${digest}`
}

/**
 * Turn a validated AiEnrichment into reviewable note metadata and blocks.
 * Every block gets a fresh id, version 1, status `needs_review`.
 */
export function materializeEnrichment(
  enrichment: AiEnrichment,
  input: IngestInput,
  opts: MaterializeOptions = {}
): MaterializedEnrichment {
  const makeBlockId = opts.createBlockId ?? newBlockId
  const makeKnowledgePointId = opts.createKnowledgePointId ?? knowledgePointId

  const knowledgePoints = enrichment.knowledgePoints.map((point) => ({
    id: makeKnowledgePointId(point.name),
    name: point.name,
    ...(point.paths !== undefined ? { paths: [...point.paths] } : {})
  }))

  const subjects = [...enrichment.subjects]
  const primarySubject = enrichment.primarySubject ?? subjects[0]
  const metadata: NoteMetadata = {
    subjects,
    ...(primarySubject !== undefined ? { primarySubject } : {}),
    knowledgePoints,
    importance: enrichment.importance,
    difficulty: enrichment.difficulty,
    types: [enrichment.type],
    status: 'needs_review',
    tags: [...enrichment.tags]
  }

  const blocks: Block[] = enrichment.blocks.map((block) => {
    const sourceRefs: SourceRef[] = (block.sourceRefs ?? [])
      .filter((ref) => ref.sourceId === input.sourceId)
      .map((ref) => ({ ...ref }))
    return {
      id: makeBlockId(),
      type: block.type,
      version: 1,
      data: { ...block.data },
      sourceRefs,
      origin: block.origin ?? 'ai_paraphrase',
      ...(block.confidence !== undefined ? { confidence: block.confidence } : {}),
      status: 'needs_review' as const
    }
  })

  return {
    title: enrichment.title,
    summary: enrichment.summary,
    metadata,
    blocks
  }
}
