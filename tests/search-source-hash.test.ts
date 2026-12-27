import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SearchIndex } from '../src/core/search'
import {
  createNoteManifest,
  emptyMetadata,
  type Block,
  type NotePackageData,
  type SourceRecord
} from '../src/core/types'

const H1 = '1'.repeat(64)
const H2 = '2'.repeat(64)
const H3 = '3'.repeat(64)
const H4 = '4'.repeat(64)

function makePackage(
  id: string,
  options: { title?: string; sourceHashes?: string[]; manifestHashes?: Record<string, string> } = {}
): NotePackageData {
  const manifest = createNoteManifest(id, options.title ?? id, emptyMetadata(), '2026-01-01T00:00:00.000Z')
  manifest.hashes = { ...(options.manifestHashes ?? {}) }
  const blocks: Block[] = [
    {
      id: `${id}_b0`,
      type: 'paragraph',
      version: 1,
      data: { text: `body of ${id}` },
      origin: 'source_excerpt',
      sourceRefs: []
    }
  ]
  const sources: SourceRecord[] = (options.sourceHashes ?? []).map((contentHash, index) => ({
    id: `${id}_src_${index}`,
    kind: 'file',
    uri: `/imports/${id}-${index}.pdf`,
    retrievedAt: '2026-01-01T00:00:00.000Z',
    contentHash
  }))
  return { manifest, blocks, sources, relations: [], assets: {}, snapshots: {} }
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zhixia-source-hash-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('SearchIndex source hash dedup', () => {
  it('finds notes by the contentHash of their sources in an in-memory index', () => {
    const index = new SearchIndex(':memory:')
    index.indexNote(makePackage('nt_a', { sourceHashes: [H1] }), '/lib/a.not')
    index.indexNote(makePackage('nt_b', { sourceHashes: [H2] }), '/lib/b.not')

    expect(index.findNoteIdsBySourceHash(H1)).toEqual(['nt_a'])
    expect(index.findNoteIdsBySourceHash(H1.toUpperCase())).toEqual(['nt_a'])
    expect(index.findNoteIdsBySourceHash(H2)).toEqual(['nt_b'])
    expect(index.findNoteIdsBySourceHash(H3)).toEqual([])
    expect(index.findNoteIdsBySourceHash('')).toEqual([])
    expect(index.findNoteIdsBySourceHash('   ')).toEqual([])
    index.close()
  })

  it('finds notes by an explicit sourceHash passed to indexNote', () => {
    const index = new SearchIndex(':memory:')
    index.indexNote(makePackage('nt_a'), '/lib/a.not', ` ${H1.toUpperCase()} `)
    expect(index.findNoteIdsBySourceHash(H1)).toEqual(['nt_a'])
    index.close()
  })

  it('preserves a previously stored sourceHash when re-indexing without one', () => {
    const index = new SearchIndex(':memory:')
    index.indexNote(makePackage('nt_a', { sourceHashes: [H1] }), '/lib/a.not', H3)
    expect(index.findNoteIdsBySourceHash(H3)).toEqual(['nt_a'])

    // Re-index the same note without the optional sourceHash argument.
    index.indexNote(makePackage('nt_a', { sourceHashes: [H1] }), '/lib/a.not')
    expect(index.findNoteIdsBySourceHash(H3)).toEqual(['nt_a'])
    expect(index.findNoteIdsBySourceHash(H1)).toEqual(['nt_a'])

    // A fresh explicit sourceHash replaces the old one.
    index.indexNote(makePackage('nt_a', { sourceHashes: [H1] }), '/lib/a.not', H4)
    expect(index.findNoteIdsBySourceHash(H3)).toEqual([])
    expect(index.findNoteIdsBySourceHash(H4)).toEqual(['nt_a'])
    index.close()
  })

  it('replaces the note source-hash set when the package sources change', () => {
    const index = new SearchIndex(':memory:')
    index.indexNote(makePackage('nt_a', { sourceHashes: [H1, H2] }), '/lib/a.not')
    expect(index.findNoteIdsBySourceHash(H1)).toEqual(['nt_a'])
    expect(index.findNoteIdsBySourceHash(H2)).toEqual(['nt_a'])

    index.indexNote(makePackage('nt_a', { sourceHashes: [H2] }), '/lib/a.not')
    expect(index.findNoteIdsBySourceHash(H1)).toEqual([])
    expect(index.findNoteIdsBySourceHash(H2)).toEqual(['nt_a'])
    index.close()
  })

  it('falls back to the note-level content_hash (legacy index compatibility)', () => {
    const index = new SearchIndex(':memory:')
    index.indexNote(makePackage('nt_a', { manifestHashes: { 'blocks.jsonl': H4.toUpperCase() } }), '/lib/a.not')
    expect(index.findNoteIdsBySourceHash(H4)).toEqual(['nt_a'])
    index.close()
  })

  it('returns distinct note ids sorted by id when several notes share a hash', () => {
    const index = new SearchIndex(':memory:')
    index.indexNote(makePackage('nt_z', { sourceHashes: [H1] }), '/lib/z.not')
    index.indexNote(makePackage('nt_a', { sourceHashes: [H1] }), '/lib/a.not')
    index.indexNote(makePackage('nt_m', { sourceHashes: [H1, H1.toUpperCase()] }), '/lib/m.not')

    expect(index.findNoteIdsBySourceHash(H1)).toEqual(['nt_a', 'nt_m', 'nt_z'])
    index.close()
  })

  it('drops hashes on removeNote and clear, and works again after a rebuild', () => {
    const index = new SearchIndex(':memory:')
    index.indexNote(makePackage('nt_a', { sourceHashes: [H1] }), '/lib/a.not')
    index.indexNote(makePackage('nt_b', { sourceHashes: [H2] }), '/lib/b.not')

    index.removeNote('nt_a')
    expect(index.findNoteIdsBySourceHash(H1)).toEqual([])
    expect(index.findNoteIdsBySourceHash(H2)).toEqual(['nt_b'])

    index.removeNote('nt_b')
    expect(index.findNoteIdsBySourceHash(H2)).toEqual([])

    // Simulate a full index rebuild: clear everything, then re-index packages.
    index.indexNote(makePackage('nt_a', { sourceHashes: [H1] }), '/lib/a.not')
    index.clear()
    expect(index.stats()).toEqual({ notes: 0, blocks: 0 })
    expect(index.findNoteIdsBySourceHash(H1)).toEqual([])

    index.indexNote(makePackage('nt_a', { sourceHashes: [H1] }), '/lib/a.not')
    index.indexNote(makePackage('nt_b', { sourceHashes: [H2] }), '/lib/b.not')
    expect(index.findNoteIdsBySourceHash(H1)).toEqual(['nt_a'])
    expect(index.findNoteIdsBySourceHash(H2)).toEqual(['nt_b'])
    index.close()
  })

  it('bulk lookup returns a normalized hash -> note ids map and works as batch existing input', () => {
    const index = new SearchIndex(':memory:')
    index.indexNote(makePackage('nt_a', { sourceHashes: [H1] }), '/lib/a.not')
    index.indexNote(makePackage('nt_b', { sourceHashes: [H2] }), '/lib/b.not')
    index.indexNote(makePackage('nt_c', { sourceHashes: [H2.toUpperCase()] }), '/lib/c.not')

    const map = index.findNoteIdsBySourceHashes([H1.toUpperCase(), H2, H2, H3, '', '   '])
    expect([...map.keys()].sort()).toEqual([H1, H2].sort())
    expect(map.get(H1)).toEqual(['nt_a'])
    expect(map.get(H2)).toEqual(['nt_b', 'nt_c'])
    expect(map.has(H3)).toBe(false)
    expect(map.has('')).toBe(false)
    index.close()
  })
})

describe('SearchIndex migration of legacy index databases', () => {
  it('opens an old notes table without content_hash/source_hash and indexes new notes', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'legacy.db')
    const legacy = new DatabaseSync(dbPath)
    // Pre-content_hash schema: no content_hash, source_hash, review_json, no
    // note_source_hashes table.
    legacy.exec(`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1,
        subjects_json TEXT NOT NULL DEFAULT '[]',
        primary_subject TEXT,
        knowledge_json TEXT NOT NULL DEFAULT '[]',
        importance INTEGER NOT NULL DEFAULT 3,
        difficulty INTEGER NOT NULL DEFAULT 3,
        types_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'unorganized',
        tags_json TEXT NOT NULL DEFAULT '[]',
        block_count INTEGER NOT NULL DEFAULT 0,
        source_count INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO notes (id, path, title, updated_at) VALUES ('nt_legacy', '/old/legacy.not', 'Legacy', '2025-01-01T00:00:00.000Z');
    `)
    legacy.close()

    const index = new SearchIndex(dbPath)
    expect(index.stats().notes).toBe(1)
    expect(index.listAll().map((note) => note.id)).toEqual(['nt_legacy'])
    expect(index.findNoteIdsBySourceHash(H1)).toEqual([])

    // The migrated index accepts writes, including the new source_hash column.
    index.indexNote(makePackage('nt_new', { sourceHashes: [H1] }), '/lib/new.not', H2)
    expect(index.findNoteIdsBySourceHash(H1)).toEqual(['nt_new'])
    expect(index.findNoteIdsBySourceHash(H2)).toEqual(['nt_new'])
    expect(index.stats().notes).toBe(2)
    index.close()
  })

  it('keeps legacy notes findable through their existing content_hash', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'legacy-content-hash.db')
    const legacy = new DatabaseSync(dbPath)
    // Schema with content_hash (and review_json) from before source_hash /
    // note_source_hashes existed.
    legacy.exec(`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1,
        subjects_json TEXT NOT NULL DEFAULT '[]',
        primary_subject TEXT,
        knowledge_json TEXT NOT NULL DEFAULT '[]',
        importance INTEGER NOT NULL DEFAULT 3,
        difficulty INTEGER NOT NULL DEFAULT 3,
        types_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'unorganized',
        tags_json TEXT NOT NULL DEFAULT '[]',
        block_count INTEGER NOT NULL DEFAULT 0,
        source_count INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL DEFAULT '',
        review_json TEXT NOT NULL DEFAULT 'null'
      );
      INSERT INTO notes (id, title, content_hash) VALUES ('nt_legacy', 'Legacy', '${H3}');
    `)
    legacy.close()

    const index = new SearchIndex(dbPath)
    expect(index.findNoteIdsBySourceHash(H3)).toEqual(['nt_legacy'])
    expect(index.findNoteIdsBySourceHash(H1)).toEqual([])

    // New notes can use the newly added source hashes alongside legacy ones.
    index.indexNote(makePackage('nt_new', { sourceHashes: [H1] }), '/lib/new.not')
    expect(index.findNoteIdsBySourceHash(H1)).toEqual(['nt_new'])
    index.close()
  })
})
