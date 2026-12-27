import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { afterEach, describe, expect, it } from 'vitest'
import * as yauzl from 'yauzl'
import * as yazl from 'yazl'
import {
  assertSafeEntryPath,
  forkNotPackage,
  NotPackageError,
  readNotPackage,
  verifyNotPackage,
  writeNotPackage
} from '../src/core/not-package'
import {
  createNoteManifest,
  emptyMetadata,
  NOT_FORMAT,
  NOT_FORMAT_VERSION,
  NOT_MIMETYPE,
  type Block,
  type NoteManifest,
  type NoteMetadata,
  type NotePackageData,
  type RelationRecord,
  type SourceRecord
} from '../src/core/types'

const TIMESTAMP = '2026-01-02T03:04:05.000Z'
const PLOT_ASSET = 'assets/originals/plot.png'
const BLOB_ASSET = 'assets/other/blob.bin'
const EXPECTED_ASSET_KEYS = [PLOT_ASSET, BLOB_ASSET]
const TEXTBOOK_SNAPSHOT = 'snapshots/src_textbook.txt'
const ARTICLE_SNAPSHOT = 'snapshots/src_article.txt'
const EXPECTED_SNAPSHOT_KEYS = [ARTICLE_SNAPSHOT, TEXTBOOK_SNAPSHOT]

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhixia-not-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })))
})

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function captureError(fn: () => void): unknown {
  try {
    fn()
    return undefined
  } catch (error) {
    return error
  }
}

async function expectNotPackageError(promise: Promise<unknown>, code?: string): Promise<NotPackageError> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(NotPackageError)
  const notError = caught as NotPackageError
  if (code !== undefined) expect(notError.code).toBe(code)
  return notError
}

function requireEntry(entries: Map<string, Buffer>, name: string): Buffer {
  const data = entries.get(name)
  if (data === undefined) throw new Error(`test archive is missing ${name}`)
  return data
}

interface TestZipEntry {
  name: string
  data: Buffer
  compress?: boolean
}

function entriesOf(entries: Map<string, Buffer>): TestZipEntry[] {
  return [...entries].map(([name, data]) => ({ name, data }))
}

function openTestZip(filePath: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      filePath,
      { lazyEntries: true, autoClose: false, decodeStrings: true, validateEntrySizes: true },
      (error, zip) => {
        if (error !== null) {
          reject(error)
          return
        }
        resolve(zip)
      }
    )
  })
}

async function readZipEntries(filePath: string): Promise<Map<string, Buffer>> {
  const zip = await openTestZip(filePath)
  const entries = new Map<string, Buffer>()
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('error', reject)
      zip.on('end', () => resolve())
      zip.on('entry', (entry: yauzl.Entry) => {
        if (entry.fileName.endsWith('/')) {
          zip.readEntry()
          return
        }
        zip.openReadStream(entry, (error, stream) => {
          if (error !== null) {
            reject(error)
            return
          }
          const chunks: Buffer[] = []
          stream.on('data', (chunk: Buffer) => chunks.push(chunk))
          stream.on('error', reject)
          stream.on('end', () => {
            entries.set(entry.fileName, Buffer.concat(chunks))
            zip.readEntry()
          })
        })
      })
      zip.readEntry()
    })
  } finally {
    zip.close()
  }
  return entries
}

interface TestZipHeader {
  name: string
  compressionMethod: number
  uncompressedSize: number
}

async function readZipHeaders(filePath: string): Promise<TestZipHeader[]> {
  const zip = await openTestZip(filePath)
  const headers: TestZipHeader[] = []
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('error', reject)
      zip.on('end', () => resolve())
      zip.on('entry', (entry: yauzl.Entry) => {
        headers.push({
          name: entry.fileName,
          compressionMethod: entry.compressionMethod,
          uncompressedSize: entry.uncompressedSize
        })
        zip.readEntry()
      })
      zip.readEntry()
    })
  } finally {
    zip.close()
  }
  return headers
}

async function writeTestZip(filePath: string, entries: TestZipEntry[]): Promise<void> {
  const zip = new yazl.ZipFile()
  for (const entry of entries) {
    zip.addBuffer(entry.data, entry.name, {
      compress: entry.compress ?? entry.name !== 'mimetype',
      mode: 0o100644
    })
  }
  zip.end()
  await pipeline(zip.outputStream as unknown as Readable, createWriteStream(filePath))
}

async function rewriteZip(
  sourcePath: string,
  targetPath: string,
  mutate: (entries: Map<string, Buffer>) => void
): Promise<void> {
  const entries = await readZipEntries(sourcePath)
  mutate(entries)
  await writeTestZip(targetPath, entriesOf(entries))
}

