import { z } from 'zod'
import {
  NOT_FORMAT,
  type Block,
  type BlockData,
  type BlockOrigin,
  type BlockStatus,
  type BlockType,
  type KnowledgePointRef,
  type NoteManifest,
  type NoteMetadata,
  type NoteStatus,
  type NoteType,
  type RelationRecord,
  type RelationType,
  type SourceRecord,
  type SourceRef
} from './types'

export const noteTypeSchema = z.enum([
  'detail_note',
  'mistake',
  'knowledge_map',
  'concept_card',
  'summary',
  'other'
])

export const noteStatusSchema = z.enum([
  'unorganized',
  'ai_draft',
  'needs_review',
  'approved'
])

export const blockTypeSchema = z.enum([
  'heading',
  'paragraph',
  'list',
  'table',
  'formula',
  'image',
  'quote',
  'callout',
  'question',
  'code',
  'divider'
])

export const blockOriginSchema = z.enum([
  'source_excerpt',
  'normalized',
  'ai_paraphrase',
  'ai_inference',
  'image_redraw',
  'user_edit'
])

export const blockStatusSchema = z.enum([
  'draft',
  'needs_review',
  'accepted',
  'rejected'
])

export const sourceRefSchema = z
  .object({
    sourceId: z.string().min(1),
    page: z.number().int().positive().optional(),
    start: z.number().int().nonnegative().optional(),
    end: z.number().int().nonnegative().optional(),
    timeStart: z.number().nonnegative().optional(),
    timeEnd: z.number().nonnegative().optional(),
    quote: z.string().max(10000).optional()
  })
  .passthrough()

export const knowledgePointSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    paths: z.array(z.string()).optional(),
    confidence: z.number().min(0).max(1).optional()
  })
  .passthrough()

export const reviewStateSchema = z
  .object({
    dueAt: z.string().min(1),
    intervalDays: z.number().int().nonnegative(),
    ease: z.number().min(1).max(5),
    reps: z.number().int().nonnegative(),
    lapses: z.number().int().nonnegative(),
    lastReviewedAt: z.string().min(1),
    lastGrade: z.enum(['again', 'hard', 'good', 'easy'])
  })
  .passthrough()

export const noteMetadataSchema = z
  .object({
    subjects: z.array(z.string()).default([]),
    primarySubject: z.string().optional(),
    knowledgePoints: z.array(knowledgePointSchema).default([]),
    importance: z.number().int().min(1).max(5).default(3),
    difficulty: z.number().int().min(1).max(5).default(3),
    types: z.array(noteTypeSchema).default(['detail_note']),
    status: noteStatusSchema.default('unorganized'),
    tags: z.array(z.string()).default([]),
    review: reviewStateSchema.optional(),
    locked: z.boolean().optional()
  })
  .passthrough()

export const blockDataSchema = z
  .object({
    text: z.string().optional(),
    level: z.number().int().min(1).max(6).optional(),
    items: z.array(z.string()).optional(),
    ordered: z.boolean().optional(),
    rows: z.array(z.array(z.string())).optional(),
    header: z.array(z.string()).optional(),
    caption: z.string().optional(),
    latex: z.string().optional(),
    display: z.boolean().optional(),
    assetPath: z.string().optional(),
    svgPath: z.string().optional(),
    alt: z.string().optional(),
    tone: z.enum(['info', 'warning', 'success']).optional(),
    title: z.string().optional(),
    stem: z.string().optional(),
    options: z.array(z.string()).optional(),
    answer: z.string().optional(),
    analysis: z.string().optional(),
    difficulty: z.number().int().min(1).max(5).optional(),
    language: z.string().optional()
  })
  .passthrough()

export const blockSchema = z
  .object({
    id: z.string().min(1),
    type: blockTypeSchema,
    version: z.number().int().positive().default(1),
    data: blockDataSchema.default({}),
    sourceRefs: z.array(sourceRefSchema).default([]),
    origin: blockOriginSchema.default('source_excerpt'),
    confidence: z.number().min(0).max(1).optional(),
    status: blockStatusSchema.optional(),
    derivedFrom: z.string().optional()
  })
  .passthrough()

export const sourceKindSchema = z.enum([
  'url',
  'file',
  'image',
  'audio',
  'video',
  'manual'
])

export const sourceRecordSchema = z
  .object({
    id: z.string().min(1),
    kind: sourceKindSchema,
    uri: z.string().min(1),
    title: z.string().optional(),
    author: z.string().optional(),
    publishedAt: z.string().optional(),
    retrievedAt: z.string().min(1),
    contentHash: z.string().min(1),
    snapshot: z.string().optional(),
    mimeType: z.string().optional(),
    size: z.number().int().nonnegative().optional(),
    originalIncluded: z.boolean().optional()
  })
  .passthrough()

export const relationTypeSchema = z.enum([
  'belongsTo',
  'relatedTo',
  'prerequisite',
  'contains',
  'contrastsWith',
  'sameMistake',
  'sourceOf'
])

export const relationRecordSchema = z
  .object({
    id: z.string().min(1),
    from: z.string().min(1),
    to: z.string().min(1),
    type: relationTypeSchema,
    origin: z.enum(['user', 'ai']),
    confidence: z.number().min(0).max(1).optional(),
    confirmed: z.boolean().default(false)
  })
  .passthrough()

export const manifestSchema = z
  .object({
    format: z.literal(NOT_FORMAT),
    formatVersion: z.number().int().positive(),
    noteId: z.string().min(1),
    title: z.string().max(500),
    summary: z.string().max(5000).optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    revision: z.number().int().positive(),
    language: z.string().default('zh-CN'),
    metadata: noteMetadataSchema.default({
      subjects: [],
      knowledgePoints: [],
      importance: 3,
      difficulty: 3,
      types: ['detail_note'],
      status: 'unorganized',
      tags: []
    }),
    files: z.object({
      blocks: z.literal('blocks.jsonl'),
      sources: z.literal('sources.jsonl'),
      relations: z.literal('relations.jsonl'),
      assets: z.array(z.string()).default([]),
      snapshots: z.array(z.string()).default([])
    }),
    hashes: z.record(z.string(), z.string()).default({})
  })
  .passthrough()

export function parseManifest(value: unknown): NoteManifest {
  return manifestSchema.parse(value) as NoteManifest
}

export function parseBlocks(values: unknown[]): Block[] {
  return values.map((value) => blockSchema.parse(value) as Block)
}

export function parseSources(values: unknown[]): SourceRecord[] {
  return values.map((value) => sourceRecordSchema.parse(value) as SourceRecord)
}

export function parseRelations(values: unknown[]): RelationRecord[] {
  return values.map((value) => relationRecordSchema.parse(value) as RelationRecord)
}

// Compile-time guard: schemas stay aligned with the exported domain types.
const _typecheck: [
  NoteType,
  NoteStatus,
  BlockType,
  BlockOrigin,
  BlockStatus,
  BlockData,
  NoteMetadata,
  KnowledgePointRef,
  SourceRef,
  RelationType,
  RelationRecord
] = [] as unknown as [
  z.infer<typeof noteTypeSchema>,
  z.infer<typeof noteStatusSchema>,
  z.infer<typeof blockTypeSchema>,
  z.infer<typeof blockOriginSchema>,
  z.infer<typeof blockStatusSchema>,
  z.infer<typeof blockDataSchema>,
  z.infer<typeof noteMetadataSchema>,
  z.infer<typeof knowledgePointSchema>,
  z.infer<typeof sourceRefSchema>,
  z.infer<typeof relationTypeSchema>,
  z.infer<typeof relationRecordSchema>
]
void _typecheck
