import { describe, expect, it } from 'vitest'
import { mergeNotePackages, planNoteSplit, splitNotePackages } from '../src/core/note-ops'
import {
  createNoteManifest,
  emptyMetadata,
  type Block,
  type NoteMetadata,
  type NotePackageData,
  type RelationRecord,
  type SourceRecord
} from '../src/core/types'

function block(id: string, type: Block['type'], data: Block['data'], patch: Partial<Block> = {}): Block {
  return {
    id,
    type,
    version: 1,
    data,
    sourceRefs: [],
    origin: 'source_excerpt',
    ...patch
  }
}

function source(id: string, contentHash: string, snapshot?: string): SourceRecord {
  return {
    id,
    kind: 'url',
    uri: `https://example.com/${id}`,
    retrievedAt: '2026-12-23T00:00:00.000Z',
    contentHash,
    ...(snapshot ? { snapshot } : {})
  }
}

function metadata(patch: Partial<NoteMetadata> = {}): NoteMetadata {
  return {
    ...emptyMetadata(),
    status: 'approved',
    ...patch
  }
}

function pkg(input: {
  id: string
  title: string
  meta?: NoteMetadata
  blocks: Block[]
  sources?: SourceRecord[]
  relations?: RelationRecord[]
  assets?: Record<string, Uint8Array>
  snapshots?: Record<string, string>
}): NotePackageData {
  const manifest = createNoteManifest(input.id, input.title, input.meta ?? metadata())
  manifest.summary = `摘要：${input.title}`
  return {
    manifest,
    blocks: input.blocks,
    sources: input.sources ?? [],
    relations: input.relations ?? [],
    assets: input.assets ?? {},
    snapshots: input.snapshots ?? {}
  }
}

function splitFixture(): NotePackageData {
  const sourceA = source('src_a', 'hash-a', 'snapshots/a.txt')
  const sourceB = source('src_b', 'hash-b', 'snapshots/b.txt')
  const sourceUnused = source('src_unused', 'hash-u', 'snapshots/u.txt')
  const blocks: Block[] = [
    block('title', 'heading', { text: '数学笔记', level: 1 }),
    block('intro', 'paragraph', { text: '前言' }),
    block('h1', 'heading', { text: '函数', level: 2 }),
    block('b1', 'paragraph', { text: '函数的定义' }, {
      sourceRefs: [{ sourceId: 'src_a', page: 1 }],
      origin: 'ai_paraphrase'
    }),
    block('b1img', 'image', { assetPath: 'assets/originals/a.png', alt: '函数图' }),
    block('h2', 'heading', { text: '导数', level: 2 }),
    block('b2', 'paragraph', { text: '导数的定义' }, { sourceRefs: [{ sourceId: 'src_b', page: 2 }] })
  ]
  const meta = metadata({
    subjects: ['数学'],
    primarySubject: '数学',
    knowledgePoints: [
      { id: 'kp_fn', name: '函数', paths: ['数学 / 函数'] },
      { id: 'kp_der', name: '导数', paths: ['数学 / 导数'] }
    ],
    tags: ['函数', '导数'],
    importance: 4,
    difficulty: 2,
    locked: true,
    review: {
      dueAt: '2026-12-24T00:00:00.000Z',
      intervalDays: 1,
      ease: 2.5,
      reps: 1,
      lapses: 0,
      lastReviewedAt: '2026-12-23T00:00:00.000Z',
      lastGrade: 'good'
    }
  })
  return pkg({
    id: 'nt_original',
    title: '数学笔记',
    meta,
    blocks,
    sources: [sourceA, sourceB, sourceUnused],
    assets: {
      'assets/originals/a.png': Uint8Array.from([1, 2, 3]),
      'assets/originals/unused.png': Uint8Array.from([9])
    },
    snapshots: {
      'snapshots/a.txt': 'A 快照',
      'snapshots/b.txt': 'B 快照',
      'snapshots/u.txt': '未使用'
    },
    relations: [
      { id: 'rel_1', from: 'b1', to: 'kp_fn', type: 'belongsTo', origin: 'ai', confirmed: false },
      { id: 'rel_2', from: 'b2', to: 'kp_der', type: 'belongsTo', origin: 'ai', confirmed: true },
      { id: 'rel_3', from: 'nt_original', to: 'kp_fn', type: 'contains', origin: 'user', confirmed: true },
      { id: 'rel_4', from: 'b1', to: 'b2', type: 'relatedTo', origin: 'user', confirmed: true }
    ]
  })
}

