import { describe, expect, it } from 'vitest'
import {
  buildReorganizedPackage,
  collectReorganizeInput,
  REORGANIZE_MAX_CHARS
} from '../src/core/ai/reorganize'
import type { AiCorrection, AiEnrichment } from '../src/core/ai/schema'
import { knowledgePointId } from '../src/core/ai/gateway'
import { parseBlocks, parseManifest, parseRelations, parseSources } from '../src/core/schema'
import {
  createNoteManifest,
  emptyMetadata,
  type Block,
  type NotePackageData,
  type RelationRecord,
  type ReviewState
} from '../src/core/types'

const NOTE_ID = 'nt_reorg'
const TIMESTAMP = '2026-01-02T03:04:05.000Z'
const ASSET_PATH = 'assets/originals/note_img.png'

function makeReview(): ReviewState {
  return {
    dueAt: '2026-01-09T03:04:05.000Z',
    intervalDays: 7,
    ease: 2.5,
    reps: 2,
    lapses: 1,
    lastReviewedAt: '2026-01-02T03:04:05.000Z',
    lastGrade: 'good'
  }
}

function makePackage(): NotePackageData {
  const metadata = {
    ...emptyMetadata(),
    subjects: ['数学'],
    primarySubject: '数学',
    knowledgePoints: [
      { id: knowledgePointId('函数'), name: '函数' },
      { id: knowledgePointId('旧知识点'), name: '旧知识点' }
    ],
    importance: 3,
    difficulty: 4,
    types: ['detail_note' as const],
    status: 'approved' as const,
    tags: ['旧标签'],
    review: makeReview()
  }
  const manifest = createNoteManifest(NOTE_ID, '旧标题', metadata, TIMESTAMP)
  manifest.summary = '旧摘要'
  manifest.revision = 3
  manifest.updatedAt = '2026-01-03T00:00:00.000Z'
  manifest.files = {
    blocks: 'blocks.jsonl',
    sources: 'sources.jsonl',
    relations: 'relations.jsonl',
    assets: [ASSET_PATH],
    snapshots: ['snapshots/src_a.txt', 'snapshots/src_b.txt']
  }

  const blocks: Block[] = [
    {
      id: 'old_b1',
      type: 'paragraph',
      version: 2,
      data: { text: '旧正文块文本' },
      sourceRefs: [{ sourceId: 'src_1', page: 1 }],
      origin: 'source_excerpt',
      status: 'accepted'
    },
    {
      id: 'old_b2',
      type: 'heading',
      version: 1,
      data: { text: '旧标题块', level: 2 },
      sourceRefs: [],
      origin: 'ai_paraphrase'
    },
    {
      id: 'old_img_1',
      type: 'image',
      version: 1,
      data: { assetPath: ASSET_PATH, alt: '原图' },
      sourceRefs: [{ sourceId: 'src_1' }],
      origin: 'source_excerpt',
      status: 'accepted'
    },
    {
      id: 'old_img_dup',
      type: 'image',
      version: 1,
      data: { assetPath: ASSET_PATH, alt: '重复原图' },
      sourceRefs: [{ sourceId: 'src_1' }],
      origin: 'source_excerpt',
      status: 'accepted'
    }
  ]

  const relations: RelationRecord[] = [
    { id: 'rel_note_note', from: NOTE_ID, to: 'nt_other', type: 'relatedTo', origin: 'user', confirmed: true },
    { id: 'rel_block_block', from: 'old_b1', to: 'old_b2', type: 'relatedTo', origin: 'user', confirmed: false },
    { id: 'rel_note_block', from: NOTE_ID, to: 'old_b1', type: 'contains', origin: 'user', confirmed: false },
    {
      id: 'rel_kp_keep',
      from: NOTE_ID,
      to: knowledgePointId('函数'),
      type: 'belongsTo',
      origin: 'user',
      confirmed: true
    },
    {
      id: 'rel_kp_drop',
      from: NOTE_ID,
      to: knowledgePointId('旧知识点'),
      type: 'belongsTo',
      origin: 'user',
      confirmed: true
    }
  ]

  return {
    manifest,
    blocks,
    sources: [
      {
        id: 'src_1',
        kind: 'url',
        uri: 'https://example.test/a',
        title: '来源 A',
        retrievedAt: TIMESTAMP,
        contentHash: 'hash_a',
        snapshot: 'snapshots/src_a.txt'
      },
      {
        id: 'src_2',
        kind: 'file',
        uri: 'file:///b.txt',
        title: '来源 B',
        retrievedAt: TIMESTAMP,
        contentHash: 'hash_b',
        snapshot: 'snapshots/src_b.txt'
      }
    ],
    relations,
    assets: { [ASSET_PATH]: new Uint8Array([1, 2, 3, 4]) },
    // Deliberately not sorted: collectReorganizeInput must order by path.
    snapshots: {
      'snapshots/src_b.txt': '快照B的正文',
      'snapshots/src_a.txt': '快照A的正文'
    }
  }
}