function updateManifest(entries: Map<string, Buffer>, mutate: (manifest: NoteManifest) => void): void {
  const manifest = JSON.parse(requireEntry(entries, 'manifest.json').toString('utf8')) as NoteManifest
  mutate(manifest)
  entries.set('manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'))
}

function makeMetadata(): NoteMetadata {
  return {
    ...emptyMetadata(),
    subjects: ['数学'],
    primarySubject: '数学',
    knowledgePoints: [{ id: 'kp_1', name: '单调性', paths: ['数学 / 函数 / 导数 / 单调性'], confidence: 0.8 }],
    importance: 4,
    difficulty: 2,
    types: ['concept_card'],
    status: 'ai_draft',
    tags: ['导数', '单调性']
  }
}

function makeSamplePackage(): NotePackageData {
  const manifest = createNoteManifest('nt_test', '导数与单调性', makeMetadata(), TIMESTAMP)
  manifest.revision = 3
  manifest.updatedAt = '2026-01-02T04:05:06.000Z'
  manifest.summary = '测试摘要'

  const blocks: Block[] = [
    {
      id: 'bk_heading',
      type: 'heading',
      version: 1,
      data: { text: '导数与单调性', level: 2 },
      sourceRefs: [],
      origin: 'user_edit'
    },
    {
      id: 'bk_para',
      type: 'paragraph',
      version: 2,
      data: { text: "若 f'(x) > 0，则 f 单调递增。" },
      sourceRefs: [
        { sourceId: 'src_textbook', page: 12, start: 0, end: 24, quote: "若 f'(x) > 0，则 f 单调递增。" }
      ],
      origin: 'source_excerpt',
      confidence: 0.92,
      status: 'draft'
    },
    {
      id: 'bk_image',
      type: 'image',
      version: 1,
      data: { assetPath: PLOT_ASSET, alt: '导数符号与单调性示意图', caption: '图 1' },
      sourceRefs: [],
      origin: 'image_redraw'
    }
  ]

  const sources: SourceRecord[] = [
    {
      id: 'src_textbook',
      kind: 'file',
      uri: 'file:///textbook.pdf',
      title: '高中数学教材',
      retrievedAt: TIMESTAMP,
      contentHash: 'content-hash-textbook',
      snapshot: TEXTBOOK_SNAPSHOT,
      mimeType: 'application/pdf',
      size: 123456,
      originalIncluded: false
    },
    {
      id: 'src_article',
      kind: 'url',
      uri: 'https://example.com/derivative',
      title: '导数入门',
      author: '某人',
      publishedAt: '2026-01-01',
      retrievedAt: TIMESTAMP,
      contentHash: 'content-hash-article',
      snapshot: ARTICLE_SNAPSHOT,
      mimeType: 'text/html'
    }
  ]

  const relations: RelationRecord[] = [
    { id: 'rel_1', from: 'nt_test', to: 'kp_1', type: 'contains', origin: 'user', confirmed: true },
    { id: 'rel_2', from: 'bk_para', to: 'bk_heading', type: 'relatedTo', origin: 'ai', confidence: 0.7, confirmed: false }
  ]

  const assets: Record<string, Uint8Array> = {
    [PLOT_ASSET]: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]),
    [BLOB_ASSET]: Uint8Array.from({ length: 2048 }, (_, index) => (index * 37 + 11) % 256)
  }

  const snapshots: Record<string, string> = {
    [TEXTBOOK_SNAPSHOT]: "教材第 12 页：导数与单调性。\n若 f'(x) > 0，则 f 单调递增。\n",
    [ARTICLE_SNAPSHOT]: '网页快照：derivative basics — 中文 and emoji 🎉\n'
  }

  return { manifest, blocks, sources, relations, assets, snapshots }
}

describe('forkNotPackage', () => {
  it('gives a copy fresh block ids and remaps block relations', () => {
    const sample = makeSamplePackage()
    sample.blocks[1].derivedFrom = 'bk_heading'
    const forked = forkNotPackage(sample, { noteId: 'nt_copy', title: '导数与单调性（副本）' })

    expect(forked.manifest.noteId).toBe('nt_copy')
    expect(forked.manifest.title).toBe('导数与单调性（副本）')
    expect(forked.blocks.map((block) => block.id)).not.toEqual(sample.blocks.map((block) => block.id))
    expect(new Set(forked.blocks.map((block) => block.id)).size).toBe(forked.blocks.length)

    const remapped = new Map(sample.blocks.map((block, index) => [block.id, forked.blocks[index].id]))
    expect(forked.blocks[1].derivedFrom).toBe(remapped.get('bk_heading'))
    expect(forked.relations[0]).toMatchObject({ from: 'nt_copy', to: 'kp_1' })
    expect(forked.relations[1]).toMatchObject({ from: remapped.get('bk_para'), to: remapped.get('bk_heading') })
    expect(forked.blocks[1].sourceRefs).toEqual(sample.blocks[1].sourceRefs)
    expect(sample.blocks[0].id).toBe('bk_heading')
  })
})

