import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SearchIndex,
  buildFtsQuery,
  parseSearchQuery,
  segmentText,
  type SearchOptions,
  type SearchResult
} from '../src/core/search'
import {
  createNoteManifest,
  emptyMetadata,
  type Block,
  type BlockData,
  type BlockType,
  type NoteMetadata,
  type NotePackageData
} from '../src/core/types'

interface BlockSpec {
  id?: string
  type?: BlockType
  text?: string
  data?: BlockData
}

interface NoteSpec {
  id: string
  title: string
  summary?: string
  updatedAt: string
  createdAt?: string
  revision?: number
  metadata?: Partial<NoteMetadata>
  blocks?: BlockSpec[]
}

function makeNote(spec: NoteSpec): NotePackageData {
  const metadata: NoteMetadata = { ...emptyMetadata(), ...(spec.metadata ?? {}) }
  const manifest = createNoteManifest(
    spec.id,
    spec.title,
    metadata,
    spec.createdAt ?? '2026-01-01T00:00:00.000Z'
  )
  manifest.summary = spec.summary ?? ''
  manifest.updatedAt = spec.updatedAt
  manifest.revision = spec.revision ?? 1
  const blocks: Block[] = (spec.blocks ?? []).map((specBlock, position) => ({
    id: specBlock.id ?? `${spec.id}_b${position}`,
    type: specBlock.type ?? 'paragraph',
    version: 1,
    data: {
      ...(specBlock.data ?? {}),
      ...(specBlock.text !== undefined ? { text: specBlock.text } : {})
    },
    origin: 'source_excerpt',
    sourceRefs: []
  }))
  return { manifest, blocks, sources: [], relations: [], assets: {}, snapshots: {} }
}