describe('planNoteSplit', () => {
  it('uses headings after the title heading and keeps the preamble in the first section', () => {
    const sections = planNoteSplit(splitFixture())
    expect(sections.map((section) => section.title)).toEqual(['函数', '导数'])
    expect(sections[0].blocks.map((item) => item.id)).toEqual(['title', 'intro', 'h1', 'b1', 'b1img'])
    expect(sections[1].blocks.map((item) => item.id)).toEqual(['h2', 'b2'])
  })

  it('splits only at the outermost body heading level and keeps deeper headings inside', () => {
    const packageWithLevels = pkg({
      id: 'nt_levels',
      title: '数学笔记',
      blocks: [
        block('title', 'heading', { text: '数学笔记', level: 1 }),
        block('h1', 'heading', { text: '函数', level: 2 }),
        block('h1a', 'heading', { text: '函数的定义', level: 3 }),
        block('b1', 'paragraph', { text: '定义正文' }),
        block('h2', 'heading', { text: '导数', level: 2 }),
        block('h2a', 'heading', { text: '导数的几何意义', level: 3 }),
        block('b2', 'paragraph', { text: '几何意义正文' })
      ]
    })
    const sections = planNoteSplit(packageWithLevels)
    expect(sections.map((section) => section.title)).toEqual(['函数', '导数'])
    expect(sections[0].blocks.map((item) => item.id)).toEqual(['title', 'h1', 'h1a', 'b1'])
    expect(sections[1].blocks.map((item) => item.id)).toEqual(['h2', 'h2a', 'b2'])
  })

  it('skips a leading title heading with different wording when its level is above the body headings', () => {
    const packageWithDifferentTitle = pkg({
      id: 'nt_exam',
      title: '中秋语文作业试卷整理',
      blocks: [
        block('title', 'heading', { text: '中秋语文作业（试卷整理）', level: 1 }),
        block('h1', 'heading', { text: '一、现代文阅读', level: 2 }),
        block('h1a', 'heading', { text: '材料一', level: 3 }),
        block('b1', 'paragraph', { text: '现代文正文' }),
        block('h2', 'heading', { text: '二、文言文阅读', level: 2 }),
        block('b2', 'paragraph', { text: '文言文正文' })
      ]
    })
    const sections = planNoteSplit(packageWithDifferentTitle)
    expect(sections.map((section) => section.title)).toEqual(['一、现代文阅读', '二、文言文阅读'])
    expect(sections[0].blocks.map((item) => item.id)).toEqual(['title', 'h1', 'h1a', 'b1'])
  })

  it('returns no sections when there are no headings', () => {
    const packageWithNoHeadings = pkg({
      id: 'nt_plain',
      title: '纯文本',
      blocks: [block('p', 'paragraph', { text: '一段正文' })]
    })
    expect(planNoteSplit(packageWithNoHeadings)).toEqual([])
  })
})

describe('splitNotePackages', () => {
  it('creates one new note per section with only its own sources, assets, snapshots and relations', () => {
    const original = splitFixture()
    const result = splitNotePackages(original)

    expect(result).toHaveLength(2)
    expect(result.map((item) => item.manifest.title)).toEqual(['函数', '导数'])
    expect(new Set(result.map((item) => item.manifest.noteId)).size).toBe(2)
    for (const item of result) {
      expect(item.manifest.noteId).not.toBe('nt_original')
      expect(item.manifest.metadata.status).toBe('needs_review')
      expect(item.manifest.metadata.locked).toBeUndefined()
      expect(item.manifest.metadata.review).toBeUndefined()
    }

    expect(result[0].sources.map((item) => item.id)).toEqual(['src_a'])
    expect(Object.keys(result[0].assets)).toEqual(['assets/originals/a.png'])
    expect(Object.keys(result[0].snapshots)).toEqual(['snapshots/a.txt'])
    expect(result[0].blocks.map((item) => item.id)).not.toContain('title')
    expect(result[0].blocks.map((item) => item.id)).not.toContain('b1')
    expect(result[0].blocks.map((item) => item.derivedFrom)).toEqual(['title', 'intro', 'h1', 'b1', 'b1img'])
    const firstBlockIds = new Set(result[0].blocks.map((item) => item.id))
    for (const relation of result[0].relations) {
      if (relation.from !== result[0].manifest.noteId) expect(firstBlockIds.has(relation.from)).toBe(true)
    }
    expect(result[0].relations.map((item) => item.from)).toContain(result[0].manifest.noteId)
    expect(result[0].relations.map((item) => item.from)).not.toContain('nt_original')
    expect(result[0].relations.find((item) => item.from === result[0].manifest.noteId)?.to).toBe('kp_fn')

    expect(result[1].sources.map((item) => item.id)).toEqual(['src_b'])
    expect(Object.keys(result[1].assets)).toEqual([])
    expect(Object.keys(result[1].snapshots)).toEqual(['snapshots/b.txt'])
    expect(result[1].blocks.map((item) => item.derivedFrom)).toEqual(['h2', 'b2'])
    expect(result[1].relations.map((item) => item.from)).toContain(
      result[1].blocks.find((item) => item.derivedFrom === 'b2')?.id
    )
    expect(result[1].relations.find((item) => item.from !== result[1].manifest.noteId)?.to).toBe('kp_der')
  })

  it('respects a selected subset of sections', () => {
    const result = splitNotePackages(splitFixture(), { indexes: [1] })
    expect(result).toHaveLength(1)
    expect(result[0].manifest.title).toBe('导数')
    expect(result[0].blocks.map((item) => item.derivedFrom)).toEqual(['h2', 'b2'])
    expect(result[0].blocks.map((item) => item.id)).not.toContain('h2')
  })
})

