import {
  newBlockId,
  newId,
  newNoteId,
  newRelationId,
  newSourceId
} from './ids'
import {
  createNoteManifest,
  type Block,
  type KnowledgePointRef,
  type NoteMetadata,
  type NotePackageData,
  type RelationRecord,
  type SourceRecord
} from './types'

/**
 * 一篇笔记按标题拆分后的一个小节。这里只做纯数据规划，不写文件、不改索引。
 * UI 可以用它预览；真正落盘时再由 LibraryService 生成新的 noteId 并写入。
 */
export interface NoteSplitSection {
  title: string
  blocks: Block[]
}

export interface SplitNoteOptions {
  /** 要拆出的小节下标（从 0 开始）。不传则拆出全部小节。 */
  indexes?: number[]
  /** 指定按哪一级标题拆分；不传时自动选择最外层正文标题级别。 */
  level?: number
}

export interface MergeNoteResult {
  note: NotePackageData
  warnings: string[]
}

function headingText(block: Block): string {
  const text = (block.data.text ?? '').trim().replace(/\s+/g, ' ')
  return text || '未命名小节'
}

function isTitleHeading(block: Block, noteTitle: string): boolean {
  if (block.type !== 'heading') return false
  return headingText(block).toLowerCase() === noteTitle.trim().toLowerCase()
}

function headingLevel(block: Block): number {
  const level = Number(block.data.level)
  return Number.isFinite(level) && level > 0 ? level : 1
}

/**
 * 以同级标题块作为分节边界。最前面的整篇标题（标题文本相同，或它比后续
 * 标题级别更靠上）会跳过；其他更深层标题留在所属小节内部，保证“一、…”
 * 这类父小节不会被拆成只有标题、没有正文的空笔记。
 */
export function planNoteSplit(pkg: NotePackageData, level?: number): NoteSplitSection[] {
  const blocks = pkg.blocks
  const headings: Array<{ index: number; level: number }> = []
  for (let i = 0; i < blocks.length; i += 1) {
    if (blocks[i].type === 'heading') headings.push({ index: i, level: headingLevel(blocks[i]) })
  }
  if (headings.length === 0) return []

  let candidates = headings
  const first = headings[0]
  if (first.index === 0 && headings.length > 1) {
    const restMinLevel = Math.min(...headings.slice(1).map((item) => item.level))
    if (isTitleHeading(blocks[0], pkg.manifest.title) || first.level < restMinLevel) {
      candidates = headings.slice(1)
    }
  } else if (first.index === 0 && isTitleHeading(blocks[0], pkg.manifest.title)) {
    candidates = []
  }
  if (candidates.length === 0) return []

  const splitLevel = level ?? Math.min(...candidates.map((item) => item.level))
  const starts = candidates
    .filter((item) => item.level === splitLevel)
    .map((item) => item.index)
  if (starts.length === 0) return []

  const sections: NoteSplitSection[] = starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : blocks.length
    return { title: headingText(blocks[start]), blocks: blocks.slice(start, end) }
  })
  // 第一个小节标题之前的前言、整篇标题块归入第一节，避免丢内容。
  if (starts[0] > 0) {
    sections[0] = {
      ...sections[0],
      blocks: [...blocks.slice(0, starts[0]), ...sections[0].blocks]
    }
  }
  return sections
}

function referenceSets(blocks: Block[]): {
  sourceIds: Set<string>
  assetPaths: Set<string>
} {
  const sourceIds = new Set<string>()
  const assetPaths = new Set<string>()
  for (const block of blocks) {
    for (const ref of block.sourceRefs) sourceIds.add(ref.sourceId)
    if (block.data.assetPath) assetPaths.add(block.data.assetPath)
    if (block.data.svgPath) assetPaths.add(block.data.svgPath)
  }
  return { sourceIds, assetPaths }
}

function matchingKnowledgePoints(
  metadata: NoteMetadata,
  title: string
): KnowledgePointRef[] {
  const wanted = title.trim().toLowerCase()
  const matched = metadata.knowledgePoints.filter((kp) => {
    if (kp.name.trim().toLowerCase() === wanted) return true
    return (kp.paths ?? []).some((path) => {
      const parts = path.split('/').map((part) => part.trim().toLowerCase())
      return parts.includes(wanted) || parts[parts.length - 1] === wanted
    })
  })
  if (matched.length > 0) return matched
  const parent = metadata.primarySubject?.trim()
  return [
    {
      id: newId('kp'),
      name: title,
      ...(parent ? { paths: [`${parent} / ${title}`] } : {})
    }
  ]
}