/** Fixture with nine notes covering all indexed fields, filters and sorts. */
function fixtureNotes(): NotePackageData[] {
  return [
    makeNote({
      id: 'nt_a',
      title: '导数的几何意义',
      summary: '理解导数与切线斜率',
      updatedAt: '2026-01-01T00:00:00.000Z',
      metadata: {
        subjects: ['数学'],
        primarySubject: '数学',
        tags: ['高考', '函数'],
        types: ['detail_note'],
        status: 'approved',
        knowledgePoints: [{ id: 'kp_calc', name: '导数', paths: ['数学 / 函数 / 导数'] }],
        importance: 5,
        difficulty: 3
      },
      blocks: [
        { type: 'heading', text: '一、导数的定义', data: { level: 2 } },
        { text: '导数是函数在某一点处的瞬时变化率，几何上表示切线的斜率。' },
        { type: 'list', data: { items: ['平均变化率', '瞬时变化率'], ordered: false } },
        {
          type: 'question',
          data: {
            stem: '求函数 f(x)=x^2 在 x=1 处的导数。',
            options: ['A. 1', 'B. 2'],
            answer: 'B',
            analysis: '由定义可得 2。'
          }
        },
        {
          type: 'image',
          data: { assetPath: 'assets/originals/secret-diagram.png', alt: '切线与割线的示意图' }
        },
        {
          type: 'table',
          data: {
            header: ['x', 'f(x)'],
            rows: [
              ['0', '0'],
              ['1', '1']
            ],
            caption: '函数值对照表'
          }
        }
      ]
    }),
    makeNote({
      id: 'nt_c',
      title: '单调性的判断',
      updatedAt: '2026-01-03T00:00:00.000Z',
      metadata: {
        subjects: ['数学'],
        tags: ['函数'],
        types: ['concept_card'],
        status: 'ai_draft',
        knowledgePoints: [{ id: 'kp_mono', name: '单调性', paths: ['数学 / 函数 / 单调性'] }],
        importance: 2,
        difficulty: 5
      },
      blocks: [{ text: '判断函数单调性需要考察导数的符号。' }]
    }),
    makeNote({
      id: 'nt_m',
      title: '矩阵与导数',
      updatedAt: '2026-01-02T00:00:00.000Z',
      metadata: {
        subjects: ['数学', '物理'],
        primarySubject: '物理',
        tags: ['函数', '重点'],
        types: ['mistake'],
        status: 'needs_review',
        knowledgePoints: [{ id: 'kp_calc2', name: '导数', paths: ['数学 / 高等数学 / 导数'] }],
        importance: 4,
        difficulty: 4
      },
      blocks: [{ text: '矩阵求导用于优化问题，导数与矩阵结合紧密。' }]
    }),
    makeNote({
      id: 'nt_b',
      title: '极限与连续',
      updatedAt: '2026-01-04T00:00:00.000Z',
      metadata: {
        subjects: ['数学'],
        tags: ['高考'],
        types: ['summary'],
        status: 'unorganized',
        knowledgePoints: [{ id: 'kp_lim', name: '极限' }],
        importance: 3,
        difficulty: 1
      },
      blocks: [{ text: '极限是描述函数变化趋势的基本概念，连续是函数图像没有断裂的性质。' }]
    }),
    makeNote({
      id: 'nt_g',
      title: '牛顿第二定律',
      updatedAt: '2026-01-05T00:00:00.000Z',
      metadata: {
        subjects: ['物理'],
        tags: ['物理', '重点'],
        types: ['summary'],
        status: 'approved',
        knowledgePoints: [
          { id: 'kp_nd', name: '牛顿第二定律', paths: ['物理 / 力学 / 牛顿第二定律'] }
        ],
        importance: 4,
        difficulty: 2
      },
      blocks: [{ text: '力等于质量乘以加速度，用于物理计算。' }]
    }),
    makeNote({
      id: 'nt_p1',
      title: '切线',
      updatedAt: '2026-01-06T00:00:00.000Z',
      metadata: {
        subjects: ['数学'],
        tags: ['函数'],
        types: ['detail_note'],
        status: 'approved',
        knowledgePoints: [{ id: 'kp_tan', name: '切线' }],
        importance: 3,
        difficulty: 2
      },
      blocks: [{ text: '直线的切线斜率等于导数。' }]
    }),
    makeNote({
      id: 'nt_p3',
      title: '切线与斜率',
      updatedAt: '2026-01-07T00:00:00.000Z',
      metadata: {
        subjects: ['数学'],
        tags: ['函数'],
        types: ['other'],
        status: 'needs_review',
        knowledgePoints: [{ id: 'kp_slope', name: '斜率' }],
        importance: 1,
        difficulty: 2
      },
      blocks: [{ text: '切线是割线的极限，斜率描述倾斜程度。' }]
    }),
    makeNote({
      id: 'nt_e',
      title: 'CNN 卷积神经网络',
      updatedAt: '2026-01-08T00:00:00.000Z',
      metadata: {
        subjects: ['计算机'],
        primarySubject: '计算机',
        tags: ['AI', '图像'],
        types: ['detail_note'],
        status: 'approved',
        knowledgePoints: [
          { id: 'kp_cnn', name: '卷积神经网络', paths: ['计算机 / 深度学习 / 卷积神经网络'] }
        ],
        importance: 4,
        difficulty: 4
      },
      blocks: [{ text: '卷积神经网络通过局部感受野提取图像特征。' }]
    }),
    makeNote({
      id: 'nt_l',
      title: '长文本示例',
      updatedAt: '2026-01-09T00:00:00.000Z',
      blocks: [{ text: `${'甲'.repeat(400)}目标词${'乙'.repeat(400)}` }]
    })
  ]
}

function seed(index: SearchIndex): void {
  for (const note of fixtureNotes()) {
    index.indexNote(note, `notes/${note.manifest.noteId}.not`)
  }
}

function ids(result: SearchResult): string[] {
  return result.hits.map((hit) => hit.note.id)
}

function sortedIds(result: SearchResult): string[] {
  return ids(result).sort()
}

let dir: string
let index: SearchIndex

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zhixia-search-test-'))
  index = new SearchIndex(join(dir, 'search.db'))
})

