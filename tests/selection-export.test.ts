import { describe, expect, it } from 'vitest'
import { selectExportPackage } from '../src/core/export/selection'
import { emptyMetadata, type NotePackageData } from '../src/core/types'

function pkg(): NotePackageData {
  const block = (id: string, text: string) => ({
    id,
    type: 'paragraph' as const,
    version: 1,
    data: { text },
    sourceRefs: [],
    origin: 'normalized' as const
  })
  return {
    manifest: {
      format: 'zhixia.not',
      formatVersion: 1,
      noteId: 'nt_test',
      title: '测试笔记',
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
      revision: 1,
      language: 'zh-CN',
      metadata: emptyMetadata(),
      files: { blocks: 'blocks.jsonl', sources: 'sources.jsonl', relations: 'relations.jsonl', assets: ['assets/a.png'], snapshots: [] },
      hashes: {}
    },
    blocks: [block('b1', '第一块'), block('b2', '第二块'), block('b3', '第三块')],
    sources: [{ id: 'src_1', kind: 'file', uri: 'a.pdf', title: '来源', retrievedAt: '2026-12-21T00:00:00.000Z', contentHash: 'hash' }],
    relations: [],
    assets: { 'assets/a.png': new Uint8Array([1, 2, 3]) },
    snapshots: { 'snapshots/src_1.txt': '快照' }
  }
}

describe('selectExportPackage', () => {
  it('returns the original package without a selection', () => {
    const input = pkg()
    expect(selectExportPackage(input)).toBe(input)
    expect(selectExportPackage(input, [])).toBe(input)
  })

  it('keeps only selected blocks and marks the title as an excerpt', () => {
    const out = selectExportPackage(pkg(), ['b3', 'b1'])
    expect(out.blocks.map((b) => b.id)).toEqual(['b1', 'b3'])
    expect(out.manifest.title).toBe('测试笔记（节选）')
  })

  it('keeps sources, relations, assets and snapshots intact', () => {
    const out = selectExportPackage(pkg(), ['b2'])
    expect(out.sources).toHaveLength(1)
    expect(out.assets['assets/a.png']).toEqual(new Uint8Array([1, 2, 3]))
    expect(out.snapshots['snapshots/src_1.txt']).toBe('快照')
  })

  it('throws when no selected id matches', () => {
    expect(() => selectExportPackage(pkg(), ['missing'])).toThrow('未选择任何内容块')
  })
})