function makeEnrichment(overrides: Partial<AiEnrichment> = {}): AiEnrichment {
  return {
    title: 'AI 新标题',
    summary: 'AI 新摘要',
    tags: ['函数', '导数'],
    subjects: ['数学'],
    primarySubject: '数学',
    knowledgePoints: [{ name: '函数' }, { name: '导数', paths: ['数学 / 导数'] }],
    importance: 4,
    difficulty: 2,
    type: 'summary',
    blocks: [
      {
        type: 'heading',
        data: { text: 'AI 标题块', level: 2 },
        sourceRefs: [{ sourceId: 'src_1' }],
        origin: 'source_excerpt'
      },
      {
        type: 'paragraph',
        data: { text: 'AI 正文内容' },
        sourceRefs: [{ sourceId: 'src_1' }],
        origin: 'ai_paraphrase'
      }
    ],
    ...overrides
  }
}

function fixedIds(): {
  createBlockId: () => string
  createKnowledgePointId: (name: string) => string
} {
  let blockCounter = 0
  let kpCounter = 0
  return {
    createBlockId: () => `bk_new_${++blockCounter}`,
    createKnowledgePointId: (name: string) => `kp_new_${++kpCounter}_${name.trim()}`
  }
}

describe('collectReorganizeInput', () => {
  it('prefers source snapshots, sorted by relative path, over block text', () => {
    const pkg = makePackage()
    const { input, warnings } = collectReorganizeInput(pkg)

    expect(input.sourceId).toBe('src_1')
    expect(input.title).toBe('旧标题')
    expect(input.maxChars).toBe(REORGANIZE_MAX_CHARS)
    expect(REORGANIZE_MAX_CHARS).toBe(0)
    expect(input.text).toContain('snapshots/src_a.txt')
    expect(input.text).toContain('snapshots/src_b.txt')
    expect(input.text).toContain('快照A的正文')
    expect(input.text).toContain('快照B的正文')
    expect(input.text.indexOf('快照A的正文')).toBeLessThan(input.text.indexOf('快照B的正文'))
    expect(input.text).not.toContain('旧正文块文本')
    expect(warnings.some((warning) => warning.includes('正文块'))).toBe(false)
  })

  it('falls back to readable block text when no snapshot is usable', () => {
    const pkg = makePackage()
    pkg.snapshots = {}
    const { input, warnings } = collectReorganizeInput(pkg)

    expect(input.text).toContain('旧正文块文本')
    expect(input.text).toContain('旧标题块')
    // Image blocks only contribute their alt text, never asset paths.
    expect(input.text).toContain('原图')
    expect(input.text).not.toContain(ASSET_PATH)
    expect(input.text).not.toContain('快照A的正文')
    expect(warnings.some((warning) => warning.includes('正文块'))).toBe(true)
    expect(warnings.some((warning) => warning.includes('完整文本'))).toBe(true)
  })

  it('treats empty snapshots as unusable and falls back to blocks', () => {
    const pkg = makePackage()
    pkg.snapshots = { 'snapshots/src_a.txt': '   ' }
    const { input, warnings } = collectReorganizeInput(pkg)

    expect(input.text).toContain('旧正文块文本')
    expect(warnings.some((warning) => warning.includes('空'))).toBe(true)
    expect(warnings.some((warning) => warning.includes('正文块'))).toBe(true)
  })

  it('throws a clear error when neither snapshots nor blocks contain text', () => {
    const pkg = makePackage()
    pkg.snapshots = {}
    pkg.blocks = [
      {
        id: 'only_divider',
        type: 'divider',
        version: 1,
        data: {},
        sourceRefs: [],
        origin: 'source_excerpt'
      }
    ]
    expect(() => collectReorganizeInput(pkg)).toThrow(/没有可整理的文本/)
  })

  it('warns when the package has no sources but still builds an input', () => {
    const pkg = makePackage()
    pkg.sources = []
    const { input, warnings } = collectReorganizeInput(pkg)

    expect(input.sourceId).toBe('')
    expect(input.text).toContain('快照A的正文')
    expect(warnings.some((warning) => warning.includes('来源'))).toBe(true)
  })
})