describe('writeNotPackage / readNotPackage', () => {
  it('round-trips a complete package and records verified hashes', async () => {
    const dir = await makeTempDir()
    const outPath = path.join(dir, 'note.not')
    const sample = makeSamplePackage()
    const result = await writeNotPackage(outPath, sample)

    expect(result.path).toBe(outPath)
    expect(result.revision).toBe(sample.manifest.revision)
    expect(result.backupPath).toBeUndefined()

    const entries = await readZipEntries(outPath)
    const coreNames = ['mimetype', 'manifest.json', 'blocks.jsonl', 'sources.jsonl', 'relations.jsonl']
    expect(entries.size).toBe(coreNames.length + EXPECTED_ASSET_KEYS.length + EXPECTED_SNAPSHOT_KEYS.length)
    for (const name of [...coreNames, ...EXPECTED_ASSET_KEYS, ...EXPECTED_SNAPSHOT_KEYS]) {
      expect(entries.has(name)).toBe(true)
    }

    expect(requireEntry(entries, 'mimetype').toString('utf8')).toBe(NOT_MIMETYPE)
    const headers = await readZipHeaders(outPath)
    expect(headers[0]?.name).toBe('mimetype')
    expect(headers[0]?.compressionMethod).toBe(0)

    const onDiskManifest = JSON.parse(requireEntry(entries, 'manifest.json').toString('utf8')) as NoteManifest
    expect(onDiskManifest.format).toBe(NOT_FORMAT)
    expect(onDiskManifest.formatVersion).toBe(NOT_FORMAT_VERSION)
    expect(onDiskManifest.noteId).toBe(sample.manifest.noteId)
    expect(onDiskManifest.title).toBe(sample.manifest.title)
    expect(onDiskManifest.createdAt).toBe(TIMESTAMP)
    expect(onDiskManifest.updatedAt).toBe(sample.manifest.updatedAt)
    expect(onDiskManifest.revision).toBe(sample.manifest.revision)
    expect(onDiskManifest.summary).toBe('测试摘要')
    expect(onDiskManifest.metadata).toEqual(sample.manifest.metadata)
    expect(onDiskManifest.files).toEqual({
      blocks: 'blocks.jsonl',
      sources: 'sources.jsonl',
      relations: 'relations.jsonl',
      assets: EXPECTED_ASSET_KEYS,
      snapshots: EXPECTED_SNAPSHOT_KEYS
    })

    const hashed = [
      'blocks.jsonl',
      'sources.jsonl',
      'relations.jsonl',
      ...EXPECTED_ASSET_KEYS,
      ...EXPECTED_SNAPSHOT_KEYS
    ]
    expect(Object.keys(result.hashes).sort()).toEqual([...hashed].sort())
    expect(Object.keys(onDiskManifest.hashes).sort()).toEqual([...hashed].sort())
    for (const name of hashed) {
      const digest = sha256(requireEntry(entries, name))
      expect(result.hashes[name]).toBe(digest)
      expect(onDiskManifest.hashes[name]).toBe(digest)
    }
    expect(result.hashes['manifest.json']).toBeUndefined()
    expect(result.hashes['mimetype']).toBeUndefined()
    expect(onDiskManifest.hashes['manifest.json']).toBeUndefined()
    expect(onDiskManifest.hashes['mimetype']).toBeUndefined()

    const nonEmptyLines = (data: Buffer): number => data.toString('utf8').split('\n').filter((line) => line.length > 0).length
    expect(nonEmptyLines(requireEntry(entries, 'blocks.jsonl'))).toBe(sample.blocks.length)
    expect(nonEmptyLines(requireEntry(entries, 'sources.jsonl'))).toBe(sample.sources.length)
    expect(nonEmptyLines(requireEntry(entries, 'relations.jsonl'))).toBe(sample.relations.length)

    const read = await readNotPackage(outPath)
    expect(read.warnings).toEqual([])
    expect(read.damagedAssets).toEqual([])
    expect(read.pkg.manifest).toEqual(onDiskManifest)
    expect(read.pkg.blocks).toEqual(sample.blocks)
    expect(read.pkg.sources).toEqual(sample.sources)
    expect(read.pkg.relations).toEqual(sample.relations)
    expect(read.pkg.snapshots).toEqual(sample.snapshots)
    expect(Object.keys(read.pkg.assets).sort()).toEqual(EXPECTED_ASSET_KEYS)
    for (const [name, bytes] of Object.entries(sample.assets)) {
      const actual = read.pkg.assets[name]
      expect(actual).toBeDefined()
      if (actual !== undefined) {
        expect(Buffer.from(actual).equals(Buffer.from(bytes))).toBe(true)
      }
    }

    const strictRead = await readNotPackage(outPath, { strict: true })
    expect(strictRead.warnings).toEqual([])
    expect(strictRead.damagedAssets).toEqual([])
    expect(strictRead.pkg.blocks).toEqual(sample.blocks)

    const verified = await verifyNotPackage(outPath)
    expect(verified.manifest).toEqual(onDiskManifest)
    expect(verified.warnings).toEqual([])

    // The caller's object is not mutated by deriving files/hashes.
    expect(sample.manifest.hashes).toEqual({})
    expect(sample.manifest.files.assets).toEqual([])
    expect(sample.manifest.files.snapshots).toEqual([])
  })

  it('round-trips an empty package with empty JSONL files and no assets', async () => {
    const dir = await makeTempDir()
    const filePath = path.join(dir, 'empty.not')
    const sample = makeSamplePackage()
    sample.blocks = []
    sample.sources = []
    sample.relations = []
    sample.assets = {}
    sample.snapshots = {}

    const result = await writeNotPackage(filePath, sample)
    expect(Object.keys(result.hashes).sort()).toEqual(['blocks.jsonl', 'relations.jsonl', 'sources.jsonl'])

    const entries = await readZipEntries(filePath)
    expect(requireEntry(entries, 'blocks.jsonl').toString('utf8')).toBe('')
    expect(requireEntry(entries, 'sources.jsonl').toString('utf8')).toBe('')
    expect(requireEntry(entries, 'relations.jsonl').toString('utf8')).toBe('')

    const read = await readNotPackage(filePath, { strict: true })
    expect(read.warnings).toEqual([])
    expect(read.damagedAssets).toEqual([])
    expect(read.pkg.blocks).toEqual([])
    expect(read.pkg.sources).toEqual([])
    expect(read.pkg.relations).toEqual([])
    expect(read.pkg.assets).toEqual({})
    expect(read.pkg.snapshots).toEqual({})
    expect(read.pkg.manifest.files.assets).toEqual([])
    expect(read.pkg.manifest.files.snapshots).toEqual([])
  })

  it('parses JSONL with blank lines and CRLF line endings', async () => {
    const dir = await makeTempDir()
    const sourcePath = path.join(dir, 'source.not')
    const targetPath = path.join(dir, 'tampered.not')
    const sample = makeSamplePackage()
    await writeNotPackage(sourcePath, sample)

    await rewriteZip(sourcePath, targetPath, (entries) => {
      const data = Buffer.from(`${sample.blocks.map((block) => JSON.stringify(block)).join('\r\n')}\r\n\r\n`, 'utf8')
      entries.set('blocks.jsonl', data)
      updateManifest(entries, (manifest) => {
        manifest.hashes['blocks.jsonl'] = sha256(data)
      })
    })

    const read = await readNotPackage(targetPath)
    expect(read.warnings).toEqual([])
    expect(read.pkg.blocks).toEqual(sample.blocks)
  })

  it('throws specific errors for missing, hash-mismatched, and corrupt core files', async () => {
    const dir = await makeTempDir()
    const sourcePath = path.join(dir, 'source.not')
    const sample = makeSamplePackage()
    await writeNotPackage(sourcePath, sample)

    const coreFiles = [
      { file: 'blocks.jsonl', invalidCode: 'INVALID_BLOCKS' },
      { file: 'sources.jsonl', invalidCode: 'INVALID_SOURCES' },
      { file: 'relations.jsonl', invalidCode: 'INVALID_RELATIONS' }
    ] as const
    let counter = 0
    const tamperedPath = (): string => path.join(dir, `core-${counter++}.not`)

    for (const { file } of coreFiles) {
      const target = tamperedPath()
      await rewriteZip(sourcePath, target, (entries) => {
        entries.delete(file)
      })
      await expectNotPackageError(readNotPackage(target), 'MISSING_CORE_FILE')
      await expectNotPackageError(verifyNotPackage(target), 'MISSING_CORE_FILE')
    }

    for (const { file } of coreFiles) {
      const target = tamperedPath()
      await rewriteZip(sourcePath, target, (entries) => {
        const original = requireEntry(entries, file).toString('utf8')
        entries.set(file, Buffer.from(`${original}{"id":"tampered"}\n`, 'utf8'))
      })
      await expectNotPackageError(readNotPackage(target), 'HASH_MISMATCH')
    }

    for (const { file, invalidCode } of coreFiles) {
      const target = tamperedPath()
      await rewriteZip(sourcePath, target, (entries) => {
        const data = Buffer.from('{not valid json\n', 'utf8')
        entries.set(file, data)
        updateManifest(entries, (manifest) => {
          manifest.hashes[file] = sha256(data)
        })
      })
      await expectNotPackageError(readNotPackage(target), invalidCode)
    }

    const schemaTarget = tamperedPath()
    await rewriteZip(sourcePath, schemaTarget, (entries) => {
      const data = Buffer.from(`${JSON.stringify({ id: 'bk_heading' })}\n`, 'utf8')
      entries.set('blocks.jsonl', data)
      updateManifest(entries, (manifest) => {
        manifest.hashes['blocks.jsonl'] = sha256(data)
      })
    })
    await expectNotPackageError(readNotPackage(schemaTarget), 'INVALID_BLOCKS')
  })

  it('rejects unsupported format versions and invalid package metadata', async () => {
    const dir = await makeTempDir()
    const sourcePath = path.join(dir, 'source.not')
    const sample = makeSamplePackage()
    await writeNotPackage(sourcePath, sample)
    let counter = 0
    const tamperedPath = (): string => path.join(dir, `meta-${counter++}.not`)

    let target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      updateManifest(entries, (manifest) => {
        manifest.formatVersion = NOT_FORMAT_VERSION + 1
      })
    })
    await expectNotPackageError(readNotPackage(target), 'UNSUPPORTED_VERSION')
    await expectNotPackageError(readNotPackage(target, { strict: true }), 'UNSUPPORTED_VERSION')
    await expectNotPackageError(verifyNotPackage(target), 'UNSUPPORTED_VERSION')

    const badVersion = makeSamplePackage()
    badVersion.manifest.formatVersion = NOT_FORMAT_VERSION + 1
    await expectNotPackageError(writeNotPackage(path.join(dir, 'bad-version.not'), badVersion), 'UNSUPPORTED_VERSION')

    target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      entries.set('mimetype', Buffer.from('text/plain', 'utf8'))
    })
    await expectNotPackageError(readNotPackage(target), 'INVALID_MIMETYPE')

    // A deflated mimetype entry is invalid even when its text is correct.
    target = tamperedPath()
    const baseEntries = await readZipEntries(sourcePath)
    await writeTestZip(
      target,
      entriesOf(baseEntries).map((entry) => ({
        ...entry,
        compress: entry.name === 'mimetype' ? true : entry.compress
      }))
    )
    await expectNotPackageError(readNotPackage(target), 'INVALID_MIMETYPE')

    target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      entries.delete('manifest.json')
    })
    await expectNotPackageError(readNotPackage(target), 'MISSING_MANIFEST')

    target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      entries.set('manifest.json', Buffer.from('{not json', 'utf8'))
    })
    await expectNotPackageError(readNotPackage(target), 'INVALID_MANIFEST')

    target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      updateManifest(entries, (manifest) => {
        ;(manifest as unknown as { title: unknown }).title = 123
      })
    })
    await expectNotPackageError(readNotPackage(target), 'INVALID_MANIFEST')
  })
})

