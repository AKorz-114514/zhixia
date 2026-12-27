import { newBlockId } from '../ids'
import type {
  Block,
  BlockData,
  KnowledgePointRef,
  NoteManifest,
  NoteMetadata,
  NotePackageData,
  RelationRecord,
  SourceRecord
} from '../types'
import {
  materializeEnrichment,
  normalizeKnowledgePointName
} from './gateway'
import { isRecord } from './provider'
import type { AiCorrection, AiEnrichment } from './schema'
import { DEFAULT_INGEST_MAX_CHARS, type IngestInput } from './skills'

/**
 * Pure helpers for "reorganize an existing note with AI".
 *
 * No IO, no network, no timers: the caller runs `runIngestNormalize`, then
 * passes the validated enrichment and the ingest input used for it into
 * `buildReorganizedPackage`. The returned package is a review candidate and
 * never mutates the original package.
 */

/** Total amount of source text sent to the ingest skill. */
export const REORGANIZE_MAX_CHARS = DEFAULT_INGEST_MAX_CHARS

/** Manifest title/summary limits (see `src/core/schema.ts`). */
const MAX_MANIFEST_TITLE_CHARS = 500
const MAX_MANIFEST_SUMMARY_CHARS = 5000

export interface ReorganizeBuildOptions {
  /** Override the block id generator passed to `materializeEnrichment`. */
  createBlockId?: () => string
  /** Override the knowledge point id function passed to `materializeEnrichment`. */
  createKnowledgePointId?: (name: string) => string
}

export interface ReorganizeInputResult {
  input: IngestInput
  warnings: string[]
}

export interface ReorganizePackageResult {
  pkg: NotePackageData
  warnings: string[]
  /** Verified corrections (already applied to `pkg`) whose `original` is locateable in the input. */
  corrections: AiCorrection[]
}

