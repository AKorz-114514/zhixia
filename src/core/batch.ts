/**
 * Pure planning helpers for batch imports ("dedupe by content").
 *
 * No filesystem access and no Electron/Node-SQLite dependency: the main
 * process is responsible for reading files and turning them into bytes, and
 * for feeding the resulting hashes in here.
 */

import { createHash } from 'node:crypto'

export interface ImportBatchItem {
  /** Original path/URI, used for reporting only. */
  path?: string
  /** Fingerprint of the source content, e.g. sha256 hex of the file bytes. */
  sourceHash: string
  title?: string
}

export type ImportBatchDuplicateReason = 'in-batch' | 'existing'

export type ImportBatchSkippedReason = 'limit' | 'invalid'

export interface ImportBatchDuplicate {
  /** The rejected input item (same reference, never mutated). */
  item: ImportBatchItem
  /** Zero-based position in the original input array. */
  index: number
  reason: ImportBatchDuplicateReason
  /**
   * What this item duplicates: the existing note id for `existing`, or a
   * human-readable label (path > title > normalized hash > `#index`) of the
   * first accepted item for `in-batch`.
   */
  duplicateOf: string
  /** Input index of the first accepted item for `in-batch`; -1 otherwise. */
  duplicateOfIndex: number
  /** First existing note id with this hash (`existing` only). */
  existingNoteId?: string
  /** Every existing note id with this hash (`existing` only). */
  existingNoteIds?: string[]
}

export interface ImportBatchSkipped {
  item: ImportBatchItem
  index: number
  reason: ImportBatchSkippedReason
}

export interface ImportBatchPlan {
  /** First occurrence of each unique hash, in input order. */
  accepted: ImportBatchItem[]
  /** In-batch and already-indexed duplicates, in input order. */
  duplicates: ImportBatchDuplicate[]
  /** Items beyond `limit` (or malformed entries), in input order. */
  skipped: ImportBatchSkipped[]
}

/** Value accepted by the `existing` hash index. */
export type ExistingNoteHashValue = string | readonly string[]

/**
 * Existing-note lookup: normalized hash -> note id(s). A Map, a Set of hashes,
 * or a plain object all work; keys/values are normalized the same way as item
 * hashes, and non-string entries are ignored.
 */
export type ExistingNoteHashes =
  | ReadonlyMap<string, ExistingNoteHashValue>
  | ReadonlySet<string>
  | Readonly<Record<string, ExistingNoteHashValue | undefined>>

export interface ImportBatchOptions {
  /** Hashes that already exist in the library (see ExistingNoteHashes). */
  existing?: ExistingNoteHashes
  /** Maximum number of items to accept; the rest go to `skipped`. */
  limit?: number
}

/**
 * Normalize a content/source hash: trim surrounding whitespace and lowercase.
 * Non-strings normalize to ''. Empty hashes are treated as "unknown content"
 * and never participate in dedup.
 */