function newSplitPackage(
  original: NotePackageData,
  section: NoteSplitSection
): NotePackageData {
  const now = new Date().toISOString()
  const metadata: NoteMetadata = {
    ...original.manifest.metadata,
    knowledgePoints: matchingKnowledgePoints(original.manifest.metadata, section.title),
    status: 'needs_review',
    locked: undefined,
    review: undefined
  }
  delete metadata.locked
  delete metadata.review

  const noteId = newNoteId()
  const blockMap = new Map<string, string>()
  const blocks = section.blocks.map((block) => {
    const id = newBlockId()
    blockMap.set(block.id, id)
    return { ...block, id, derivedFrom: block.id }
  })
  const manifest = createNoteManifest(noteId, section.title, metadata, now)
  manifest.summary = `拆自《${original.manifest.title}》的“${section.title}”小节。`
  manifest.language = original.manifest.language

  const { sourceIds, assetPaths } = referenceSets(blocks)
  const sources = original.sources.filter((source) => sourceIds.has(source.id))
  const assets: Record<string, Uint8Array> = {}
  for (const [path, data] of Object.entries(original.assets)) {
    if (assetPaths.has(path)) assets[path] = data
  }
  const snapshots: Record<string, string> = {}
  for (const source of sources) {
    if (source.snapshot && original.snapshots[source.snapshot] !== undefined) {
      snapshots[source.snapshot] = original.snapshots[source.snapshot]
    }
  }

  const originalBlockIds = new Set(section.blocks.map((block) => block.id))
  const knowledgePointIds = new Set(metadata.knowledgePoints.map((kp) => kp.id))
  const oldNoteId = original.manifest.noteId
  const relations: RelationRecord[] = original.relations
    .filter((relation) => {
      const fromIn =
        originalBlockIds.has(relation.from) ||
        knowledgePointIds.has(relation.from) ||
        relation.from === oldNoteId
      const toIn =
        originalBlockIds.has(relation.to) ||
        knowledgePointIds.has(relation.to) ||
        relation.to === oldNoteId
      return fromIn && toIn
    })
    .map((relation) => ({
      ...relation,
      id: newRelationId(),
      from: relation.from === oldNoteId ? noteId : blockMap.get(relation.from) ?? relation.from,
      to: relation.to === oldNoteId ? noteId : blockMap.get(relation.to) ?? relation.to
    }))

  return { manifest, blocks, sources, relations, assets, snapshots }
}

export function splitNotePackages(
  pkg: NotePackageData,
  options: SplitNoteOptions = {}
): NotePackageData[] {
  const sections = planNoteSplit(pkg, options.level)
  if (sections.length === 0) return []
  const indexes = options.indexes
    ? [...new Set(options.indexes)].filter((index) => index >= 0 && index < sections.length).sort((a, b) => a - b)
    : sections.map((_, index) => index)
  return indexes.map((index) => newSplitPackage(pkg, sections[index]))
}

function mergeKnowledgePoints(pkgs: NotePackageData[]): {
  points: KnowledgePointRef[]
  map: Map<string, KnowledgePointRef>
} {
  const byKey = new Map<string, KnowledgePointRef>()
  const byId = new Map<string, KnowledgePointRef>()
  const map = new Map<string, KnowledgePointRef>()
  const points: KnowledgePointRef[] = []
  for (const pkg of pkgs) {
    for (const kp of pkg.manifest.metadata.knowledgePoints) {
      const key = `${kp.name}\u0000${(kp.paths ?? []).join('\u0000')}`
      let target = byKey.get(key)
      if (!target) {
        const existing = byId.get(kp.id)
        const id = existing ? newId('kp') : kp.id
        target = { ...kp, id }
        byKey.set(key, target)
        byId.set(id, target)
        points.push(target)
      }
      map.set(`${pkg.manifest.noteId}\u0000${kp.id}`, target)
    }
  }
  return { points, map }
}

/**
 * 将多篇笔记合并为一篇新的 .not 包。原笔记不变；新笔记重新分配块、来源、资源、
 * 知识点与关系 ID，以避免跨包冲突，同时保留来源可追溯性。
 */