describe('asset and snapshot resilience', () => {
  it('tolerates missing or damaged assets when strict is false and throws when strict is true', async () => {
    const dir = await makeTempDir()
    const sourcePath = path.join(dir, 'source.not')
    const sample = makeSamplePackage()
    await writeNotPackage(sourcePath, sample)
    let counter = 0
    const tamperedPath = (): string => path.join(dir, `asset-${counter++}.not`)

    // Missing asset that is still listed in manifest.files.assets and manifest.hashes.
    let target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      entries.delete(PLOT_ASSET)
    })
    let read = await readNotPackage(target)
    expect(read.damagedAssets).toEqual([PLOT_ASSET])
    expect(read.warnings.some((warning) => warning.includes(PLOT_ASSET))).toBe(true)
    expect(Object.keys(read.pkg.assets)).toEqual([BLOB_ASSET])
    expect(read.pkg.blocks).toEqual(sample.blocks)
    expect(read.pkg.snapshots).toEqual(sample.snapshots)
    const verified = await verifyNotPackage(target)
    expect(verified.manifest).toEqual(read.pkg.manifest)
    expect(verified.warnings).toEqual(read.warnings)
    await expectNotPackageError(readNotPackage(target, { strict: true }), 'ASSET_MISSING')

    // Asset content does not match the recorded hash.
    target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      entries.set(PLOT_ASSET, Buffer.from('corrupted', 'utf8'))
    })
    read = await readNotPackage(target)
    expect(read.damagedAssets).toEqual([PLOT_ASSET])
    expect(read.warnings.some((warning) => warning.includes(PLOT_ASSET) && warning.toLowerCase().includes('hash mismatch'))).toBe(true)
    expect(Object.keys(read.pkg.assets)).toEqual([BLOB_ASSET])
    await expectNotPackageError(readNotPackage(target, { strict: true }), 'ASSET_HASH_MISMATCH')

    // Asset listed in the manifest but without a recorded hash.
    target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      updateManifest(entries, (manifest) => {
        delete manifest.hashes[PLOT_ASSET]
      })
    })
    read = await readNotPackage(target)
    expect(read.damagedAssets).toEqual([PLOT_ASSET])
    expect(read.warnings.some((warning) => warning.includes(PLOT_ASSET) && warning.toLowerCase().includes('no sha-256'))).toBe(true)
    expect(Object.keys(read.pkg.assets)).toEqual([BLOB_ASSET])
    await expectNotPackageError(readNotPackage(target, { strict: true }), 'ASSET_HASH_MISSING')
  })

  it('handles missing or damaged snapshots and source references without aborting non-strict reads', async () => {
    const dir = await makeTempDir()
    const sourcePath = path.join(dir, 'source.not')
    const sample = makeSamplePackage()
    await writeNotPackage(sourcePath, sample)
    let counter = 0
    const tamperedPath = (): string => path.join(dir, `snapshot-${counter++}.not`)

    // Declared snapshot is missing from the archive and still referenced by a source.
    let target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      entries.delete(TEXTBOOK_SNAPSHOT)
    })
    let read = await readNotPackage(target)
    expect(read.damagedAssets).toEqual([])
    expect(Object.keys(read.pkg.snapshots)).toEqual([ARTICLE_SNAPSHOT])
    expect(read.warnings.some((warning) => warning.includes(TEXTBOOK_SNAPSHOT))).toBe(true)
    expect(read.warnings.some((warning) => warning.includes('src_textbook') && warning.includes(TEXTBOOK_SNAPSHOT))).toBe(true)
    await expectNotPackageError(readNotPackage(target, { strict: true }), 'SNAPSHOT_MISSING')

    // Declared snapshot has hash-mismatched content.
    target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      entries.set(ARTICLE_SNAPSHOT, Buffer.from('tampered snapshot', 'utf8'))
    })
    read = await readNotPackage(target)
    expect(read.warnings.some((warning) => warning.includes(ARTICLE_SNAPSHOT) && warning.toLowerCase().includes('hash mismatch'))).toBe(true)
    expect(Object.keys(read.pkg.snapshots)).toEqual([TEXTBOOK_SNAPSHOT])
    await expectNotPackageError(readNotPackage(target, { strict: true }), 'SNAPSHOT_HASH_MISMATCH')

    // Snapshot referenced by a source but not declared by the manifest: warning only, even in strict mode.
    target = tamperedPath()
    await rewriteZip(sourcePath, target, (entries) => {
      entries.delete(ARTICLE_SNAPSHOT)
      updateManifest(entries, (manifest) => {
        manifest.files.snapshots = manifest.files.snapshots.filter((name) => name !== ARTICLE_SNAPSHOT)
        delete manifest.hashes[ARTICLE_SNAPSHOT]
      })
    })
    read = await readNotPackage(target, { strict: true })
    expect(read.damagedAssets).toEqual([])
    expect(read.warnings).toHaveLength(1)
    expect(read.warnings[0]).toContain('src_article')
    expect(read.warnings[0]).toContain(ARTICLE_SNAPSHOT)
    expect(Object.keys(read.pkg.snapshots)).toEqual([TEXTBOOK_SNAPSHOT])
    const verified = await verifyNotPackage(target)
    expect(verified.warnings).toEqual(read.warnings)
  })

  it('warns about unknown entries and unlisted assets without failing strict reads', async () => {
    const dir = await makeTempDir()
    const sourcePath = path.join(dir, 'source.not')
    const sample = makeSamplePackage()
    await writeNotPackage(sourcePath, sample)
    const targetPath = path.join(dir, 'extra.not')

    await rewriteZip(sourcePath, targetPath, (entries) => {
      entries.set('README.txt', Buffer.from('hello', 'utf8'))
      entries.set('assets/unlisted.bin', Buffer.from([1, 2, 3]))
      entries.set('notes/subdir/extra.txt', Buffer.from('ignored', 'utf8'))
    })

    const read = await readNotPackage(targetPath, { strict: true })
    expect(read.damagedAssets).toEqual([])
    expect(read.warnings).toHaveLength(3)
    expect(read.warnings.some((warning) => warning.includes('README.txt'))).toBe(true)
    expect(read.warnings.some((warning) => warning.includes('assets/unlisted.bin'))).toBe(true)
    expect(read.warnings.some((warning) => warning.includes('notes/subdir/extra.txt'))).toBe(true)
    expect(Object.keys(read.pkg.assets).sort()).toEqual(EXPECTED_ASSET_KEYS)
    expect(read.pkg.snapshots).toEqual(sample.snapshots)
  })
})

