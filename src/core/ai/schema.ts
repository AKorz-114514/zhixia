import { z } from 'zod'
import {
  blockDataSchema,
  blockOriginSchema,
  blockStatusSchema,
  blockTypeSchema,
  noteTypeSchema,
  sourceRefSchema
} from '../schema'
import type { BlockData, BlockOrigin, BlockStatus, BlockType, NoteType, SourceRef } from '../types'

/**
 * Output contract for the `ingest.normalize` skill. The model returns a single
 * json object that is validated against this schema before it is materialized
 * into note blocks.
 */
export interface AiEnrichmentBlock {
  type: BlockType
  data: BlockData
  sourceRefs?: SourceRef[]
  origin?: BlockOrigin
  confidence?: number
  /** Optional draft status from the model (e.g. the demo provider emits `needs_review`). */
  status?: BlockStatus
}

export interface AiKnowledgePoint {
  name: string
  paths?: string[]
}

export const AI_CORRECTION_CATEGORIES = [
  'fact',
  'logic',
  'wording',
  'terminology',
  'structure',
  'citation'
] as const

export const AI_CORRECTION_SEVERITIES = ['low', 'medium', 'high'] as const

export type AiCorrectionCategory = (typeof AI_CORRECTION_CATEGORIES)[number]
export type AiCorrectionSeverity = (typeof AI_CORRECTION_SEVERITIES)[number]

/**
 * A single verifiable error that the ingest skill detected and corrected in
 * the candidate draft. `original` must be locateable in the source text so the
 * UI never presents a hallucinated correction.
 */
export interface AiCorrection {
  category: AiCorrectionCategory
  severity: AiCorrectionSeverity
  /** Locatable snippet from the source text, at most 200 chars. */
  original: string
  /** Corrected text that is already reflected in the candidate draft. */
  suggestion: string
  /** Why the original is wrong and what evidence supports the fix. */
  reason: string
}

export interface AiEnrichment {
  title: string
  summary: string
  tags: string[]
  subjects: string[]
  primarySubject?: string
  knowledgePoints: AiKnowledgePoint[]
  importance: number
  difficulty: number
  type: NoteType
  blocks: AiEnrichmentBlock[]
  /** Optional so responses from older providers/prompts stay valid. */
  corrections?: AiCorrection[]
}

export const aiKnowledgePointSchema = z
  .object({
    name: z.string().trim().min(1),
    paths: z.array(z.string()).optional()
  })
  .passthrough()

export const aiBlockSchema = z
  .object({
    type: blockTypeSchema,
    data: blockDataSchema,
    sourceRefs: z.array(sourceRefSchema).default([]),
    // "Defaults: origin ai_paraphrase, sourceRefs []."
    origin: blockOriginSchema.default('ai_paraphrase'),
    confidence: z.number().min(0).max(1).optional(),
    status: blockStatusSchema.optional()
  })
  .passthrough()

export const AI_CORRECTION_MAX = 20

export const aiCorrectionSchema = z
  .object({
    category: z.enum(AI_CORRECTION_CATEGORIES),
    severity: z.enum(AI_CORRECTION_SEVERITIES),
    original: z.string().trim().min(1).max(200),
    suggestion: z.string().trim().min(1).max(2000),
    reason: z.string().trim().min(1).max(1000)
  })
  .passthrough()

export const aiEnrichmentSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    summary: z.string().max(2000),
    tags: z.array(z.string()).max(12),
    subjects: z.array(z.string()).max(3),
    primarySubject: z.string().trim().min(1).optional(),
    knowledgePoints: z.array(aiKnowledgePointSchema),
    importance: z.number().int().min(1).max(5),
    difficulty: z.number().int().min(1).max(5),
    type: noteTypeSchema,
    blocks: z.array(aiBlockSchema).max(200),
    // Older responses may omit `corrections` entirely.
    corrections: z.array(aiCorrectionSchema).max(AI_CORRECTION_MAX).optional()
  })
  .passthrough()

/** Parse and validate an AI enrichment object. Throws a ZodError on failure. */
export function parseAiEnrichment(value: unknown): AiEnrichment {
  return aiEnrichmentSchema.parse(value) as AiEnrichment
}

// Compile-time guard: the zod output stays aligned with the exported interface.
const _typecheck: AiEnrichment = {} as z.infer<typeof aiEnrichmentSchema>
void _typecheck