export function mergeNotePackages(
  pkgs: NotePackageData[],
  title?: string
): MergeNoteResult {
  if (pkgs.length < 2) throw new Error('至少选择两篇笔记才能合并')
  const warnings: string[] = []
  const now = new Date().toISOString()
  const noteId = newNoteId()
  const mergedTitle = (title ?? pkgs.map((pkg) => pkg.manifest.title).join(' + ')).trim() || '合并笔记'

  const kpInfo = mergeKnowledgePoints(pkgs)
  const metadata: NoteMetadata = {
    subjects: [...new Set(pkgs.flatMap((pkg) => pkg.manifest.metadata.subjects))],
    primarySubject: pkgs.find((pkg) => pkg.manifest.metadata.primarySubject)?.manifest.metadata.primarySubject,
    knowledgePoints: kpInfo.points,
    importance: Math.max(...pkgs.map((pkg) => pkg.manifest.metadata.importance)),
    difficulty: Math.round(
      pkgs.reduce((sum, pkg) => sum + pkg.manifest.metadata.difficulty, 0) / pkgs.length
    ),
    types: [...new Set(pkgs.flatMap((pkg) => pkg.manifest.metadata.types))],
    status: 'needs_review',
    tags: [...new Set(pkgs.flatMap((pkg) => pkg.manifest.metadata.tags))]
  }
  if (metadata.primarySubject === undefined) delete metadata.primarySubject

  const blocks: Block[] = []
  const sources: SourceRecord[] = []
  const relations: RelationRecord[] = []
  const assets: Record<string, Uint8Array> = {}
  const snapshots: Record<string, string> = {}

  const blockMap = new Map<string, string>()
  const sourceMap = new Map<string, string>()
  const usedSourceIds = new Map<string, SourceRecord>()
  const usedAssetPaths = new Set<string>()
  const usedSnapshotPaths = new Set<string>()

  // 先为所有块分配新 ID，再统一改 derivedFrom/sourceRefs。
  const prepared = pkgs.map((pkg, pkgIndex) => {
    const localBlockMap = new Map<string, string>()
    const localSourceMap = new Map<string, string>()
    const localBlocks = pkg.blocks.map((block) => {
      const id = newBlockId()
      localBlockMap.set(block.id, id)
      return { block, id, pkgIndex }
    })
    for (const source of pkg.sources) {
      const existing = usedSourceIds.get(source.id)
      const sameSource =
        existing &&
        existing.kind === source.kind &&
        existing.uri === source.uri &&
        existing.contentHash === source.contentHash
      let id: string
      if (existing && sameSource) {
        id = existing.id
      } else if (!existing || sameSource) {
        id = source.id
      } else {
        id = newSourceId()
        warnings.push(`来源 ID 冲突，已重新编号：${source.id}`)
      }
      usedSourceIds.set(id, { ...source, id })
      localSourceMap.set(source.id, id)
      sourceMap.set(`${pkg.manifest.noteId}\u0000${source.id}`, id)
    }
    return { pkg, pkgIndex, localBlocks, localBlockMap, localSourceMap }
  })

  for (const item of prepared) {
    const { pkg, pkgIndex, localBlocks, localBlockMap, localSourceMap } = item
    for (const entry of localBlocks) {
      blockMap.set(`${pkg.manifest.noteId}\u0000${entry.block.id}`, entry.id)
    }
    for (const { block, id } of localBlocks) {
      const data = { ...block.data }
      const rewrite = (path: string | undefined): string | undefined => {
        if (!path) return path
        if (!path.startsWith('assets/')) return path
        const mapped = `assets/merged/${pkgIndex}/${path.slice('assets/'.length)}`
        const originalAsset = pkg.assets[path]
        if (originalAsset) assets[mapped] = originalAsset
        usedAssetPaths.add(mapped)
        return mapped
      }
      data.assetPath = rewrite(data.assetPath)
      data.svgPath = rewrite(data.svgPath)
      const sourceRefs = block.sourceRefs.map((ref) => ({
        ...ref,
        sourceId: localSourceMap.get(ref.sourceId) ?? ref.sourceId
      }))
      blocks.push({
        ...block,
        id,
        data,
        sourceRefs,
        derivedFrom: block.derivedFrom
          ? localBlockMap.get(block.derivedFrom) ?? block.derivedFrom
          : undefined
      })
    }
    for (const source of pkg.sources) {
      const id = localSourceMap.get(source.id) ?? source.id
      const copied: SourceRecord = { ...source, id }
      if (source.snapshot) {
        const sourceSnapshot = pkg.snapshots[source.snapshot]
        const newSnapshot = sourceSnapshot !== undefined
          ? `snapshots/merged/${pkgIndex}/${source.snapshot.slice('snapshots/'.length)}`
          : source.snapshot
        if (sourceSnapshot !== undefined) {
          snapshots[newSnapshot] = sourceSnapshot
          usedSnapshotPaths.add(newSnapshot)
        }
        copied.snapshot = newSnapshot
      }
      // 相同来源只保留一条，但块引用仍指向同一 ID。
      if (!sources.some((existing) => existing.id === id)) sources.push(copied)
    }
  }

  for (const pkg of pkgs) {
    for (const relation of pkg.relations) {
      const from = relation.from === pkg.manifest.noteId
        ? noteId
        : blockMap.get(`${pkg.manifest.noteId}\u0000${relation.from}`) ??
          kpInfo.map.get(`${pkg.manifest.noteId}\u0000${relation.from}`)?.id ??
          relation.from
      const to = relation.to === pkg.manifest.noteId
        ? noteId
        : blockMap.get(`${pkg.manifest.noteId}\u0000${relation.to}`) ??
          kpInfo.map.get(`${pkg.manifest.noteId}\u0000${relation.to}`)?.id ??
          relation.to
      relations.push({ ...relation, id: newRelationId(), from, to })
    }
  }

  const manifest = createNoteManifest(noteId, mergedTitle, metadata, now)
  manifest.summary = `合并自 ${pkgs.length} 篇笔记：${pkgs.map((pkg) => pkg.manifest.title).join('、')}。`
  manifest.language = pkgs[0].manifest.language
  return {
    note: { manifest, blocks, sources, relations, assets, snapshots },
    warnings
  }
}