describe('backups and atomic writes', () => {
  it('backs up the previous package and prunes backups to keepBackups', async () => {
    const dir = await makeTempDir()
    const filePath = path.join(dir, 'note.not')
    const backupDir = path.join(dir, 'backups')

    for (let revision = 1; revision <= 5; revision += 1) {
      const sample = makeSamplePackage()
      sample.manifest.revision = revision
      const heading = sample.blocks[0]
      if (heading !== undefined) heading.data = { ...heading.data, text: `第 ${revision} 版标题` }

      const result = await writeNotPackage(filePath, sample, { backupDir, keepBackups: 2 })
      expect(result.revision).toBe(revision)
      if (revision === 1) {
        expect(result.backupPath).toBeUndefined()
      } else {
        expect(result.backupPath).toBeDefined()
        const backup = await readNotPackage(result.backupPath as string)
        expect(backup.pkg.manifest.revision).toBe(revision - 1)
        expect(backup.pkg.blocks[0]?.data.text).toBe(`第 ${revision - 1} 版标题`)
        expect(path.dirname(result.backupPath as string)).toBe(backupDir)
      }
    }

    const current = await readNotPackage(filePath)
    expect(current.pkg.manifest.revision).toBe(5)
    expect(current.pkg.blocks[0]?.data.text).toBe('第 5 版标题')

    const backupFiles = (await fsp.readdir(backupDir)).filter((name) => name.endsWith('.not'))
    expect(backupFiles).toHaveLength(2)
    const revisions: number[] = []
    for (const name of backupFiles) {
      const backup = await readNotPackage(path.join(backupDir, name))
      revisions.push(backup.pkg.manifest.revision)
    }
    expect(revisions.sort((a, b) => a - b)).toEqual([3, 4])

    const leftoverTemps = [...(await fsp.readdir(dir)), ...(await fsp.readdir(backupDir))].filter((name) => name.endsWith('.tmp'))
    expect(leftoverTemps).toEqual([])
  })

  it('keeps three backups by default', async () => {
    const dir = await makeTempDir()
    const filePath = path.join(dir, 'note.not')
    const backupDir = path.join(dir, 'backups')

    for (let revision = 1; revision <= 5; revision += 1) {
      const sample = makeSamplePackage()
      sample.manifest.revision = revision
      await writeNotPackage(filePath, sample, { backupDir })
    }

    const backupFiles = (await fsp.readdir(backupDir)).filter((name) => name.endsWith('.not'))
    expect(backupFiles).toHaveLength(3)
    const revisions: number[] = []
    for (const name of backupFiles) {
      const backup = await readNotPackage(path.join(backupDir, name))
      revisions.push(backup.pkg.manifest.revision)
    }
    expect(revisions.sort((a, b) => a - b)).toEqual([2, 3, 4])
  })

  it('leaves the previous package untouched when validation fails', async () => {
    const dir = await makeTempDir()
    const filePath = path.join(dir, 'note.not')
    const original = makeSamplePackage()
    await writeNotPackage(filePath, original)
    const before = await fsp.readFile(filePath)

    const badTitle = makeSamplePackage()
    ;(badTitle.manifest as unknown as { title: unknown }).title = 123
    await expectNotPackageError(writeNotPackage(filePath, badTitle), 'INVALID_MANIFEST')

    const badBlocks = makeSamplePackage()
    ;(badBlocks.blocks[0] as unknown as { type: string }).type = 'not_a_block'
    await expectNotPackageError(writeNotPackage(filePath, badBlocks), 'INVALID_BLOCKS')

    const badAssetKey = makeSamplePackage()
    badAssetKey.assets['../escape.png'] = Uint8Array.from([1, 2, 3])
    await expectNotPackageError(writeNotPackage(filePath, badAssetKey), 'UNSAFE_ENTRY_PATH')

    const unprefixedAsset = makeSamplePackage()
    unprefixedAsset.assets['plots/x.png'] = Uint8Array.from([1, 2, 3])
    await expectNotPackageError(writeNotPackage(filePath, unprefixedAsset), 'INVALID_ASSET_PATH')

    const badSnapshotPath = makeSamplePackage()
    badSnapshotPath.snapshots['assets/x.txt'] = 'nope'
    await expectNotPackageError(writeNotPackage(filePath, badSnapshotPath), 'INVALID_SNAPSHOT_PATH')

    const badSnapshotValue = makeSamplePackage()
    ;(badSnapshotValue.snapshots as unknown as Record<string, unknown>)['snapshots/bad.txt'] = 42
    await expectNotPackageError(writeNotPackage(filePath, badSnapshotValue), 'INVALID_SNAPSHOT')

    const after = await fsp.readFile(filePath)
    expect(after.equals(before)).toBe(true)
    const read = await readNotPackage(filePath)
    expect(read.pkg.manifest.title).toBe('导数与单调性')
    expect(read.pkg.manifest.revision).toBe(original.manifest.revision)
    expect(read.warnings).toEqual([])
    const leftoverTemps = (await fsp.readdir(dir)).filter((name) => name.endsWith('.tmp'))
    expect(leftoverTemps).toEqual([])
  })
})