describe('mergeNotePackages', () => {
  it('merges blocks, sources, assets, knowledge points and relations without disturbing the inputs', () => {
    const a = pkg({
      id: 'nt_a',
      title: 'A 笔记',
      meta: metadata({
        subjects: ['数学'],
        tags: ['a'],
        types: ['detail_note'],
        knowledgePoints: [{ id: 'kp_shared_a', name: '函数', paths: ['数学 / 函数'] }],
        importance: 4,
        difficulty: 2
      }),
      blocks: [
        block('a1', 'paragraph', { text: 'A 正文', assetPath: 'assets/originals/a.png' }, { sourceRefs: [{ sourceId: 'src_shared' }] })
      ],
      sources: [source('src_shared', 'hash-a', 'snapshots/a.txt')],
      assets: { 'assets/originals/a.png': Uint8Array.from([1]) },
      snapshots: { 'snapshots/a.txt': 'A' },
      relations: [
        { id: 'rel_a', from: 'nt_a', to: 'a1', type: 'contains', origin: 'user', confirmed: true }
      ]
    })
    const b = pkg({
      id: 'nt_b',
      title: 'B 笔记',
      meta: metadata({
        subjects: ['计算机'],
        tags: ['b'],
        types: ['summary'],
        knowledgePoints: [{ id: 'kp_shared_b', name: '函数', paths: ['数学 / 函数'] }],
        importance: 5,
        difficulty: 4
      }),
      blocks: [
        block('b1', 'paragraph', { text: 'B 正文', assetPath: 'assets/originals/a.png' }, { sourceRefs: [{ sourceId: 'src_shared' }] })
      ],
      sources: [source('src_shared', 'hash-b', 'snapshots/b.txt')],
      assets: { 'assets/originals/a.png': Uint8Array.from([2]) },
      snapshots: { 'snapshots/b.txt': 'B' },
      relations: [
        { id: 'rel_b', from: 'nt_b', to: 'b1', type: 'contains', origin: 'user', confirmed: true }
      ]
    })

    const { note, warnings } = mergeNotePackages([a, b])
    expect(note.manifest.noteId).not.toBe('nt_a')
    expect(note.manifest.noteId).not.toBe('nt_b')
    expect(note.manifest.title).toBe('A 笔记 + B 笔记')
    expect(note.manifest.metadata.status).toBe('needs_review')
    expect(note.manifest.metadata.subjects).toEqual(['数学', '计算机'])
    expect(note.manifest.metadata.tags).toEqual(['a', 'b'])
    expect(note.manifest.metadata.types).toEqual(['detail_note', 'summary'])
    expect(note.manifest.metadata.importance).toBe(5)
    expect(note.manifest.metadata.difficulty).toBe(3)
    expect(note.manifest.metadata.knowledgePoints).toHaveLength(1)
    expect(note.blocks).toHaveLength(2)
    expect(new Set(note.blocks.map((item) => item.id)).size).toBe(2)
    expect(note.blocks.map((item) => item.id)).not.toContain('a1')
    expect(note.blocks.map((item) => item.id)).not.toContain('b1')
    expect(note.assets).toHaveProperty('assets/merged/0/originals/a.png')
    expect(note.assets).toHaveProperty('assets/merged/1/originals/a.png')
    expect(Object.keys(note.snapshots)).toEqual([
      'snapshots/merged/0/a.txt',
      'snapshots/merged/1/b.txt'
    ])
    expect(note.sources).toHaveLength(2)
    expect(warnings.some((item) => item.includes('来源 ID 冲突'))).toBe(true)
    const mergedSources = new Set(note.sources.map((item) => item.id))
    for (const sourceRef of note.blocks.flatMap((item) => item.sourceRefs)) {
      expect(mergedSources.has(sourceRef.sourceId)).toBe(true)
    }
    expect(note.relations).toHaveLength(2)
    const relationFromNote = note.relations.find((item) => item.from === note.manifest.noteId)
    expect(relationFromNote).toBeDefined()
    expect(note.blocks.some((item) => item.id === relationFromNote?.to)).toBe(true)

    // 输入包保持不变
    expect(a.blocks.map((item) => item.id)).toEqual(['a1'])
    expect(b.blocks.map((item) => item.id)).toEqual(['b1'])
  })

  it('accepts a custom title and rejects a merge of fewer than two notes', () => {
    const a = pkg({ id: 'nt_a', title: 'A', blocks: [block('a', 'paragraph', { text: 'a' })] })
    const b = pkg({ id: 'nt_b', title: 'B', blocks: [block('b', 'paragraph', { text: 'b' })] })
    expect(mergeNotePackages([a, b], '我的合并笔记').note.manifest.title).toBe('我的合并笔记')
    expect(() => mergeNotePackages([a])).toThrow('至少选择两篇笔记才能合并')
  })
})