function normalizeWhitespaceForMatch(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function collectCorrectionSourceText(input: IngestInput): string {
  const parts: string[] = [typeof input.text === 'string' ? input.text : '']
  if (Array.isArray(input.pages)) {
    for (const page of input.pages) {
      if (page && typeof page.text === 'string') parts.push(page.text)
    }
  }
  return normalizeWhitespaceForMatch(parts.join('\n'))
}

/**
 * Keep only corrections whose `original` snippet (whitespace-normalized) really
 * occurs in the source text (text + pages). This prevents the model from
 * showing a correction for a fabricated quote.
 */
function filterLocatableCorrections(
  corrections: AiCorrection[] | undefined,
  input: IngestInput,
  warnings: string[]
): AiCorrection[] {
  if (!Array.isArray(corrections) || corrections.length === 0) return []
  const sourceText = collectCorrectionSourceText(input)
  const kept: AiCorrection[] = []
  let dropped = 0
  for (const correction of corrections) {
    const original = normalizeWhitespaceForMatch(correction.original ?? '')
    if (original.length === 0 || !sourceText.includes(original)) {
      dropped += 1
      continue
    }
    kept.push({ ...correction })
  }
  if (dropped > 0) {
    warnings.push(`AI 纠错中有 ${dropped} 条的原文片段无法在输入资料中定位，已忽略。`)
  }
  return kept
}

function clampText(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

// ---------------------------------------------------------------------------
// Input collection
// ---------------------------------------------------------------------------

function pushText(parts: string[], value: unknown): void {
  if (typeof value !== 'string') return
  const text = value.trim()
  if (text.length > 0) parts.push(text)
}

function pushStringList(parts: string[], value: unknown, separator: string): void {
  if (!Array.isArray(value)) return
  const items = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  if (items.length > 0) parts.push(items.join(separator))
}

/**
 * Local copy of `extractBlockText` from `src/core/quiz.ts` (intentionally not
 * exported there and that file must not be modified). Extracts only readable
 * text fields from a block, never asset bytes or paths.
 */
function extractBlockText(block: Pick<Block, 'id' | 'type' | 'data'>): string {
  const data: unknown = block.data
  if (!isRecord(data)) return ''
  const parts: string[] = []
  pushText(parts, data.title)
  pushText(parts, data.text)
  pushText(parts, data.stem)
  pushStringList(parts, data.options, ' | ')
  pushStringList(parts, data.items, '\n')
  pushStringList(parts, data.header, ' | ')
  if (Array.isArray(data.rows)) {
    const rows: string[] = []
    for (const row of data.rows) {
      if (!Array.isArray(row)) continue
      const cells = row
        .filter((cell): cell is string => typeof cell === 'string')
        .map((cell) => cell.trim())
        .filter((cell) => cell.length > 0)
      if (cells.length > 0) rows.push(cells.join(' | '))
    }
    if (rows.length > 0) parts.push(rows.join('\n'))
  }
  pushText(parts, data.caption)
  pushText(parts, data.latex)
  pushText(parts, data.alt)
  pushText(parts, data.answer)
  pushText(parts, data.analysis)
  return parts.join('\n')
}

/**
 * Collect the text that should be reorganized.
 *
 * Source snapshots are preferred (sorted by their relative package path) so
 * multiple snapshots are combined in a stable order with clear separators.
 * When no usable snapshot exists, readable text is extracted from blocks as a
 * best-effort fallback and a warning is returned.
 */
export function collectReorganizeInput(pkg: NotePackageData): ReorganizeInputResult {
  const warnings: string[] = []
  const snapshotRecord: Record<string, unknown> = isRecord(pkg.snapshots) ? pkg.snapshots : {}
  const snapshotPaths = Object.keys(snapshotRecord).sort()
  const emptySnapshotPaths: string[] = []
  const snapshotParts: string[] = []

  for (const snapshotPath of snapshotPaths) {
    const value = snapshotRecord[snapshotPath]
    if (typeof value !== 'string' || value.trim().length === 0) {
      emptySnapshotPaths.push(snapshotPath)
      continue
    }
    snapshotParts.push(`===== 快照：${snapshotPath} =====\n${value}`)
  }
  if (emptySnapshotPaths.length > 0) {
    warnings.push(`以下快照内容为空或不可读，已忽略：${emptySnapshotPaths.join('、')}。`)
  }

  let text: string
  if (snapshotParts.length > 0) {
    text = snapshotParts.join('\n\n')
  } else {
    const blockParts: string[] = []
    for (const block of Array.isArray(pkg.blocks) ? pkg.blocks : []) {
      const blockText = extractBlockText(block)
      if (blockText.length > 0) blockParts.push(blockText)
    }
    text = blockParts.join('\n\n')
    if (text.trim().length === 0) {
      throw new Error('没有可整理的文本：该笔记没有可用的来源快照，正文块中也没有可提取的文字。')
    }
    warnings.push(
      '当前使用正文块作为整理依据，可能不包含原始来源的完整文本（快照为空或缺失）。'
    )
  }

  const sourceId = typeof pkg.sources[0]?.id === 'string' ? pkg.sources[0].id : ''
  if (sourceId.length === 0) {
    warnings.push('笔记没有任何来源记录，sourceId 为空；AI 生成的来源引用将无法保留。')
  }

  const manifestTitle = typeof pkg.manifest.title === 'string' ? pkg.manifest.title.trim() : ''
  const input: IngestInput = {
    sourceId,
    ...(manifestTitle.length > 0 ? { title: manifestTitle } : {}),
    text,
    maxChars: REORGANIZE_MAX_CHARS
  }
  return { input, warnings }
}

// ---------------------------------------------------------------------------
// Candidate package construction
// ---------------------------------------------------------------------------

/**
 * Return an asset key for an image block only when the referenced path really
 * exists in `pkg.assets`. `assetPath` is preferred; `svgPath` is accepted
 * because the renderer resolves both and the package stores both as assets.
 */
function validImageAssetKey(data: BlockData, assets: Record<string, Uint8Array>): string | undefined {
  const assetPath = data.assetPath
  if (typeof assetPath === 'string' && assetPath.length > 0 && hasOwn(assets, assetPath)) {
    return assetPath
  }
  const svgPath = data.svgPath
  if (typeof svgPath === 'string' && svgPath.length > 0 && hasOwn(assets, svgPath)) {
    return svgPath
  }
  return undefined
}

/**
 * Build a review candidate from a validated AI enrichment.
 *
 * - AI blocks/metadata/title/summary come from `materializeEnrichment` with
 *   fresh block ids.
 * - Existing image blocks backed by a real asset are re-appended at the end
 *   (fresh ids, deduplicated by asset path, never duplicated against AI image
 *   blocks).
 * - Relations pointing at replaced old block ids or removed knowledge points
 *   are dropped (knowledge points with the same normalized name are remapped
 *   to their new id). Other note/knowledge-point relations are kept.
 * - Old metadata.review is preserved; status becomes `needs_review`.
 * - Sources, assets, snapshots and manifest identity/version fields are kept.
 */
export function buildReorganizedPackage(
  pkg: NotePackageData,
  enrichment: AiEnrichment,
  input: IngestInput,
  opts: ReorganizeBuildOptions = {}
): ReorganizePackageResult {
  const warnings: string[] = []
  const assets: Record<string, Uint8Array> = isRecord(pkg.assets) ? (pkg.assets as Record<string, Uint8Array>) : {}
  const corrections = filterLocatableCorrections(enrichment.corrections, input, warnings)
  const materialized = materializeEnrichment(enrichment, input, {
    ...(opts.createBlockId !== undefined ? { createBlockId: opts.createBlockId } : {}),
    ...(opts.createKnowledgePointId !== undefined
      ? { createKnowledgePointId: opts.createKnowledgePointId }
      : {})
  })

  // Drop AI image blocks that cannot render: no assetPath/svgPath, or a path
  // that does not exist in the package. Other block types are not asset-backed.
  const aiBlocks: Block[] = []
  let droppedAiImages = 0
  for (const block of materialized.blocks) {
    if (block.type === 'image' && validImageAssetKey(block.data, assets) === undefined) {
      droppedAiImages += 1
      continue
    }
    aiBlocks.push(block)
  }
  if (droppedAiImages > 0) {
    warnings.push(`AI 结果中有 ${droppedAiImages} 个图片块缺少有效的资产路径，已剔除。`)
  }

  const usedAssetKeys = new Set<string>()
  for (const block of aiBlocks) {
    if (block.type !== 'image') continue
    const key = validImageAssetKey(block.data, assets)
    if (key !== undefined) usedAssetKeys.add(key)
  }

  const makeBlockId = opts.createBlockId ?? newBlockId
  const preservedImages: Block[] = []
  let droppedOldImages = 0
  for (const block of pkg.blocks) {
    if (block.type !== 'image') continue
    const key = validImageAssetKey(block.data, assets)
    if (key === undefined) {
      droppedOldImages += 1
      continue
    }
    if (usedAssetKeys.has(key)) continue
    usedAssetKeys.add(key)
    const preserved: Block = {
      ...block,
      id: makeBlockId(),
      version: 1,
      data: { ...block.data },
      sourceRefs: (block.sourceRefs ?? []).map((ref) => ({ ...ref }))
    }
    // `derivedFrom` pointed at an old block id that no longer exists.
    delete preserved.derivedFrom
    preservedImages.push(preserved)
  }
  if (droppedOldImages > 0) {
    warnings.push(`原有 ${droppedOldImages} 个图片块引用了不存在的资产，已跳过。`)
  }

  const blocks: Block[] = [...aiBlocks, ...preservedImages]

  // --- relations ---------------------------------------------------------
  const oldBlockIds = new Set<string>()
  for (const block of pkg.blocks) oldBlockIds.add(block.id)
  const newBlockIds = new Set<string>()
  for (const block of blocks) newBlockIds.add(block.id)

  const oldKnowledgePoints: KnowledgePointRef[] = pkg.manifest.metadata.knowledgePoints ?? []
  const oldKpById = new Map<string, KnowledgePointRef>()
  for (const kp of oldKnowledgePoints) oldKpById.set(kp.id, kp)
  const newKnowledgePoints: KnowledgePointRef[] = materialized.metadata.knowledgePoints
  const newKpByName = new Map<string, string>()
  for (const kp of newKnowledgePoints) {
    newKpByName.set(normalizeKnowledgePointName(kp.name), kp.id)
  }

  type EndpointResolution = { ok: true; id: string } | { ok: false }

  const resolveEndpoint = (id: string): EndpointResolution => {
    if (newBlockIds.has(id)) return { ok: true, id }
    if (oldBlockIds.has(id)) return { ok: false }
    const oldKp = oldKpById.get(id)
    if (oldKp !== undefined) {
      const mapped = newKpByName.get(normalizeKnowledgePointName(oldKp.name))
      if (mapped !== undefined) return { ok: true, id: mapped }
      return { ok: false }
    }
    // Note ids (this note or other notes) and nodes we cannot resolve from this
    // package alone are kept unchanged.
    return { ok: true, id }
  }

  const relations: RelationRecord[] = []
  let droppedRelations = 0
  for (const relation of pkg.relations) {
    const from = resolveEndpoint(relation.from)
    const to = resolveEndpoint(relation.to)
    if (!from.ok || !to.ok) {
      droppedRelations += 1
      continue
    }
    relations.push({ ...relation, from: from.id, to: to.id })
  }
  if (droppedRelations > 0) {
    warnings.push(
      `已删除 ${droppedRelations} 条指向被替换的旧内容块或已移除知识点的关系。`
    )
  }

  // --- metadata / manifest ----------------------------------------------
  const oldReview = pkg.manifest.metadata.review
  const metadata: NoteMetadata = {
    ...materialized.metadata,
    status: 'needs_review',
    types:
      materialized.metadata.types.length > 0 ? [...materialized.metadata.types] : ['detail_note'],
    ...(oldReview !== undefined ? { review: { ...oldReview } } : {})
  }

  const oldTitle = typeof pkg.manifest.title === 'string' ? pkg.manifest.title.trim() : ''
  const aiTitle = materialized.title.trim()
  const manifest: NoteManifest = {
    ...pkg.manifest,
    title: clampText(aiTitle.length > 0 ? aiTitle : oldTitle || '未命名笔记', MAX_MANIFEST_TITLE_CHARS),
    summary: clampText(materialized.summary ?? '', MAX_MANIFEST_SUMMARY_CHARS),
    metadata
  }

  const sources: SourceRecord[] = pkg.sources.map((source) => ({ ...source }))

  return {
    pkg: {
      manifest,
      blocks,
      sources,
      relations,
      assets: { ...assets },
      snapshots: { ...pkg.snapshots }
    },
    warnings,
    corrections
  }
}