describe('buildReorganizedPackage', () => {
  it('builds a review candidate from AI output while preserving package identity, media, review state and surviving relations', () => {
    const pkg = makePackage()
    const before = structuredClone(pkg)
    const enrichment = makeEnrichment()
    const { input } = collectReorganizeInput(pkg)
    const { pkg: candidate, warnings } = buildReorganizedPackage(pkg, enrichment, input, fixedIds())

    // Manifest identity/version fields are preserved; title/summary come from AI.
    expect(candidate.manifest.noteId).toBe(NOTE_ID)
    expect(candidate.manifest.createdAt).toBe(TIMESTAMP)
    expect(candidate.manifest.updatedAt).toBe(pkg.manifest.updatedAt)
    expect(candidate.manifest.revision).toBe(3)
    expect(candidate.manifest.format).toBe(pkg.manifest.format)
    expect(candidate.manifest.formatVersion).toBe(pkg.manifest.formatVersion)
    expect(candidate.manifest.language).toBe(pkg.manifest.language)
    expect(candidate.manifest.files).toEqual(pkg.manifest.files)
    expect(candidate.manifest.title).toBe('AI 新标题')
    expect(candidate.manifest.summary).toBe('AI 新摘要')

    // Metadata comes from AI, status is reset to needs_review, old review state survives.
    expect(candidate.manifest.metadata.status).toBe('needs_review')
    expect(candidate.manifest.metadata.review).toEqual(makeReview())
    expect(candidate.manifest.metadata.review).not.toBe(pkg.manifest.metadata.review)
    expect(candidate.manifest.metadata.tags).toEqual(['函数', '导数'])
    expect(candidate.manifest.metadata.subjects).toEqual(['数学'])
    expect(candidate.manifest.metadata.primarySubject).toBe('数学')
    expect(candidate.manifest.metadata.importance).toBe(4)
    expect(candidate.manifest.metadata.difficulty).toBe(2)
    expect(candidate.manifest.metadata.types).toEqual(['summary'])
    expect(candidate.manifest.metadata.knowledgePoints.map((kp) => kp.id)).toEqual([
      'kp_new_1_函数',
      'kp_new_2_导数'
    ])

    // AI blocks come first with fresh ids; old text blocks are gone.
    expect(candidate.blocks.map((block) => block.id)).toEqual(['bk_new_1', 'bk_new_2', 'bk_new_3'])
    expect(candidate.blocks[0].type).toBe('heading')
    expect(candidate.blocks[0].status).toBe('needs_review')
    expect(candidate.blocks[1].type).toBe('paragraph')
    expect(candidate.blocks[1].data.text).toBe('AI 正文内容')
    expect(candidate.blocks[1].sourceRefs).toEqual([{ sourceId: 'src_1' }])
    expect(candidate.blocks[1].status).toBe('needs_review')
    expect(candidate.blocks.some((block) => block.id.startsWith('old_'))).toBe(false)
    expect(JSON.stringify(candidate.blocks)).not.toContain('旧正文块文本')

    // The existing image block is re-appended once (assetPath dedupe), with a fresh id.
    const imageBlocks = candidate.blocks.filter((block) => block.type === 'image')
    expect(imageBlocks).toHaveLength(1)
    expect(imageBlocks[0].id).toBe('bk_new_3')
    expect(imageBlocks[0].data.assetPath).toBe(ASSET_PATH)
    expect(imageBlocks[0].data.alt).toBe('原图')
    expect(imageBlocks[0].status).toBe('accepted')
    expect(imageBlocks[0].sourceRefs).toEqual([{ sourceId: 'src_1' }])

    // Relations: note/note kept; old block relations dropped; surviving KP remapped; removed KP dropped.
    expect(candidate.relations.map((relation) => relation.id)).toEqual(['rel_note_note', 'rel_kp_keep'])
    expect(candidate.relations.find((relation) => relation.id === 'rel_note_note')).toEqual(
      pkg.relations[0]
    )
    expect(candidate.relations.find((relation) => relation.id === 'rel_kp_keep')?.to).toBe(
      'kp_new_1_函数'
    )
    expect(warnings.some((warning) => warning.includes('已删除 3 条'))).toBe(true)

    // Sources/assets/snapshots are preserved untouched.
    expect(candidate.sources).toEqual(pkg.sources)
    expect(candidate.assets).toEqual(pkg.assets)
    expect(candidate.snapshots).toEqual(pkg.snapshots)

    // The original package is never mutated.
    expect(pkg).toEqual(before)
    expect(pkg.manifest.metadata.status).toBe('approved')
    expect(pkg.manifest.metadata.review).toEqual(makeReview())
    expect(pkg.manifest.title).toBe('旧标题')
    expect(pkg.manifest.summary).toBe('旧摘要')
    expect(pkg.manifest.metadata.knowledgePoints.map((kp) => kp.name)).toEqual(['函数', '旧知识点'])

    // The candidate is schema-valid.
    expect(() => parseManifest(candidate.manifest)).not.toThrow()
    expect(() => parseBlocks(candidate.blocks)).not.toThrow()
    expect(() => parseRelations(candidate.relations)).not.toThrow()
    expect(() => parseSources(candidate.sources)).not.toThrow()
  })

  it('drops AI image blocks that have no valid asset path and warns', () => {
    const pkg = makePackage()
    const enrichment = makeEnrichment({
      blocks: [
        {
          type: 'paragraph',
          data: { text: '保留段落' },
          sourceRefs: [{ sourceId: 'src_1' }],
          origin: 'ai_paraphrase'
        },
        { type: 'image', data: { alt: '没有路径' }, sourceRefs: [], origin: 'ai_inference' },
        {
          type: 'image',
          data: { assetPath: 'assets/originals/missing.png' },
          sourceRefs: [],
          origin: 'ai_inference'
        }
      ]
    })
    const { input } = collectReorganizeInput(pkg)
    let counter = 0
    const { pkg: candidate, warnings } = buildReorganizedPackage(pkg, enrichment, input, {
      createBlockId: () => `bk_img_${++counter}`
    })

    // Only the paragraph and the pre-existing real image survive.
    expect(candidate.blocks.map((block) => block.type)).toEqual(['paragraph', 'image'])
    expect(candidate.blocks[1].data.assetPath).toBe(ASSET_PATH)
    expect(candidate.blocks.some((block) => block.data.alt === '没有路径')).toBe(false)
    expect(candidate.blocks.some((block) => block.data.assetPath === 'assets/originals/missing.png')).toBe(
      false
    )
    expect(
      warnings.some((warning) => warning.includes('2 个图片块') && warning.includes('已剔除'))
    ).toBe(true)
    expect(() => parseManifest(candidate.manifest)).not.toThrow()
    expect(() => parseBlocks(candidate.blocks)).not.toThrow()
  })

  it('keeps an AI image block that references an existing asset and does not duplicate the old image block', () => {
    const pkg = makePackage()
    const enrichment = makeEnrichment({
      blocks: [
        {
          type: 'image',
          data: { assetPath: ASSET_PATH, alt: 'AI 复用的图' },
          sourceRefs: [{ sourceId: 'src_1' }],
          origin: 'ai_paraphrase'
        }
      ]
    })
    const { input } = collectReorganizeInput(pkg)
    const { pkg: candidate, warnings } = buildReorganizedPackage(pkg, enrichment, input, fixedIds())

    expect(candidate.blocks).toHaveLength(1)
    expect(candidate.blocks[0].id).toBe('bk_new_1')
    expect(candidate.blocks[0].data.alt).toBe('AI 复用的图')
    expect(warnings.some((warning) => warning.includes('图片块'))).toBe(false)
    expect(() => parseManifest(candidate.manifest)).not.toThrow()
    expect(() => parseBlocks(candidate.blocks)).not.toThrow()
  })

  it('skips old image blocks whose asset is missing and warns', () => {
    const pkg = makePackage()
    pkg.blocks = pkg.blocks.map((block) =>
      block.id === 'old_img_1'
        ? { ...block, data: { assetPath: 'assets/originals/gone.png', alt: '丢失的图' } }
        : block
    )
    pkg.blocks = pkg.blocks.filter((block) => block.id !== 'old_img_dup')
    const { input } = collectReorganizeInput(pkg)
    const { pkg: candidate, warnings } = buildReorganizedPackage(pkg, makeEnrichment(), input, fixedIds())

    expect(candidate.blocks.some((block) => block.type === 'image')).toBe(false)
    expect(
      warnings.some((warning) => warning.includes('1 个图片块') && warning.includes('已跳过'))
    ).toBe(true)
    expect(() => parseManifest(candidate.manifest)).not.toThrow()
    expect(() => parseBlocks(candidate.blocks)).not.toThrow()
  })

  it('keeps locateable corrections (whitespace-normalized, text and pages) and filters fabricated ones', () => {
    const pkg = makePackage()
    const { input } = collectReorganizeInput(pkg)
    const withPages = { ...input, pages: [{ page: 2, text: '第一页  内容' }] }
    const corrections: AiCorrection[] = [
      {
        category: 'fact',
        severity: 'high',
        original: '快照A的正文',
        suggestion: '快照A的正文（订正）',
        reason: '与资料 B 的表述矛盾'
      },
      {
        category: 'wording',
        severity: 'low',
        original: '快照B的正文',
        suggestion: '快照B的正文（订正）',
        reason: '错别字'
      },
      {
        category: 'logic',
        severity: 'medium',
        original: '第一页\n内容',
        suggestion: '第一页的内容',
        reason: '跨页引用错位'
      },
      {
        category: 'citation',
        severity: 'medium',
        original: '资料中并不存在的原句',
        suggestion: '无',
        reason: '模型幻觉'
      }
    ]
    const enrichment = makeEnrichment({ corrections })
    const { pkg: candidate, corrections: kept, warnings } = buildReorganizedPackage(
      pkg,
      enrichment,
      withPages,
      fixedIds()
    )

    expect(kept).toHaveLength(3)
    expect(kept.map((item) => item.original)).toEqual(['快照A的正文', '快照B的正文', '第一页\n内容'])
    expect(kept[0]).toEqual(corrections[0])
    expect(kept[0]).not.toBe(corrections[0])
    expect(kept[2].suggestion).toBe('第一页的内容')
    expect(
      warnings.some(
        (warning) => warning.includes('1 条') && warning.includes('无法在输入资料中定位')
      )
    ).toBe(true)
    expect(() => parseManifest(candidate.manifest)).not.toThrow()
    expect(() => parseBlocks(candidate.blocks)).not.toThrow()
  })

  it('returns no corrections and no correction warning for legacy output without corrections', () => {
    const pkg = makePackage()
    const { input } = collectReorganizeInput(pkg)
    const { corrections, warnings } = buildReorganizedPackage(pkg, makeEnrichment(), input, fixedIds())

    expect(corrections).toEqual([])
    expect(warnings.some((warning) => warning.includes('纠错'))).toBe(false)
  })
})
