import { createHash, randomBytes } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import * as path from 'node:path'
import * as yauzl from 'yauzl'
import * as yazl from 'yazl'
import { parseBlocks, parseManifest, parseRelations, parseSources } from './schema'
import { newBlockId } from './ids'
import {
  NOT_FORMAT,
  NOT_FORMAT_VERSION,
  NOT_MIMETYPE,
  type Block,
  type NoteManifest,
  type NotePackageData,
  type NotePackageReadResult,
  type RelationRecord,
  type SourceRecord
} from './types'

/**
 * `.not` package core.
 *
 * A `.not` file is a ZIP archive containing:
 *   - `mimetype`            stored (uncompressed), exact value `NOT_MIMETYPE`
 *   - `manifest.json`       NoteManifest (not hashed)
 *   - `blocks.jsonl`        one JSON Block per line
 *   - `sources.jsonl`       one JSON SourceRecord per line
 *   - `relations.jsonl`     one JSON RelationRecord per line
 *   - `assets/...`          binary assets (UTF-8 map keys in the package data)
 *   - `snapshots/...`       UTF-8 text snapshots
 *
 * Error codes (`NotPackageError.code`):
 *   INVALID_MIMETYPE, MISSING_MANIFEST, INVALID_MANIFEST, UNSUPPORTED_VERSION,
 *   MISSING_CORE_FILE, HASH_MISMATCH, INVALID_BLOCKS, INVALID_SOURCES,
 *   INVALID_RELATIONS, INVALID_ZIP, ZIP_LIMIT_EXCEEDED, UNSAFE_ENTRY_PATH,
 *   UNSAFE_ENTRY_TYPE, DUPLICATE_ENTRY, IO_ERROR, INVALID_PACKAGE,
 *   INVALID_ASSET_PATH, INVALID_SNAPSHOT_PATH, INVALID_ASSET, INVALID_SNAPSHOT,
 *   ASSET_MISSING, ASSET_CORRUPT, ASSET_HASH_MISSING, ASSET_HASH_MISMATCH,
 *   SNAPSHOT_MISSING, SNAPSHOT_CORRUPT, SNAPSHOT_HASH_MISSING,
 *   SNAPSHOT_HASH_MISMATCH.
 */

export class NotPackageError extends Error {
  code: string

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'NotPackageError'
    this.code = code
  }
}

export interface WriteNotOptions {
  /** Optional directory that receives a copy of the previous package before it is replaced. */
  backupDir?: string
  /** Number of backups to keep in `backupDir` (default 3). */
  keepBackups?: number
}

export interface WriteNotResult {
  path: string
  revision: number
  hashes: Record<string, string>
  backupPath?: string
}

export const NOT_PACKAGE_LIMITS = Object.freeze({
  maxEntries: 10_000,
  maxEntrySize: 100 * 1024 * 1024,
  maxTotalUncompressedSize: 500 * 1024 * 1024,
  maxCompressionRatio: 1000
})

const MIMETYPE_FILE = 'mimetype'
const MANIFEST_FILE = 'manifest.json'
const BLOCKS_FILE = 'blocks.jsonl'
const SOURCES_FILE = 'sources.jsonl'
const RELATIONS_FILE = 'relations.jsonl'
const CORE_FILE_NAMES = [BLOCKS_FILE, SOURCES_FILE, RELATIONS_FILE] as const
const ASSET_PREFIX = 'assets/'
const SNAPSHOT_PREFIX = 'snapshots/'
const DEFAULT_KEEP_BACKUPS = 3
const BACKUP_SEQ_DIGITS = 10

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function describeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 2000 ? `${text.slice(0, 2000)}…` : text
}

