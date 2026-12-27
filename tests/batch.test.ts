import { describe, expect, it } from 'vitest'
import {
  fingerprintBytes,
  normalizeSourceHash,
  planImportBatch,
  type ImportBatchItem,
  type ImportBatchPlan
} from '../src/core/batch'

function item(sourceHash: string, extra: Partial<ImportBatchItem> = {}): ImportBatchItem {
  return { sourceHash, ...extra }
}

function hashesOf(items: ImportBatchItem[]): string[] {
  return items.map((entry) => entry.sourceHash)
}

describe('normalizeSourceHash / fingerprintBytes', () => {
  it('trims and lowercases hashes, and treats non-strings as empty', () => {
    expect(normalizeSourceHash('  AbC123  ')).toBe('abc123')
    expect(normalizeSourceHash('')).toBe('')
    expect(normalizeSourceHash('   ')).toBe('')
    expect(normalizeSourceHash(undefined)).toBe('')
    expect(normalizeSourceHash(null)).toBe('')
    expect(normalizeSourceHash(42)).toBe('')
  })

  it('computes sha256 hex over bytes without touching the filesystem', () => {
    const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' // sha256("abc")
    expect(fingerprintBytes('abc')).toBe(expected)
    expect(fingerprintBytes(new TextEncoder().encode('abc'))).toBe(expected)
    const bytes = new TextEncoder().encode('abc')
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    expect(fingerprintBytes(buffer)).toBe(expected)
    expect(fingerprintBytes(new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    )
  })
})

describe('planImportBatch', () => {
  it('accepts the first in-batch occurrence and marks later ones as duplicates', () => {
    const plan = planImportBatch([
      item('aaa', { path: '/lib/a.pdf', title: 'A' }),
      item('bbb', { path: '/lib/b.pdf', title: 'B' }),
      item('AAA', { path: '/lib/a-copy.pdf', title: 'A copy' })
    ])
    expect(hashesOf(plan.accepted)).toEqual(['aaa', 'bbb'])
    expect(hashesOf(plan.accepted)).not.toContain('AAA')
    expect(plan.duplicates).toHaveLength(1)
    const dup = plan.duplicates[0]
    expect(dup.index).toBe(2)
    expect(dup.reason).toBe('in-batch')
    expect(dup.duplicateOf).toBe('/lib/a.pdf')
    expect(dup.duplicateOfIndex).toBe(0)
    expect(dup.existingNoteId).toBeUndefined()
    expect(plan.skipped).toEqual([])
  })

  it('marks items matching an existing hash and carries existing note ids', () => {
    const existing = new Map<string, string[]>([
      ['ABC', ['nt_existing_2', 'nt_existing_1']],
      ['def', ['nt_other']]
    ])
    const plan = planImportBatch(
      [
        item('abc', { path: '/lib/existing.pdf' }),
        item('new', { path: '/lib/new.pdf' }),
        item('DEF', { path: '/lib/other.pdf' })
      ],
      { existing }
    )
    expect(hashesOf(plan.accepted)).toEqual(['new'])
    expect(plan.duplicates.map((dup) => dup.reason)).toEqual(['existing', 'existing'])
    expect(plan.duplicates[0]).toMatchObject({
      index: 0,
      duplicateOf: 'nt_existing_2',
      duplicateOfIndex: -1,
      existingNoteId: 'nt_existing_2',
      existingNoteIds: ['nt_existing_2', 'nt_existing_1']
    })
    expect(plan.duplicates[1]).toMatchObject({
      index: 2,
      duplicateOf: 'nt_other',
      existingNoteId: 'nt_other',
      existingNoteIds: ['nt_other']
    })
  })

  it('accepts a Set of existing hashes and plain-object records', () => {
    const fromSet = planImportBatch([item('aaa'), item('bbb')], {
      existing: new Set(['AAA'])
    })
    expect(hashesOf(fromSet.accepted)).toEqual(['bbb'])
    expect(fromSet.duplicates[0]).toMatchObject({ reason: 'existing', duplicateOf: 'aaa' })
    expect(fromSet.duplicates[0].existingNoteId).toBeUndefined()

    const fromRecord = planImportBatch([item('aaa')], {
      existing: { AAA: 'nt_a' }
    })
    expect(fromRecord.accepted).toEqual([])
    expect(fromRecord.duplicates[0]).toMatchObject({
      reason: 'existing',
      duplicateOf: 'nt_a',
      existingNoteId: 'nt_a'
    })
  })

  it('normalizes case for both item and existing hashes', () => {
    const plan = planImportBatch([item('  ABC '), item('abc'), item('AbC')], {
      existing: new Map([['aBc', ['nt_x']]])
    })
    expect(plan.accepted).toEqual([])
    expect(plan.duplicates.map((dup) => dup.reason)).toEqual(['existing', 'existing', 'existing'])
    expect(new Set(plan.duplicates.map((dup) => dup.existingNoteId))).toEqual(new Set(['nt_x']))
  })

  it('treats empty/unknown hashes as unique and never matches them', () => {
    const plan = planImportBatch(
      [
        item(''),
        item('   '),
        item(undefined as unknown as string, { path: '/lib/no-hash.pdf' }),
        item('same'),
        item('same')
      ],
      { existing: new Map([['', ['nt_empty']]]) }
    )
    expect(plan.accepted).toHaveLength(4)
    expect(hashesOf(plan.accepted)).toEqual(['', '   ', undefined as unknown as string, 'same'])
    expect(plan.duplicates).toHaveLength(1)
    expect(plan.duplicates[0]).toMatchObject({ reason: 'in-batch', index: 4, duplicateOfIndex: 3 })
    expect(plan.duplicates.some((dup) => dup.existingNoteId === 'nt_empty')).toBe(false)
  })

  it('keeps input order in accepted/duplicates/skipped and never mutates the input', () => {
    const items: ImportBatchItem[] = [
      item('H1', { path: '/a', title: 'A' }),
      item('h1', { path: '/a-copy' }),
      item('H2', { path: '/b' }),
      item('H3', { path: '/c' }),
      item('h3', { path: '/c-copy' }),
      item('H4', { path: '/d' })
    ]
    const snapshot = structuredClone(items)
    const plan = planImportBatch(items, { existing: new Map([['h2', ['nt_b']]]), limit: 2 })
    expect(items).toEqual(snapshot)
    expect(plan.accepted.map((entry) => entry.path)).toEqual(['/a', '/c'])
    expect(plan.duplicates.map((entry) => entry.index)).toEqual([1, 2, 4])
    expect(plan.duplicates.map((entry) => entry.reason)).toEqual(['in-batch', 'existing', 'in-batch'])
    expect(plan.skipped.map((entry) => entry.index)).toEqual([5])
    expect(plan.skipped[0]).toMatchObject({ reason: 'limit' })
  })

  it('applies limit only to unique accepted items; duplicates still report as duplicates', () => {
    const plan = planImportBatch([item('a'), item('a'), item('b'), item('c')], { limit: 2 })
    expect(hashesOf(plan.accepted)).toEqual(['a', 'b'])
    expect(plan.duplicates.map((dup) => dup.reason)).toEqual(['in-batch'])
    expect(plan.skipped.map((entry) => entry.index)).toEqual([3])
    expect(plan.skipped[0].reason).toBe('limit')
  })

  it('accepts nothing when limit is 0 and preserves order for all outcomes', () => {
    const items = [item('a'), item('b'), item('a')]
    const plan = planImportBatch(items, { limit: 0 })
    expect(plan.accepted).toEqual([])
    expect(plan.duplicates).toEqual([])
    expect(plan.skipped.map((entry) => entry.index)).toEqual([0, 1, 2])
    expect(plan.skipped.every((entry) => entry.reason === 'limit')).toBe(true)
  })

  it('returns an empty plan for an empty batch', () => {
    const plan: ImportBatchPlan = planImportBatch([])
    expect(plan).toEqual({ accepted: [], duplicates: [], skipped: [] })
  })
})