afterEach(() => {
  index.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('tokenization and query parsing', () => {
  it('segments Chinese and Latin deterministically', () => {
    const tokens = segmentText('深度学习是机器学习的一个分支，CNN 卷积神经网络 v2.0')
    expect(tokens).toContain('深度')
    expect(tokens).toContain('学习')
    expect(tokens).toContain('卷积')
    expect(tokens).toContain('神经')
    expect(tokens).toContain('cnn')
    expect(tokens).toContain('v2')
    expect(tokens).not.toContain('CNN')
    expect(tokens).not.toContain('的')
    expect(segmentText('深度学习')).toEqual(segmentText('深度学习'))
    expect(new Set(tokens).size).toBe(tokens.length)
  })

  it('keeps whole CJK words alongside bigrams', () => {
    const tokens = segmentText('抛物线')
    expect(tokens).toContain('抛物线')
    expect(tokens).toContain('抛物')
    expect(tokens).toContain('物线')
  })

  it('parses included terms, quoted phrases and exclusions', () => {
    expect(parseSearchQuery('导数 "几何意义" -矩阵')).toEqual({
      include: ['导数'],
      exclude: ['矩阵'],
      phrases: ['几何意义']
    })
    expect(parseSearchQuery('-"线性 代数" 函数')).toEqual({
      include: ['函数'],
      exclude: ['线性 代数'],
      phrases: []
    })
    expect(parseSearchQuery('"unterminated phrase')).toEqual({
      include: [],
      exclude: [],
      phrases: ['unterminated phrase']
    })
    expect(parseSearchQuery('')).toEqual({ include: [], exclude: [], phrases: [] })
    expect(parseSearchQuery('   -  ')).toEqual({ include: [], exclude: [], phrases: [] })
  })

  it('builds a safe FTS expression', () => {
    expect(buildFtsQuery('导数 几何')).toBe('"导数" AND "几何"')
    // "卷积" segments into two single-character words (卷 | 积), so it has no
    // FTS bigram and is enforced by the LIKE part of the plan instead.
    expect(buildFtsQuery('CNN 卷积')).toBe('"cnn"')
    expect(buildFtsQuery('"几何意义"')).toBe('')
    expect(buildFtsQuery('导数 -矩阵')).toBe('"导数"')
    expect(buildFtsQuery('导')).toBe('')
    expect(buildFtsQuery('   ')).toBe('')

    // FTS operators typed by a user become quoted literal terms, never syntax.
    const tricky = buildFtsQuery('导数 OR NEAR(函数) 矩阵* -布尔')
    const parts = tricky.split(' AND ')
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts) {
      expect(part).toMatch(/^"[^"]*"$/)
    }
    expect(tricky).toContain('"导数"')
    expect(tricky).toContain('"矩阵"')
    expect(tricky).not.toContain('OR')
    expect(tricky).not.toContain('NEAR')
    expect(tricky).not.toContain('*')
  })
})

describe('SearchIndex indexing and search', () => {
  beforeEach(() => {
    seed(index)
  })

  it('indexes notes and blocks and returns full summaries', () => {
    expect(index.stats()).toEqual({ notes: 9, blocks: 14 })
    index.migrate() // idempotent
    expect(index.stats()).toEqual({ notes: 9, blocks: 14 })

    const result = index.search({ query: '几何意义' })
    expect(result.queryMode).toBe('fts')
    expect(result.total).toBe(1)
    expect(result.tookMs).toBeGreaterThanOrEqual(0)
    expect(ids(result)).toEqual(['nt_a'])

    const hit = result.hits[0]
    expect(hit.score).toBeLessThan(0) // bm25: lower is better
    expect(hit.note.id).toBe('nt_a')
    expect(hit.note.title).toBe('导数的几何意义')
    expect(hit.note.path).toBe('notes/nt_a.not')
    expect(hit.note.summary).toBe('理解导数与切线斜率')
    expect(hit.note.createdAt).toBe('2026-01-01T00:00:00.000Z')
    expect(hit.note.updatedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(hit.note.revision).toBe(1)
    expect(hit.note.blockCount).toBe(6)
    expect(hit.note.sourceCount).toBe(0)
    expect(hit.note.metadata).toEqual({
      subjects: ['数学'],
      primarySubject: '数学',
      tags: ['高考', '函数'],
      types: ['detail_note'],
      status: 'approved',
      knowledgePoints: [{ id: 'kp_calc', name: '导数', paths: ['数学 / 函数 / 导数'] }],
      importance: 5,
      difficulty: 3
    })
  })

  it('indexes title, summary, list items, questions, tables and image alt text', () => {
    expect(sortedIds(index.search({ query: '几何意义' }))).toEqual(['nt_a']) // title
    expect(ids(index.search({ query: '瞬时变化率' }))).toEqual(['nt_a']) // paragraph + list
    expect(ids(index.search({ query: '平均变化率' }))).toEqual(['nt_a']) // list item
    expect(ids(index.search({ query: 'B' }))).toEqual(['nt_a']) // question options/answer
    expect(ids(index.search({ query: '对照表' }))).toEqual(['nt_a']) // table caption
    expect(ids(index.search({ query: '示意图' }))).toEqual(['nt_a']) // image alt
    expect(sortedIds(index.search({ query: '割线' }))).toEqual(['nt_a', 'nt_p3']) // image alt
    expect(index.search({ query: '理解' }).total).toBe(1) // summary
  })

  it('does not index asset paths', () => {
    for (const query of ['secret', 'originals', 'diagram']) {
      const result = index.search({ query })
      expect(result.queryMode).toBe('fts')
      expect(result.total).toBe(0)
      expect(result.hits).toEqual([])
    }
  })

  it('requires every term to match (AND)', () => {
    const result = index.search({ query: '导数 斜率' })
    expect(result.queryMode).toBe('fts')
    expect(sortedIds(result)).toEqual(['nt_a', 'nt_p1'])
    expect(sortedIds(index.search({ query: 'cnn 图像' }))).toEqual(['nt_e'])
    expect(sortedIds(index.search({ query: '导数 矩阵' }))).toEqual(['nt_m'])
    expect(result.total).toBe(2)
  })

  it('falls back to LIKE for single-character terms', () => {
    const single = index.search({ query: '极' })
    expect(single.queryMode).toBe('like')
    expect(sortedIds(single)).toEqual(['nt_b', 'nt_p3'])
    expect(single.total).toBe(2)
    expect(single.hits.every((hit) => hit.score === 0)).toBe(true)

    const another = index.search({ query: '导' })
    expect(another.queryMode).toBe('like')
    expect(sortedIds(another)).toEqual(['nt_a', 'nt_c', 'nt_m', 'nt_p1'])

    // A single-character term mixed with a multi-character term keeps FTS for
    // the multi-character part and enforces the single character via LIKE.
    const mixed = index.search({ query: '导 斜率' })
    expect(mixed.queryMode).toBe('fts')
    expect(sortedIds(mixed)).toEqual(['nt_a', 'nt_p1'])
  })

  it('matches quoted phrases literally', () => {
    const onlyPhrase = index.search({ query: '"切线斜率"' })
    expect(onlyPhrase.queryMode).toBe('like')
    expect(sortedIds(onlyPhrase)).toEqual(['nt_a', 'nt_p1'])
    expect(onlyPhrase.hits.every((hit) => hit.score === 0)).toBe(true)

    const termAndPhrase = index.search({ query: '导数 "切线斜率"' })
    expect(termAndPhrase.queryMode).toBe('fts')
    expect(sortedIds(termAndPhrase)).toEqual(['nt_a', 'nt_p1'])

    const longerPhrase = index.search({ query: '"切线是割线的极限"' })
    expect(sortedIds(longerPhrase)).toEqual(['nt_p3'])
  })

  it('excludes -terms and -"phrases" over blocks', () => {
    const excluding = index.search({ query: '导数 -矩阵' })
    expect(excluding.queryMode).toBe('fts')
    expect(sortedIds(excluding)).toEqual(['nt_a', 'nt_c', 'nt_p1'])

    const excludingPhrase = index.search({ query: '导数 -"切线斜率"' })
    expect(excludingPhrase.queryMode).toBe('fts')
    expect(sortedIds(excludingPhrase)).toEqual(['nt_c', 'nt_m'])

    // Only exclusions: list mode with a NOT EXISTS filter.
    const list = index.search({ query: '-矩阵' })
    expect(list.queryMode).toBe('list')
    expect(list.total).toBe(8)
    expect(ids(list)).not.toContain('nt_m')
    expect(ids(list)).toEqual([
      'nt_l',
      'nt_e',
      'nt_p3',
      'nt_p1',
      'nt_g',
      'nt_b',
      'nt_c',
      'nt_a'
    ])
  })

  it('applies combinable filters with the documented semantics', () => {
    const base = index.search({ query: '导数' })
    expect(sortedIds(base)).toEqual(['nt_a', 'nt_c', 'nt_m', 'nt_p1'])

    expect(sortedIds(index.search({ query: '导数', filters: { types: ['detail_note'] } }))).toEqual([
      'nt_a',
      'nt_p1'
    ])
    expect(
      sortedIds(index.search({ query: '导数', filters: { types: ['mistake', 'concept_card'] } }))
    ).toEqual(['nt_c', 'nt_m'])
    expect(sortedIds(index.search({ query: '导数', filters: { statuses: ['approved'] } }))).toEqual([
      'nt_a',
      'nt_p1'
    ])
    expect(
      sortedIds(index.search({ query: '导数', filters: { statuses: ['ai_draft', 'needs_review'] } }))
    ).toEqual(['nt_c', 'nt_m'])

    // tags: ALL listed tags must be present.
    expect(sortedIds(index.search({ query: '导数', filters: { tags: ['函数'] } }))).toEqual([
      'nt_a',
      'nt_c',
      'nt_m',
      'nt_p1'
    ])
    expect(sortedIds(index.search({ query: '导数', filters: { tags: ['高考', '函数'] } }))).toEqual(
      ['nt_a']
    )
    expect(sortedIds(index.search({ query: '导数', filters: { tags: ['函数', '重点'] } }))).toEqual(
      ['nt_m']
    )

    // subjects: ANY listed subject may match.
    expect(
      sortedIds(index.search({ query: '导数', filters: { subjects: ['数学'] } }))
    ).toEqual(['nt_a', 'nt_c', 'nt_m', 'nt_p1'])
    expect(sortedIds(index.search({ query: '导数', filters: { subjects: ['物理'] } }))).toEqual([
      'nt_m'
    ])
    expect(index.search({ query: '导数', filters: { subjects: ['计算机'] } }).total).toBe(0)

    // knowledgePoint matches either a point name or one of its paths.
    expect(
      sortedIds(index.search({ query: '导数', filters: { knowledgePoint: '导数' } }))
    ).toEqual(['nt_a', 'nt_m'])
    expect(
      sortedIds(index.search({ query: '导数', filters: { knowledgePoint: '单调性' } }))
    ).toEqual(['nt_c'])
    expect(
      sortedIds(index.search({ query: '导数', filters: { knowledgePoint: '切线' } }))
    ).toEqual(['nt_p1'])
    expect(
      sortedIds(
        index.search({ query: '导数', filters: { knowledgePoint: '数学 / 高等数学 / 导数' } })
      )
    ).toEqual(['nt_m'])

    expect(
      sortedIds(index.search({ query: '导数', filters: { minImportance: 4 } }))
    ).toEqual(['nt_a', 'nt_m'])
    expect(
      sortedIds(index.search({ query: '导数', filters: { maxDifficulty: 3 } }))
    ).toEqual(['nt_a', 'nt_p1'])

    const combined = index.search({
      query: '导数',
      filters: {
        types: ['detail_note'],
        statuses: ['approved'],
        tags: ['函数'],
        subjects: ['数学'],
        knowledgePoint: '导数',
        minImportance: 4,
        maxDifficulty: 4
      }
    })
    expect(sortedIds(combined)).toEqual(['nt_a'])
  })

  it('returns plain-text snippets trimmed around the match', () => {
    const short = index.search({ query: '瞬时变化率' })
    const shortHit = short.hits[0]
    expect(shortHit.snippet).toContain('瞬时变化率')
    expect(shortHit.snippet.length).toBeLessThanOrEqual(180)
    expect(shortHit.snippet).not.toContain('<')

    // A match that exists only in the summary falls back to the summary.
    const summaryOnly = index.search({ query: '理解' })
    expect(summaryOnly.hits[0].snippet).toContain('理解')
    expect(summaryOnly.hits[0].snippet.length).toBeLessThanOrEqual(180)

    const long = index.search({ query: '目标词' })
    expect(ids(long)).toEqual(['nt_l'])
    const snippet = long.hits[0].snippet
    expect(snippet.startsWith('…')).toBe(true)
    expect(snippet.endsWith('…')).toBe(true)
    expect(snippet).toContain('目标词')
    expect(snippet.length).toBeLessThanOrEqual(180)
    expect(snippet.length).toBeGreaterThan(120)
  })

  it('returns an empty result for unmatched queries', () => {
    const result = index.search({ query: '不存在的关键词' })
    expect(result.queryMode).toBe('fts')
    expect(result.total).toBe(0)
    expect(result.hits).toEqual([])
    expect(result.tookMs).toBeGreaterThanOrEqual(0)

    const filtered = index.search({ filters: { tags: ['不存在标签'] } })
    expect(filtered.queryMode).toBe('list')
    expect(filtered.total).toBe(0)
  })

  it('lists and sorts notes for an empty query', () => {
    const all = index.search()
    expect(all.queryMode).toBe('list')
    expect(all.total).toBe(9)
    expect(all.hits.every((hit) => hit.score === 0)).toBe(true)
    expect(ids(all)).toEqual([
      'nt_l',
      'nt_e',
      'nt_p3',
      'nt_p1',
      'nt_g',
      'nt_b',
      'nt_c',
      'nt_m',
      'nt_a'
    ])

    const page = index.search({ limit: 2, offset: 1 })
    expect(page.total).toBe(9)
    expect(ids(page)).toEqual(['nt_e', 'nt_p3'])

    expect(index.search({ limit: 500 }).hits.length).toBe(9) // capped at 100, not exceeded
    expect(index.search({ offset: 50 }).hits).toEqual([])
    expect(index.search({ offset: 50 }).total).toBe(9)

    expect(ids(index.search({ sort: 'updated' }))).toEqual(ids(all))
    expect(ids(index.search({ sort: 'importance' }))).toEqual([
      'nt_a',
      'nt_e',
      'nt_g',
      'nt_m',
      'nt_l',
      'nt_p1',
      'nt_b',
      'nt_c',
      'nt_p3'
    ])
    expect(ids(index.search({ sort: 'difficulty' }))).toEqual([
      'nt_b',
      'nt_p3',
      'nt_p1',
      'nt_g',
      'nt_l',
      'nt_a',
      'nt_e',
      'nt_m',
      'nt_c'
    ])

    const filtered = index.search({ filters: { tags: ['函数'] } })
    expect(filtered.queryMode).toBe('list')
    expect(filtered.total).toBe(5)
    expect(ids(filtered)).toEqual(['nt_p3', 'nt_p1', 'nt_c', 'nt_m', 'nt_a'])

    // Default limit is 20.
    const options: SearchOptions = { limit: 1 }
    expect(index.search(options).hits.length).toBe(1)
  })
})

describe('SearchIndex updates, removal, clearing and transactions', () => {
  it('updates a note in place and keeps the index consistent', () => {
    const v1 = makeNote({
      id: 'nt_u',
      title: '苹果旧闻',
      updatedAt: '2026-02-01T00:00:00.000Z',
      metadata: {
        subjects: ['经典'],
        tags: ['陈旧'],
        knowledgePoints: [{ id: 'kp_old', name: '复古' }]
      },
      blocks: [{ text: '旧内容苹果香蕉。' }]
    })
    index.indexNote(v1)
    expect(index.stats()).toEqual({ notes: 1, blocks: 1 })
    expect(index.search({ query: '苹果' }).total).toBe(1)

    // Re-indexing the same package is idempotent.
    index.indexNote(v1)
    expect(index.stats()).toEqual({ notes: 1, blocks: 1 })
    expect(index.search({ query: '苹果' }).total).toBe(1)

    const v2 = makeNote({
      id: 'nt_u',
      title: '葡萄新报',
      updatedAt: '2026-02-02T00:00:00.000Z',
      revision: 2,
      metadata: {
        subjects: ['现代'],
        tags: ['新鲜'],
        knowledgePoints: [{ id: 'kp_new', name: '摩登' }]
      },
      blocks: [{ text: '新内容葡萄橙子。' }, { text: '第二块：柠檬。' }]
    })
    index.indexNote(v2)
    expect(index.stats()).toEqual({ notes: 1, blocks: 2 })

    // Old tokens are gone from the FTS row and from filters.
    expect(index.search({ query: '苹果' }).total).toBe(0)
    expect(index.search({ query: '香蕉' }).total).toBe(0)
    expect(index.search({ query: '旧闻' }).total).toBe(0)
    expect(index.search({ query: '陈旧' }).total).toBe(0)
    expect(index.search({ filters: { knowledgePoint: '复古' } }).total).toBe(0)
    expect(index.search({ filters: { subjects: ['经典'] } }).total).toBe(0)

    const updated = index.search({ query: '葡萄' })
    expect(updated.total).toBe(1)
    const note = updated.hits[0].note
    expect(note.title).toBe('葡萄新报')
    expect(note.updatedAt).toBe('2026-02-02T00:00:00.000Z')
    expect(note.revision).toBe(2)
    expect(note.blockCount).toBe(2)
    expect(note.metadata.tags).toEqual(['新鲜'])
    expect(note.metadata.subjects).toEqual(['现代'])
    expect(note.metadata.knowledgePoints.map((point) => point.name)).toEqual(['摩登'])
    expect(index.search({ query: '新鲜' }).total).toBe(1)
    expect(index.search({ query: '摩登' }).total).toBe(1)
    expect(ids(index.search({ query: '柠檬' }))).toEqual(['nt_u'])
  })

  it('removes notes and all their rows', () => {
    index.indexNote(
      makeNote({
        id: 'nt_r',
        title: '待删除笔记',
        updatedAt: '2026-02-03T00:00:00.000Z',
        metadata: { tags: ['删除测试'] },
        blocks: [{ text: '一段会被删除的苹果内容。' }, { text: '另一块。' }]
      })
    )
    expect(index.stats()).toEqual({ notes: 1, blocks: 2 })
    expect(index.search({ query: '苹果' }).total).toBe(1)

    index.removeNote('nt_r')
    expect(index.stats()).toEqual({ notes: 0, blocks: 0 })
    expect(index.search({ query: '苹果' }).total).toBe(0)
    expect(index.search({ query: '删除测试' }).total).toBe(0)
    expect(index.search().total).toBe(0)

    index.removeNote('nt_r') // removing a missing note is a no-op
    expect(index.stats()).toEqual({ notes: 0, blocks: 0 })
  })

  it('clears every table', () => {
    index.indexNote(
      makeNote({
        id: 'nt_1',
        title: '清理测试一',
        updatedAt: '2026-02-04T00:00:00.000Z',
        blocks: [{ text: '清理测试葡萄。' }]
      })
    )
    index.indexNote(
      makeNote({
        id: 'nt_2',
        title: '清理测试二',
        updatedAt: '2026-02-05T00:00:00.000Z',
        blocks: [{ text: '清理测试橙子。' }]
      })
    )
    expect(index.stats()).toEqual({ notes: 2, blocks: 2 })

    index.clear()
    expect(index.stats()).toEqual({ notes: 0, blocks: 0 })
    expect(index.search({ query: '葡萄' }).total).toBe(0)
    expect(index.search({ query: '橙子' }).total).toBe(0)
    const empty = index.search()
    expect(empty.queryMode).toBe('list')
    expect(empty.total).toBe(0)

    // The index is usable again after clear.
    index.indexNote(
      makeNote({
        id: 'nt_3',
        title: '清理后重建',
        updatedAt: '2026-02-06T00:00:00.000Z',
        blocks: [{ text: '重建后的柠檬内容。' }]
      })
    )
    expect(index.stats()).toEqual({ notes: 1, blocks: 1 })
    expect(ids(index.search({ query: '柠檬' }))).toEqual(['nt_3'])
  })

  it('rolls back indexNote inside a failing transaction and commits otherwise', () => {
    const rollbackNote = makeNote({
      id: 'nt_tx_rb',
      title: '事务回滚测试',
      updatedAt: '2026-02-07T00:00:00.000Z',
      blocks: [{ text: '回滚测试内容。' }]
    })
    expect(() =>
      index.transaction(() => {
        index.indexNote(rollbackNote)
        expect(index.stats().notes).toBe(1)
        throw new Error('rollback')
      })
    ).toThrow('rollback')
    expect(index.stats()).toEqual({ notes: 0, blocks: 0 })
    expect(index.search({ query: '事务回滚' }).total).toBe(0)

    const commitNote = makeNote({
      id: 'nt_tx_ok',
      title: '事务提交测试',
      updatedAt: '2026-02-08T00:00:00.000Z',
      blocks: [{ text: '提交测试内容。' }]
    })
    const returned = index.transaction(() => {
      index.indexNote(commitNote)
      return 42
    })
    expect(returned).toBe(42)
    expect(index.stats()).toEqual({ notes: 1, blocks: 1 })
    expect(ids(index.search({ query: '提交测试' }))).toEqual(['nt_tx_ok'])
  })
})