function errorOptions(error: unknown): ErrorOptions | undefined {
  return error instanceof Error ? { cause: error } : undefined
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function decodeUtf8(buffer: Buffer, label: string, code: string): string {
  try {
    return utf8Decoder.decode(buffer)
  } catch (error) {
    throw new NotPackageError(code, `"${label}" is not valid UTF-8 text`, errorOptions(error))
  }
}

function stringifyJsonl(records: readonly unknown[]): string {
  if (records.length === 0) return ''
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
}

function unknownEntryWarning(name: string): string {
  return `Unknown package entry "${name}" was ignored`
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ---------------------------------------------------------------------------
// Path safety
// ---------------------------------------------------------------------------

/**
 * Validate a package-root-relative ZIP entry path and throw `UNSAFE_ENTRY_PATH`
 * if it could escape the package root or is otherwise ambiguous.
 */
export function assertSafeEntryPath(entryPath: string): void {
  const unsafe = (reason: string): never => {
    throw new NotPackageError('UNSAFE_ENTRY_PATH', `Unsafe package entry path ${JSON.stringify(entryPath)}: ${reason}`)
  }

  if (typeof entryPath !== 'string' || entryPath.length === 0) unsafe('path is empty')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(entryPath)) unsafe('path contains control characters')
  if (entryPath.includes('\\')) unsafe('path contains a backslash')
  if (entryPath.startsWith('/')) unsafe('path is absolute')
  if (/^[A-Za-z]:/.test(entryPath)) unsafe('path contains a drive letter')
  if (entryPath.includes(':')) unsafe('path contains a colon')
  if (entryPath.endsWith('/')) unsafe('path ends with a slash')
  for (const segment of entryPath.split('/')) {
    if (segment === '') unsafe('path contains an empty segment')
    if (segment === '.' || segment === '..') unsafe('path contains a relative segment')
  }
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

interface ZipEntryInput {
  name: string
  data: Buffer
  compress?: boolean
}

interface PreparedPackage {
  manifest: NoteManifest
  entries: ZipEntryInput[]
  hashes: Record<string, string>
}

function validateForWrite<T>(label: string, code: string, parse: () => T): T {
  try {
    return parse()
  } catch (error) {
    if (error instanceof NotPackageError) throw error
    throw new NotPackageError(code, `${label} failed validation: ${describeError(error)}`, errorOptions(error))
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function preparePackage(pkg: NotePackageData): PreparedPackage {
  const manifest = validateForWrite('manifest', 'INVALID_MANIFEST', () => parseManifest(pkg.manifest))
  if (manifest.formatVersion > NOT_FORMAT_VERSION) {
    throw new NotPackageError(
      'UNSUPPORTED_VERSION',
      `Cannot write .not format version ${manifest.formatVersion}; this app supports version ${NOT_FORMAT_VERSION}`
    )
  }
  const blocks = validateForWrite('blocks', 'INVALID_BLOCKS', () => parseBlocks(pkg.blocks))
  const sources = validateForWrite('sources', 'INVALID_SOURCES', () => parseSources(pkg.sources))
  const relations = validateForWrite('relations', 'INVALID_RELATIONS', () => parseRelations(pkg.relations))

  const rawAssets: unknown = pkg.assets ?? {}
  const rawSnapshots: unknown = pkg.snapshots ?? {}
  if (!isRecord(rawAssets)) {
    throw new NotPackageError('INVALID_ASSET', 'pkg.assets must be an object mapping asset paths to Uint8Array values')
  }
  if (!isRecord(rawSnapshots)) {
    throw new NotPackageError('INVALID_SNAPSHOT', 'pkg.snapshots must be an object mapping snapshot paths to strings')
  }

  const assetPaths = Object.keys(rawAssets).sort()
  const snapshotPaths = Object.keys(rawSnapshots).sort()

  const assetBuffers = new Map<string, Buffer>()
  for (const assetPath of assetPaths) {
    assertSafeEntryPath(assetPath)
    if (!assetPath.startsWith(ASSET_PREFIX)) {
      throw new NotPackageError('INVALID_ASSET_PATH', `Asset path "${assetPath}" must start with "${ASSET_PREFIX}"`)
    }
    const value = rawAssets[assetPath]
    if (!(value instanceof Uint8Array)) {
      throw new NotPackageError('INVALID_ASSET', `Asset "${assetPath}" must be a Uint8Array`)
    }
    // Share the caller's bytes instead of copying: addBuffer only reads them synchronously.
    assetBuffers.set(assetPath, Buffer.from(value.buffer, value.byteOffset, value.byteLength))
  }

  const snapshotBuffers = new Map<string, Buffer>()
  for (const snapshotPath of snapshotPaths) {
    assertSafeEntryPath(snapshotPath)
    if (!snapshotPath.startsWith(SNAPSHOT_PREFIX)) {
      throw new NotPackageError('INVALID_SNAPSHOT_PATH', `Snapshot path "${snapshotPath}" must start with "${SNAPSHOT_PREFIX}"`)
    }
    if (assetBuffers.has(snapshotPath)) {
      throw new NotPackageError('DUPLICATE_ENTRY', `Package entry "${snapshotPath}" is listed as both an asset and a snapshot`)
    }
    const value = rawSnapshots[snapshotPath]
    if (typeof value !== 'string') {
      throw new NotPackageError('INVALID_SNAPSHOT', `Snapshot "${snapshotPath}" must be a string`)
    }
    snapshotBuffers.set(snapshotPath, Buffer.from(value, 'utf8'))
  }

  const blocksBuffer = Buffer.from(stringifyJsonl(blocks), 'utf8')
  const sourcesBuffer = Buffer.from(stringifyJsonl(sources), 'utf8')
  const relationsBuffer = Buffer.from(stringifyJsonl(relations), 'utf8')

  const hashes: Record<string, string> = {}
  hashes[BLOCKS_FILE] = sha256Hex(blocksBuffer)
  hashes[SOURCES_FILE] = sha256Hex(sourcesBuffer)
  hashes[RELATIONS_FILE] = sha256Hex(relationsBuffer)
  for (const [assetPath, buffer] of assetBuffers) hashes[assetPath] = sha256Hex(buffer)
  for (const [snapshotPath, buffer] of snapshotBuffers) hashes[snapshotPath] = sha256Hex(buffer)

  // `manifest.json` and `mimetype` are intentionally not hashed.
  const outManifest: NoteManifest = {
    ...manifest,
    format: NOT_FORMAT,
    formatVersion: NOT_FORMAT_VERSION,
    files: {
      blocks: BLOCKS_FILE,
      sources: SOURCES_FILE,
      relations: RELATIONS_FILE,
      assets: assetPaths,
      snapshots: snapshotPaths
    },
    hashes
  }

  const entries: ZipEntryInput[] = [
    // The OCF-style stored mimetype entry comes first.
    { name: MIMETYPE_FILE, data: Buffer.from(NOT_MIMETYPE, 'utf8'), compress: false },
    { name: MANIFEST_FILE, data: Buffer.from(`${JSON.stringify(outManifest, null, 2)}\n`, 'utf8') },
    { name: BLOCKS_FILE, data: blocksBuffer },
    { name: SOURCES_FILE, data: sourcesBuffer },
    { name: RELATIONS_FILE, data: relationsBuffer }
  ]
  for (const [assetPath, buffer] of assetBuffers) entries.push({ name: assetPath, data: buffer })
  for (const [snapshotPath, buffer] of snapshotBuffers) entries.push({ name: snapshotPath, data: buffer })

  return { manifest: outManifest, entries, hashes }
}

async function writeZipFile(tempPath: string, entries: ZipEntryInput[]): Promise<void> {
  const zip = new yazl.ZipFile()
  for (const entry of entries) {
    zip.addBuffer(entry.data, entry.name, { compress: entry.compress !== false, mode: 0o100644 })
  }
  zip.end()

  const handle = await fsp.open(tempPath, 'wx')
  try {
    // yazl's outputStream is a Node Readable; the typings only expose NodeJS.ReadableStream.
    const stream = zip.outputStream as unknown as AsyncIterable<Buffer>
    for await (const chunk of stream) {
      await handle.writeFile(chunk)
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await fsp.open(directory, 'r')
    await handle.sync()
  } catch {
    // Directory fsync is not supported on every platform (notably Windows); best effort only.
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function normalizeKeepBackups(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_KEEP_BACKUPS
  return Math.floor(value)
}

function backupBaseName(targetPath: string): string {
  return path.basename(targetPath, path.extname(targetPath))
}

interface BackupFile {
  name: string
  path: string
  seq: number
}

async function listBackups(backupDir: string, baseName: string): Promise<BackupFile[]> {
  let names: string[]
  try {
    names = await fsp.readdir(backupDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const pattern = new RegExp(`^${escapeRegExp(baseName)}-(\\d{${BACKUP_SEQ_DIGITS},})-(\\d+)-([0-9a-f]+)\\.not$`)
  const backups: BackupFile[] = []
  for (const name of names) {
    const match = pattern.exec(name)
    if (match === null) continue
    backups.push({ name, seq: Number(match[1]), path: path.join(backupDir, name) })
  }
  // The zero-padded sequence number is monotonic for every backup ever created in
  // this directory, so it orders backups reliably even when timestamps collide.
  backups.sort((left, right) => right.seq - left.seq)
  return backups
}

async function createBackup(targetPath: string, backupDir: string, keepBackups: number): Promise<string | undefined> {
  try {
    const stats = await fsp.stat(targetPath)
    if (!stats.isFile()) {
      throw new NotPackageError('IO_ERROR', `Cannot back up existing package "${targetPath}": it is not a regular file`)
    }
  } catch (error) {
    if (error instanceof NotPackageError) throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new NotPackageError('IO_ERROR', `Failed to inspect existing package "${targetPath}": ${describeError(error)}`, errorOptions(error))
  }

  await fsp.mkdir(backupDir, { recursive: true })
  const baseName = backupBaseName(targetPath)
  const existing = await listBackups(backupDir, baseName)
  const nextSequence = existing.length > 0 ? existing[0].seq + 1 : 1
  const backupName = `${baseName}-${String(nextSequence).padStart(BACKUP_SEQ_DIGITS, '0')}-${Date.now()}-${randomBytes(4).toString('hex')}.not`
  const backupPath = path.join(backupDir, backupName)
  const tempBackupPath = `${backupPath}.tmp`
  try {
    await fsp.copyFile(targetPath, tempBackupPath)
    await fsp.rename(tempBackupPath, backupPath)
  } catch (error) {
    await fsp.rm(tempBackupPath, { force: true }).catch(() => undefined)
    throw new NotPackageError('IO_ERROR', `Failed to back up "${targetPath}" into "${backupDir}": ${describeError(error)}`, errorOptions(error))
  }

  try {
    const backups = await listBackups(backupDir, baseName)
    for (const stale of backups.slice(keepBackups)) {
      await fsp.rm(stale.path, { force: true })
    }
  } catch (error) {
    throw new NotPackageError('IO_ERROR', `Failed to prune backups in "${backupDir}": ${describeError(error)}`, errorOptions(error))
  }
  return backupPath
}

/**
 * Windows can transiently reject replacing a file while a scanner or another
 * reader is releasing its handle. Retry the atomic rename briefly instead of
 * surfacing a spurious EPERM to the user.
 */
async function renameWithRetry(from: string, to: string, attempts = 8): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fsp.rename(from, to)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '') || attempt === attempts - 1) {
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt))
    }
  }
  throw lastError
}

/**
 * Write a `.not` package atomically: serialize to a temp file in the destination
 * directory, fsync it, optionally back up the previous package, then rename the
 * temp file over the destination. On failure the previous package is untouched
 * and any temp file is removed.
 */
export async function writeNotPackage(
  filePath: string,
  pkg: NotePackageData,
  options: WriteNotOptions = {}
): Promise<WriteNotResult> {
  const targetPath = path.resolve(filePath)

  let prepared: PreparedPackage
  try {
    prepared = preparePackage(pkg)
  } catch (error) {
    if (error instanceof NotPackageError) throw error
    throw new NotPackageError('INVALID_PACKAGE', `Failed to prepare .not package: ${describeError(error)}`, errorOptions(error))
  }

  const directory = path.dirname(targetPath)
  try {
    await fsp.mkdir(directory, { recursive: true })
  } catch (error) {
    throw new NotPackageError('IO_ERROR', `Failed to create package directory "${directory}": ${describeError(error)}`, errorOptions(error))
  }

  const tempPath = path.join(
    directory,
    `.${path.basename(targetPath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  )
  try {
    await writeZipFile(tempPath, prepared.entries)
  } catch (error) {
    await fsp.rm(tempPath, { force: true }).catch(() => undefined)
    throw error instanceof NotPackageError
      ? error
      : new NotPackageError('IO_ERROR', `Failed to write temporary package "${tempPath}": ${describeError(error)}`, errorOptions(error))
  }

  let backupPath: string | undefined
  try {
    const keepBackups = normalizeKeepBackups(options.keepBackups)
    if (options.backupDir !== undefined && keepBackups > 0) {
      backupPath = await createBackup(targetPath, options.backupDir, keepBackups)
    }
    await renameWithRetry(tempPath, targetPath)
  } catch (error) {
    await fsp.rm(tempPath, { force: true }).catch(() => undefined)
    throw error instanceof NotPackageError
      ? error
      : new NotPackageError('IO_ERROR', `Failed to replace package "${targetPath}": ${describeError(error)}`, errorOptions(error))
  }
  await syncDirectory(directory)

  const result: WriteNotResult = {
    path: targetPath,
    revision: prepared.manifest.revision,
    hashes: { ...prepared.hashes }
  }
  if (backupPath !== undefined) result.backupPath = backupPath
  return result
}

// ---------------------------------------------------------------------------
// Reading ZIP structure
// ---------------------------------------------------------------------------

interface ScannedEntry {
  buffer?: Buffer
  error?: NotPackageError
  compressionMethod: number
  uncompressedSize: number
}

async function openZip(filePath: string): Promise<yauzl.ZipFile> {
  return await new Promise<yauzl.ZipFile>((resolve, reject) => {
    try {
      yauzl.open(
        filePath,
        { lazyEntries: true, autoClose: false, decodeStrings: true, validateEntrySizes: true },
        (error, zip) => {
          if (error !== null || zip === undefined) {
            const code = typeof (error as NodeJS.ErrnoException | null)?.code === 'string' ? 'IO_ERROR' : 'INVALID_ZIP'
            reject(
              new NotPackageError(
                code,
                code === 'IO_ERROR'
                  ? `Failed to open package "${filePath}": ${describeError(error)}`
                  : `Not a valid .not package (bad or truncated ZIP): ${describeError(error)}`,
                errorOptions(error)
              )
            )
            return
          }
          resolve(zip)
        }
      )
    } catch (error) {
      reject(new NotPackageError('INVALID_ZIP', `Failed to open package "${filePath}": ${describeError(error)}`, errorOptions(error)))
    }
  })
}

function readEntryBuffer(
  zip: yauzl.ZipFile,
  entry: yauzl.Entry
): Promise<{ buffer?: Buffer; error?: NotPackageError }> {
  return new Promise((resolve) => {
    let settled = false
    const fail = (cause: unknown): void => {
      if (settled) return
      settled = true
      resolve({
        error: new NotPackageError('INVALID_ZIP', `Failed to read ZIP entry "${entry.fileName}": ${describeError(cause)}`, errorOptions(cause))
      })
    }
    try {
      zip.openReadStream(entry, (error, stream) => {
        if (error !== null || stream === undefined) {
          fail(error ?? new Error('no read stream'))
          return
        }
        const chunks: Buffer[] = []
        stream.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        stream.on('error', (streamError) => fail(streamError))
        stream.on('end', () => {
          if (settled) return
          settled = true
          const buffer = Buffer.concat(chunks)
          if (buffer.length !== entry.uncompressedSize) {
            resolve({
              error: new NotPackageError(
                'INVALID_ZIP',
                `ZIP entry "${entry.fileName}" size mismatch: expected ${entry.uncompressedSize} bytes, read ${buffer.length}`
              )
            })
            return
          }
          resolve({ buffer })
        })
      })
    } catch (error) {
      fail(error)
    }
  })
}

interface ScanZipOptions {
  wanted: (entryName: string) => boolean
  onSkippedFile?: (entryName: string) => void
}

/**
 * Iterate every central-directory entry with `lazyEntries`, enforcing ZIP
 * safety limits on all entries (even ones that are not wanted). Wanted files
 * are read and returned; decompression failures are recorded per entry rather
 * than thrown so callers can decide whether they are fatal.
 */
async function scanZip(filePath: string, options: ScanZipOptions): Promise<Map<string, ScannedEntry>> {
  const zip = await openZip(filePath)
  return await new Promise<Map<string, ScannedEntry>>((resolve, reject) => {
    const results = new Map<string, ScannedEntry>()
    const seenPaths = new Set<string>()
    let entryCount = 0
    let totalUncompressed = 0
    let settled = false

    const finish = (error: NotPackageError | null): void => {
      if (settled) return
      settled = true
      try {
        zip.close()
      } catch {
        // Ignore close errors; the scan outcome is already decided.
      }
      if (error !== null) reject(error)
      else resolve(results)
    }

    const fail = (error: unknown): void => {
      if (error instanceof NotPackageError) finish(error)
      else finish(new NotPackageError('INVALID_ZIP', `Unexpected ZIP error: ${describeError(error)}`, errorOptions(error)))
    }

    const validateEntry = (entry: yauzl.Entry): boolean => {
      entryCount += 1
      if (entryCount > NOT_PACKAGE_LIMITS.maxEntries) {
        throw new NotPackageError(
          'ZIP_LIMIT_EXCEEDED',
          `ZIP archive has more than ${NOT_PACKAGE_LIMITS.maxEntries} entries`
        )
      }
      const rawName = entry.fileName
      const isDirectory = rawName.endsWith('/')
      const normalizedName = isDirectory ? rawName.slice(0, -1) : rawName
      assertSafeEntryPath(normalizedName)

      if (seenPaths.has(normalizedName)) {
        throw new NotPackageError('DUPLICATE_ENTRY', `Duplicate ZIP entry ${JSON.stringify(rawName)}`)
      }
      seenPaths.add(normalizedName)

      if (entry.isEncrypted()) {
        throw new NotPackageError('INVALID_ZIP', `Encrypted ZIP entry ${JSON.stringify(rawName)} is not supported`)
      }

      const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff
      const fileType = unixMode & 0o170000
      if (fileType === 0o120000) {
        throw new NotPackageError('UNSAFE_ENTRY_TYPE', `Symbolic link entry ${JSON.stringify(rawName)} is not allowed`)
      }
      if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
        throw new NotPackageError('UNSAFE_ENTRY_TYPE', `Special file entry ${JSON.stringify(rawName)} is not allowed`)
      }

      const uncompressedSize = entry.uncompressedSize
      const compressedSize = entry.compressedSize
      if (!Number.isSafeInteger(uncompressedSize) || !Number.isSafeInteger(compressedSize) || uncompressedSize < 0 || compressedSize < 0) {
        throw new NotPackageError('INVALID_ZIP', `ZIP entry ${JSON.stringify(rawName)} has invalid size metadata`)
      }
      if (uncompressedSize > NOT_PACKAGE_LIMITS.maxEntrySize) {
        throw new NotPackageError(
          'ZIP_LIMIT_EXCEEDED',
          `ZIP entry ${JSON.stringify(rawName)} is too large (${uncompressedSize} bytes > ${NOT_PACKAGE_LIMITS.maxEntrySize})`
        )
      }
      totalUncompressed += uncompressedSize
      if (totalUncompressed > NOT_PACKAGE_LIMITS.maxTotalUncompressedSize) {
        throw new NotPackageError(
          'ZIP_LIMIT_EXCEEDED',
          `ZIP archive expands to more than ${NOT_PACKAGE_LIMITS.maxTotalUncompressedSize} bytes`
        )
      }
      if (uncompressedSize > 0) {
        if (compressedSize === 0 || uncompressedSize > compressedSize * NOT_PACKAGE_LIMITS.maxCompressionRatio) {
          throw new NotPackageError(
            'ZIP_LIMIT_EXCEEDED',
            `ZIP entry ${JSON.stringify(rawName)} has a suspicious compression ratio (${uncompressedSize}/${compressedSize})`
          )
        }
      }
      return isDirectory
    }

    const handleEntry = async (entry: yauzl.Entry): Promise<void> => {
      const isDirectory = validateEntry(entry)
      if (isDirectory) return
      if (options.wanted(entry.fileName)) {
        const read = await readEntryBuffer(zip, entry)
        results.set(entry.fileName, {
          ...read,
          compressionMethod: entry.compressionMethod,
          uncompressedSize: entry.uncompressedSize
        })
      } else {
        options.onSkippedFile?.(entry.fileName)
      }
    }

    zip.on('error', (error: Error) => fail(error))
    zip.on('entry', (entry: yauzl.Entry) => {
      if (settled) return
      handleEntry(entry).then(
        () => {
          if (settled) return
          try {
            zip.readEntry()
          } catch (error) {
            fail(error)
          }
        },
        (error: unknown) => fail(error)
      )
    })
    zip.on('end', () => finish(null))
    try {
      zip.readEntry()
    } catch (error) {
      fail(error)
    }
  })
}

// ---------------------------------------------------------------------------
// Reading .not data
// ---------------------------------------------------------------------------

function loadCoreRecords<T>(
  entries: Map<string, ScannedEntry>,
  manifest: NoteManifest,
  fileName: string,
  label: string,
  errorCode: string,
  parse: (values: unknown[]) => T[]
): T[] {
  const entry = entries.get(fileName)
  if (entry === undefined) {
    throw new NotPackageError('MISSING_CORE_FILE', `Package is missing required core file "${fileName}"`)
  }
  if (entry.error !== undefined) {
    throw new NotPackageError(errorCode, `Core file "${fileName}" could not be read: ${entry.error.message}`, errorOptions(entry.error))
  }
  const buffer = entry.buffer ?? Buffer.alloc(0)

  const expected = manifest.hashes[fileName]
  if (typeof expected !== 'string') {
    throw new NotPackageError('HASH_MISMATCH', `manifest.hashes has no SHA-256 hash for core file "${fileName}"`)
  }
  const actual = sha256Hex(buffer)
  if (expected.toLowerCase() !== actual) {
    throw new NotPackageError('HASH_MISMATCH', `Hash mismatch for "${fileName}": manifest says ${expected}, content is ${actual}`)
  }

  const text = decodeUtf8(buffer, fileName, errorCode)
  const values: unknown[] = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim()
    if (line.length === 0) continue
    try {
      values.push(JSON.parse(line) as unknown)
    } catch (error) {
      throw new NotPackageError(errorCode, `${label} line ${index + 1} is not valid JSON: ${describeError(error)}`, errorOptions(error))
    }
  }
  try {
    return parse(values)
  } catch (error) {
    throw new NotPackageError(errorCode, `${label} failed schema validation: ${describeError(error)}`, errorOptions(error))
  }
}

function validateManifestFileList(list: string[], prefix: string, label: string, seen: Set<string>): string[] {
  const result: string[] = []
  for (const entryPath of list) {
    assertSafeEntryPath(entryPath)
    if (!entryPath.startsWith(prefix)) {
      throw new NotPackageError('INVALID_MANIFEST', `manifest.files.${label} entry "${entryPath}" must start with "${prefix}"`)
    }
    if (seen.has(entryPath)) {
      throw new NotPackageError('DUPLICATE_ENTRY', `Duplicate path "${entryPath}" in manifest.files`)
    }
    seen.add(entryPath)
    result.push(entryPath)
  }
  return result
}

type DeclaredFileIssueKind = 'MISSING' | 'CORRUPT' | 'HASH_MISSING' | 'HASH_MISMATCH'
type DeclaredFileResult = { ok: true; buffer: Buffer } | { ok: false; kind: DeclaredFileIssueKind; detail: string }

function inspectDeclaredEntry(
  entries: Map<string, ScannedEntry>,
  manifest: NoteManifest,
  filePath: string
): DeclaredFileResult {
  const entry = entries.get(filePath)
  if (entry === undefined) {
    return { ok: false, kind: 'MISSING', detail: 'is missing from the package' }
  }
  if (entry.error !== undefined) {
    return { ok: false, kind: 'CORRUPT', detail: `could not be read: ${entry.error.message}` }
  }
  const buffer = entry.buffer ?? Buffer.alloc(0)
  const expected = manifest.hashes[filePath]
  if (typeof expected !== 'string') {
    return { ok: false, kind: 'HASH_MISSING', detail: 'has no SHA-256 hash in manifest.hashes' }
  }
  const actual = sha256Hex(buffer)
  if (expected.toLowerCase() !== actual) {
    return { ok: false, kind: 'HASH_MISMATCH', detail: `hash mismatch (manifest says ${expected}, content is ${actual})` }
  }
  return { ok: true, buffer }
}

/**
 * Clone a package for import under a new note id and title. Block ids are
 * globally unique in the SQLite index, so a copy must get fresh ones; relation
 * endpoints that point at blocks and derivedFrom links are remapped with them.
 */
export function forkNotPackage(
  pkg: NotePackageData,
  overrides: { noteId: string; title: string }
): NotePackageData {
  const idMap = new Map<string, string>()
  const blocks = pkg.blocks.map((block) => {
    const id = newBlockId()
    idMap.set(block.id, id)
    return { ...block, id }
  })
  const remap = (id: string): string =>
    id === pkg.manifest.noteId ? overrides.noteId : idMap.get(id) ?? id
  const remappedBlocks = blocks.map((block) =>
    block.derivedFrom ? { ...block, derivedFrom: remap(block.derivedFrom) } : block
  )
  const relations = pkg.relations.map((relation) => ({
    ...relation,
    from: remap(relation.from),
    to: remap(relation.to)
  }))
  return {
    ...pkg,
    manifest: { ...pkg.manifest, noteId: overrides.noteId, title: overrides.title },
    blocks: remappedBlocks,
    relations
  }
}

/**
 * Read and validate a `.not` package.
 *
 * With `strict: false` (default), missing/damaged assets and declared snapshots
 * are omitted from the result and reported through `damagedAssets`/`warnings`.
 * With `strict: true`, such damage throws a `NotPackageError`. Core files
 * (mimetype, manifest, blocks/sources/relations) are always validated strictly.
 */
export async function readNotPackage(
  filePath: string,
  options: { strict?: boolean } = {}
): Promise<NotePackageReadResult> {
  const strict = options.strict === true
  const targetPath = path.resolve(filePath)
  const warnings: string[] = []
  const seenWarnings = new Set<string>()
  const addWarning = (message: string): void => {
    if (seenWarnings.has(message)) return
    seenWarnings.add(message)
    warnings.push(message)
  }
  const damagedAssets: string[] = []

  // Pass 1: mimetype, manifest.json, and the three core JSONL files. ZIP safety
  // checks are applied to every entry, including entries we do not read.
  const baseNames = new Set<string>([MIMETYPE_FILE, MANIFEST_FILE, ...CORE_FILE_NAMES])
  const skippedInBasePass: string[] = []
  const baseEntries = await scanZip(targetPath, {
    wanted: (name) => baseNames.has(name),
    onSkippedFile: (name) => {
      if (name.startsWith(ASSET_PREFIX) || name.startsWith(SNAPSHOT_PREFIX)) skippedInBasePass.push(name)
      else addWarning(unknownEntryWarning(name))
    }
  })

  const mimetypeEntry = baseEntries.get(MIMETYPE_FILE)
  if (mimetypeEntry === undefined) {
    throw new NotPackageError('INVALID_MIMETYPE', `Package is missing the "${MIMETYPE_FILE}" entry (expected "${NOT_MIMETYPE}")`)
  }
  if (mimetypeEntry.error !== undefined) {
    throw new NotPackageError('INVALID_MIMETYPE', `The "${MIMETYPE_FILE}" entry could not be read: ${mimetypeEntry.error.message}`, errorOptions(mimetypeEntry.error))
  }
  if (mimetypeEntry.compressionMethod !== 0) {
    throw new NotPackageError('INVALID_MIMETYPE', `The "${MIMETYPE_FILE}" entry must be stored uncompressed`)
  }
  const mimetypeBuffer = mimetypeEntry.buffer ?? Buffer.alloc(0)
  const expectedMimetype = Buffer.from(NOT_MIMETYPE, 'utf8')
  if (!mimetypeBuffer.equals(expectedMimetype)) {
    throw new NotPackageError('INVALID_MIMETYPE', `Unexpected package mimetype; expected "${NOT_MIMETYPE}"`)
  }

  const manifestEntry = baseEntries.get(MANIFEST_FILE)
  if (manifestEntry === undefined) {
    throw new NotPackageError('MISSING_MANIFEST', `Package is missing "${MANIFEST_FILE}"`)
  }
  if (manifestEntry.error !== undefined) {
    throw new NotPackageError('INVALID_MANIFEST', `"${MANIFEST_FILE}" could not be read: ${manifestEntry.error.message}`, errorOptions(manifestEntry.error))
  }
  const manifestText = decodeUtf8(manifestEntry.buffer ?? Buffer.alloc(0), MANIFEST_FILE, 'INVALID_MANIFEST')
  let manifest: NoteManifest
  try {
    manifest = parseManifest(JSON.parse(manifestText) as unknown)
  } catch (error) {
    throw new NotPackageError('INVALID_MANIFEST', `"${MANIFEST_FILE}" is invalid: ${describeError(error)}`, errorOptions(error))
  }
  if (manifest.formatVersion > NOT_FORMAT_VERSION) {
    throw new NotPackageError(
      'UNSUPPORTED_VERSION',
      `Unsupported .not format version ${manifest.formatVersion}; this app supports up to version ${NOT_FORMAT_VERSION}`
    )
  }

  const blocks = loadCoreRecords<Block>(baseEntries, manifest, BLOCKS_FILE, 'blocks', 'INVALID_BLOCKS', parseBlocks)
  const sources = loadCoreRecords<SourceRecord>(baseEntries, manifest, SOURCES_FILE, 'sources', 'INVALID_SOURCES', parseSources)
  const relations = loadCoreRecords<RelationRecord>(
    baseEntries,
    manifest,
    RELATIONS_FILE,
    'relations',
    'INVALID_RELATIONS',
    parseRelations
  )

  const declaredSeen = new Set<string>()
  const declaredAssets = validateManifestFileList(manifest.files.assets, ASSET_PREFIX, 'assets', declaredSeen)
  const declaredSnapshots = validateManifestFileList(manifest.files.snapshots, SNAPSHOT_PREFIX, 'snapshots', declaredSeen)

  // Asset/snapshot entries that were skipped in pass 1 are only "unknown" if
  // the manifest does not declare them.
  const wantedSecondary = new Set<string>([...declaredAssets, ...declaredSnapshots])
  for (const skipped of skippedInBasePass) {
    if (!wantedSecondary.has(skipped)) addWarning(unknownEntryWarning(skipped))
  }

  // Pass 2: read declared assets and snapshots. Unknown/skipped entries were
  // already classified during pass 1, so this pass only collects the declared
  // asset and snapshot files (ZIP safety checks still run on every entry).
  let secondaryEntries = new Map<string, ScannedEntry>()
  if (wantedSecondary.size > 0) {
    secondaryEntries = await scanZip(targetPath, {
      wanted: (name) => wantedSecondary.has(name)
    })
  }

  const readAssets: Record<string, Uint8Array> = {}
  for (const assetPath of declaredAssets) {
    const issue = inspectDeclaredEntry(secondaryEntries, manifest, assetPath)
    if (!issue.ok) {
      const message = `Asset "${assetPath}" ${issue.detail}`
      if (strict) throw new NotPackageError(`ASSET_${issue.kind}`, message)
      addWarning(message)
      damagedAssets.push(assetPath)
      continue
    }
    readAssets[assetPath] = issue.buffer
  }

  const readSnapshots: Record<string, string> = {}
  for (const snapshotPath of declaredSnapshots) {
    const issue = inspectDeclaredEntry(secondaryEntries, manifest, snapshotPath)
    if (!issue.ok) {
      const message = `Snapshot "${snapshotPath}" ${issue.detail}`
      if (strict) throw new NotPackageError(`SNAPSHOT_${issue.kind}`, message)
      addWarning(message)
      continue
    }
    let text: string
    try {
      text = decodeUtf8(issue.buffer, snapshotPath, 'SNAPSHOT_CORRUPT')
    } catch (error) {
      const message = `Snapshot "${snapshotPath}" is not valid UTF-8 text`
      if (strict) throw new NotPackageError('SNAPSHOT_CORRUPT', message, errorOptions(error))
      addWarning(message)
      continue
    }
    readSnapshots[snapshotPath] = text
  }

  // A source pointing at a snapshot that is not available is only a warning,
  // even in strict mode: snapshots are optional provenance, not core data.
  for (const source of sources) {
    if (typeof source.snapshot !== 'string' || source.snapshot.length === 0) continue
    if (!Object.prototype.hasOwnProperty.call(readSnapshots, source.snapshot)) {
      addWarning(`Source "${source.id}" references a missing snapshot "${source.snapshot}"`)
    }
  }

  return {
    pkg: {
      manifest,
      blocks,
      sources,
      relations,
      assets: readAssets,
      snapshots: readSnapshots
    },
    warnings,
    damagedAssets
  }
}

/**
 * Validate the core files of a `.not` package and return its manifest plus any
 * non-fatal warnings (e.g. damaged or missing assets/snapshots).
 */
export async function verifyNotPackage(filePath: string): Promise<{ manifest: NoteManifest; warnings: string[] }> {
  const result = await readNotPackage(filePath, { strict: false })
  return { manifest: result.pkg.manifest, warnings: result.warnings }
}
