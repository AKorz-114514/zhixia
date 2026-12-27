import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SearchIndex } from '../src/core/search'
import { createNoteManifest, emptyMetadata, type NotePackageData, type ReviewState } from '../src/core/types'

const dirs: string[] = []

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zhixia-review-index-'))
  dirs.push(dir)
  return join(dir, 'notes.db')
}

function noteWithReview(): NotePackageData {
  const review: ReviewState = {
    dueAt: '2026-12-27T01:00:00.000Z',
    intervalDays: 7,
    ease: 2.5,
    reps: 2,
    lapses: 0,
    lastReviewedAt: '2026-12-20T01:00:00.000Z',
    lastGrade: 'good'
  }
  const manifest = createNoteManifest(
    'nt_review',
    '复习状态测试',
    { ...emptyMetadata(), review },
    '2026-12-20T00:00:00.000Z'
  )
  manifest.summary = '把学习状态写进索引'
  manifest.updatedAt = '2026-12-20T01:00:00.000Z'
  return {
    manifest,
    blocks: [
      {
        id: 'nt_review_b1',
        type: 'paragraph',
        version: 1,
        data: { text: '间隔复习应该保存到期时间。' },
        origin: 'source_excerpt',
        sourceRefs: []
      }
    ],
    sources: [],
    relations: [],
    assets: {},
    snapshots: {}
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('review state in the SQLite index', () => {
  it('round-trips metadata.review through indexNote/listAll', () => {
    const index = new SearchIndex(tempDb())
    try {
      const pkg = noteWithReview()
      index.indexNote(pkg, 'nt_review.not')
      const [stored] = index.listAll()
      expect(stored.metadata.review).toEqual(pkg.manifest.metadata.review)
      const [hit] = index.search({ query: '间隔', limit: 10 }).hits
      expect(hit.note.metadata.review).toEqual(pkg.manifest.metadata.review)
    } finally {
      index.close()
    }
  })

  it('adds review_json when opening an index created by the M0 schema', () => {
    const dbPath = tempDb()
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY, path TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
        subjects_json TEXT NOT NULL DEFAULT '[]', primary_subject TEXT,
        knowledge_json TEXT NOT NULL DEFAULT '[]', importance INTEGER NOT NULL DEFAULT 3,
        difficulty INTEGER NOT NULL DEFAULT 3, types_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'unorganized', tags_json TEXT NOT NULL DEFAULT '[]',
        block_count INTEGER NOT NULL DEFAULT 0, source_count INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL DEFAULT ''
      );
    `)
    legacy.close()

    const index = new SearchIndex(dbPath)
    try {
      index.indexNote(noteWithReview(), 'nt_review.not')
      expect(index.listAll()[0].metadata.review?.intervalDays).toBe(7)
    } finally {
      index.close()
    }
  })
})