describe('ZIP entry safety', () => {
  it('assertSafeEntryPath accepts safe relative paths and rejects unsafe ones', () => {
    const safePaths = [
      'mimetype',
      'manifest.json',
      'blocks.jsonl',
      'assets/originals/plot.png',
      'snapshots/src_textbook.txt',
      'assets/a..b/c.png',
      'assets/.../x.png',
      '.hidden'
    ]
    for (const safe of safePaths) {
      expect(() => assertSafeEntryPath(safe)).not.toThrow()
    }

    const unsafePaths = [
      '',
      '/etc/passwd',
      'assets/../../evil',
      '..',
      'assets/..',
      'assets\\evil.png',
      'C:/evil.png',
      'c:evil.png',
      'assets/file:stream.png',
      'assets/plot.png/',
      'assets//plot.png',
      'assets/./x.png',
      'assets/\u0000.png',
      '//server/share/x'
    ]
    for (const bad of unsafePaths) {
      const error = captureError(() => assertSafeEntryPath(bad))
      expect(error).toBeInstanceOf(NotPackageError)
      expect((error as NotPackageError).code).toBe('UNSAFE_ENTRY_PATH')
    }
  })

  it('rejects archives containing unsafe entry paths and duplicate entries', async () => {
    const dir = await makeTempDir()
    const sourcePath = path.join(dir, 'source.not')
    await writeNotPackage(sourcePath, makeSamplePackage())

    const unsafePath = path.join(dir, 'unsafe-entry.not')
    await rewriteZip(sourcePath, unsafePath, (entries) => {
      entries.set('assets/bad:name.bin', Buffer.from([1]))
    })
    await expectNotPackageError(readNotPackage(unsafePath), 'UNSAFE_ENTRY_PATH')

    const duplicatePath = path.join(dir, 'duplicate.not')
    const baseEntries = await readZipEntries(sourcePath)
    const list = entriesOf(baseEntries)
    list.push({ name: 'blocks.jsonl', data: requireEntry(baseEntries, 'blocks.jsonl') })
    await writeTestZip(duplicatePath, list)
    await expectNotPackageError(readNotPackage(duplicatePath), 'DUPLICATE_ENTRY')
  })

  it('rejects truncated, garbage, empty, and nonexistent archives with NotPackageError', async () => {
    const dir = await makeTempDir()
    const sourcePath = path.join(dir, 'note.not')
    await writeNotPackage(sourcePath, makeSamplePackage())

    const truncatedPath = path.join(dir, 'truncated.not')
    const full = await fsp.readFile(sourcePath)
    await fsp.writeFile(truncatedPath, full.subarray(0, Math.floor(full.length / 2)))
    await expectNotPackageError(readNotPackage(truncatedPath))
    await expectNotPackageError(verifyNotPackage(truncatedPath))

    const garbagePath = path.join(dir, 'garbage.not')
    await fsp.writeFile(garbagePath, Buffer.alloc(1024, 0x41))
    await expectNotPackageError(readNotPackage(garbagePath))

    const emptyPath = path.join(dir, 'empty.not')
    await fsp.writeFile(emptyPath, Buffer.alloc(0))
    await expectNotPackageError(readNotPackage(emptyPath))

    await expectNotPackageError(readNotPackage(path.join(dir, 'does-not-exist.not')), 'IO_ERROR')
  })
})