export function normalizeSourceHash(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/**
 * sha256 hex of raw bytes (or a string's UTF-8 bytes). Does not read files;
 * the caller supplies the bytes it already loaded.
 */
export function fingerprintBytes(bytes: Uint8Array | ArrayBuffer | string): string {
  const hash = createHash('sha256')
  if (typeof bytes === 'string') {
    hash.update(bytes, 'utf8')
  } else if (bytes instanceof ArrayBuffer) {
    hash.update(new Uint8Array(bytes))
  } else {
    hash.update(bytes)
  }
  return hash.digest('hex')
}

function normalizeExisting(existing: ExistingNoteHashes | undefined): Map<string, string[]> {
  const map = new Map<string, string[]>()
  if (!existing || typeof existing !== 'object') return map

  const add = (rawHash: unknown, rawIds: unknown): void => {
    const hash = normalizeSourceHash(rawHash)
    if (hash.length === 0) return
    const ids: string[] = []
    if (typeof rawIds === 'string') {
      if (rawIds.length > 0) ids.push(rawIds)
    } else if (Array.isArray(rawIds)) {
      for (const id of rawIds) {
        if (typeof id === 'string' && id.length > 0) ids.push(id)
      }
    }
    let list = map.get(hash)
    if (!list) {
      list = []
      map.set(hash, list)
    }
    for (const id of ids) if (!list.includes(id)) list.push(id)
  }

  if (existing instanceof Set) {
    for (const rawHash of existing) add(rawHash, undefined)
  } else if (existing instanceof Map) {
    for (const [rawHash, rawIds] of existing) add(rawHash, rawIds)
  } else {
    for (const [rawHash, rawIds] of Object.entries(existing)) add(rawHash, rawIds)
  }
  return map
}

function itemLabel(item: ImportBatchItem, index: number, normalizedHash: string): string {
  if (typeof item.path === 'string' && item.path.length > 0) return item.path
  if (typeof item.title === 'string' && item.title.length > 0) return item.title
  return normalizedHash.length > 0 ? normalizedHash : `#${index}`
}

/**
 * Plan a batch import without touching any I/O.
 *
 * Rules, in order:
 * 1. Hash is normalized (trim + lowercase). Items with an empty/unknown hash
 *    are accepted as-is: they cannot be proven duplicates, and two empty
 *    hashes never match each other.
 * 2. A hash present in `existing` is an `existing` duplicate and carries the
 *    existing note id(s). This wins over the in-batch check.
 * 3. Otherwise the first occurrence of a hash is accepted; later ones are
 *    `in-batch` duplicates pointing at the first accepted item.
 * 4. If `limit` is set, accepted items are capped and further unique items go
 *    to `skipped` with reason `limit`.
 *
 * The input array and its items are never mutated. Output order is stable:
 * `accepted`, `duplicates` and `skipped` each preserve input order.
 */
export function planImportBatch(
  items: readonly ImportBatchItem[],
  options: ImportBatchOptions = {}
): ImportBatchPlan {
  const accepted: ImportBatchItem[] = []
  const duplicates: ImportBatchDuplicate[] = []
  const skipped: ImportBatchSkipped[] = []
  const existing = normalizeExisting(options?.existing)
  const limit =
    typeof options?.limit === 'number' && Number.isFinite(options.limit)
      ? Math.max(0, Math.trunc(options.limit))
      : Number.POSITIVE_INFINITY
  const firstByHash = new Map<string, { index: number; label: string }>()
  const list = Array.isArray(items) ? items : []

  for (let index = 0; index < list.length; index++) {
    const item = list[index]
    if (!item || typeof item !== 'object') {
      skipped.push({ item: item as ImportBatchItem, index, reason: 'invalid' })
      continue
    }
    const hash = normalizeSourceHash(item.sourceHash)
    const label = itemLabel(item, index, hash)

    if (hash.length === 0) {
      if (accepted.length < limit) accepted.push(item)
      else skipped.push({ item, index, reason: 'limit' })
      continue
    }

    const existingIds = existing.get(hash)
    if (existingIds !== undefined) {
      duplicates.push({
        item,
        index,
        reason: 'existing',
        duplicateOf: existingIds[0] ?? hash,
        duplicateOfIndex: -1,
        ...(existingIds.length > 0
          ? { existingNoteId: existingIds[0], existingNoteIds: [...existingIds] }
          : {})
      })
      continue
    }

    const first = firstByHash.get(hash)
    if (first) {
      duplicates.push({
        item,
        index,
        reason: 'in-batch',
        duplicateOf: first.label,
        duplicateOfIndex: first.index
      })
      continue
    }

    if (accepted.length >= limit) {
      skipped.push({ item, index, reason: 'limit' })
      continue
    }

    accepted.push(item)
    firstByHash.set(hash, { index, label })
  }

  return { accepted, duplicates, skipped }
}
