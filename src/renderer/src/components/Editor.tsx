import { useEffect, useRef, useState } from 'react'
import type {
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  SyntheticEvent
} from 'react'
import type { Block, BlockData, BlockType, NotePackageData, SourceRef } from '../../../core/types'
import { newBlockId, newId } from '../../../core/ids'
import { knowledgePointLines, mergeKnowledgePoints } from '../../../core/knowledge'
import { BLOCK_LABELS, ORIGIN_LABELS, STATUS_LABELS, typeLabel } from '../lib'
import { Icon } from '../ui'

const HISTORY_LIMIT = 50
const TYPING_COALESCE_MS = 900

type SplitField = 'text' | 'items' | 'rows' | 'stem'
type DropPosition = 'before' | 'after'

interface DropTarget {
  id: string
  position: DropPosition
}

interface HistoryStore {
  past: NotePackageData[]
  future: NotePackageData[]
  lastKey: string | null
  lastAt: number
}

/** Block types whose primary content is the `text` field. */
const TEXT_LIKE_TYPES: ReadonlySet<BlockType> = new Set<BlockType>([
  'paragraph',
  'heading',
  'quote',
  'callout',
  'code'
])

function linesFromItems(items: string[] | undefined): string {
  return (items ?? []).join('\n')
}

function itemsFromLines(value: string): string[] {
  return value.split('\n')
}

function rowsFromTable(rows: string[][] | undefined): string {
  return (rows ?? []).map((row) => row.join('\t')).join('\n')
}

function tableFromRows(value: string): string[][] {
  return value.split('\n').map((line) => line.split('\t'))
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/** True when the edit inserts or deletes exactly one character, i.e. ordinary typing. */
function isSingleCharEdit(previous: string, next: string): boolean {
  if (previous === next) return false
  if (Math.abs(previous.length - next.length) !== 1) return false
  const min = Math.min(previous.length, next.length)
  let index = 0
  while (index < min && previous[index] === next[index]) index += 1
  return (
    previous.slice(index) === next.slice(index + 1) ||
    next.slice(index) === previous.slice(index + 1)
  )
}

function rowHasContent(row: string[]): boolean {
  return row.some((cell) => cell.trim().length > 0)
}

function joinText(left: string | undefined, right: string | undefined): string {
  const a = left ?? ''
  const b = right ?? ''
  if (!a) return b
  if (!b) return a
  return `${a}\n${b}`
}

function splitFieldFor(type: BlockType): SplitField | null {
  switch (type) {
    case 'paragraph':
    case 'heading':
    case 'quote':
    case 'callout':
    case 'code':
      return 'text'
    case 'question':
      return 'stem'
    case 'list':
      return 'items'
    case 'table':
      return 'rows'
    default:
      return null
  }
}

/** Whether any split could succeed; the exact caret position may still make a click a no-op. */
function canSplitBlock(block: Block): boolean {
  const field = splitFieldFor(block.type)
  if (!field) return false
  switch (field) {
    case 'text':
      return (block.data.text ?? '').replace(/\s+/g, '').length >= 2
    case 'stem':
      return (block.data.stem ?? block.data.text ?? '').replace(/\s+/g, '').length >= 2
    case 'items':
      return (block.data.items ?? []).filter((item) => item.trim().length > 0).length >= 2
    case 'rows':
      return (block.data.rows ?? []).filter(rowHasContent).length >= 2
  }
}

function clampPosition(text: string, position: number): number {
  if (!Number.isFinite(position)) return 0
  return Math.max(0, Math.min(text.length, Math.floor(position)))
}

function pickTextSplit(text: string, caret: number | undefined): number | null {
  if (text.trim().length === 0) return null
  const position = caret === undefined ? Math.floor(text.length / 2) : clampPosition(text, caret)
  if (position <= 0 || position >= text.length) return null
  if (text.slice(0, position).trim().length === 0) return null
  if (text.slice(position).trim().length === 0) return null
  return position
}

function countNewlines(text: string): number {
  let count = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1
  }
  return count
}

/**
 * Split an item/row list at the line under the caret. A caret at the start of a
 * line starts the second block with that line; a caret elsewhere ends the
 * first block after the caret line. Without a caret, split at the midpoint.
 */
function pickLineSplit(value: string, count: number, caret: number | undefined): number | null {
  if (count < 2) return null
  if (caret === undefined) {
    const middle = Math.floor(count / 2)
    return middle >= 1 && middle < count ? middle : null
  }
  const position = clampPosition(value, caret)
  const before = value.slice(0, position)
  if (before.length === 0) return null
  const newlines = countNewlines(before)
  const splitAt = before.endsWith('\n') ? newlines : newlines + 1
  return splitAt >= 1 && splitAt < count ? splitAt : null
}

function splitBlockData(block: Block, caret: number | undefined): [BlockData, BlockData] | null {
  const data = block.data
  switch (block.type) {
    case 'paragraph':
    case 'heading':
    case 'quote':
    case 'callout':
    case 'code': {
      const text = data.text ?? ''
      const position = pickTextSplit(text, caret)
      if (position === null) return null
      return [
        { ...data, text: text.slice(0, position) },
        { ...data, text: text.slice(position) }
      ]
    }
    case 'question': {
      const stem = data.stem ?? data.text ?? ''
      const position = pickTextSplit(stem, caret)
      if (position === null) return null
      return [
        { ...data, stem: stem.slice(0, position) },
        { ...data, stem: stem.slice(position) }
      ]
    }
    case 'list': {
      const items = data.items ?? []
      const position = pickLineSplit(linesFromItems(items), items.length, caret)
      if (position === null) return null
      const before = items.slice(0, position)
      const after = items.slice(position)
      if (!before.some((item) => item.trim().length > 0)) return null
      if (!after.some((item) => item.trim().length > 0)) return null
      return [
        { ...data, items: before },
        { ...data, items: after }
      ]
    }
    case 'table': {
      const rows = data.rows ?? []
      const position = pickLineSplit(rowsFromTable(rows), rows.length, caret)
      if (position === null) return null
      const before = rows.slice(0, position)
      const after = rows.slice(position)
      if (!before.some(rowHasContent)) return null
      if (!after.some(rowHasContent)) return null
      return [
        { ...data, rows: before },
        { ...data, rows: after }
      ]
    }
    default:
      return null
  }
}

function canMergeBlocks(current: Block, next: Block): boolean {
  if (current.type === 'list' && next.type === 'list') return true
  if (current.type === 'table' && next.type === 'table') return true
  if (current.type === 'question' && next.type === 'question') return true
  return TEXT_LIKE_TYPES.has(current.type) && TEXT_LIKE_TYPES.has(next.type)
}

function mergeBlockData(current: Block, next: Block): BlockData | null {
  if (current.type === 'list' && next.type === 'list') {
    return {
      ...current.data,
      items: [...(current.data.items ?? []), ...(next.data.items ?? [])]
    }
  }
  if (current.type === 'table' && next.type === 'table') {
    return {
      ...current.data,
      rows: [...(current.data.rows ?? []), ...(next.data.rows ?? [])]
    }
  }
  if (current.type === 'question' && next.type === 'question') {
    const left = current.data.stem ?? current.data.text ?? ''
    const right = next.data.stem ?? next.data.text ?? ''
    return { ...current.data, stem: joinText(left, right) }
  }
  if (TEXT_LIKE_TYPES.has(current.type) && TEXT_LIKE_TYPES.has(next.type)) {
    return { ...current.data, text: joinText(current.data.text, next.data.text) }
  }
  return null
}

function mergeSourceRefs(left: SourceRef[], right: SourceRef[]): SourceRef[] {
  const merged: SourceRef[] = []
  const seen = new Set<string>()
  for (const ref of [...left, ...right]) {
    const key = [
      ref.sourceId,
      ref.page ?? '',
      ref.start ?? '',
      ref.end ?? '',
      ref.timeStart ?? '',
      ref.timeEnd ?? '',
      ref.quote ?? ''
    ].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(ref)
  }
  return merged
}

/**
 * Undo/redo restores only the fields the editor can change, layered over the
 * latest package so active saves, sources and assets are never rolled back.
 */
function applyEditableSnapshot(latest: NotePackageData, snapshot: NotePackageData): NotePackageData {
  return {
    ...latest,
    manifest: {
      ...latest.manifest,
      title: snapshot.manifest.title,
      summary: snapshot.manifest.summary,
      metadata: snapshot.manifest.metadata
    },
    blocks: snapshot.blocks
  }
}

function editableContentKey(pkg: NotePackageData): string {
  return JSON.stringify({
    title: pkg.manifest.title,
    summary: pkg.manifest.summary ?? '',
    metadata: pkg.manifest.metadata,
    blocks: pkg.blocks
  })
}

function caretKey(blockId: string, field: SplitField): string {
  return `${blockId}:${field}`
}

function blockFieldKey(blockId: string, field: string): string {
  return `block:${blockId}:${field}`
}

function DragHandleIcon() {
  return (
    <svg width="14" height="18" viewBox="0 0 14 18" aria-hidden="true" focusable="false">
      <g fill="currentColor">
        <circle cx="4" cy="4" r="1.4" />
        <circle cx="10" cy="4" r="1.4" />
        <circle cx="4" cy="9" r="1.4" />
        <circle cx="10" cy="9" r="1.4" />
        <circle cx="4" cy="14" r="1.4" />
        <circle cx="10" cy="14" r="1.4" />
      </g>
    </svg>
  )
}

export function Editor({
  pkg,
  onChange,
  onCancel,
  onSave,
  busy,
  locked = false,
  onShowHistory
}: {
  pkg: NotePackageData
  onChange: (pkg: NotePackageData) => void
  onCancel: () => void
  onSave: () => void
  busy: boolean
  locked?: boolean
  onShowHistory?: () => void
}) {
  const [tagsText, setTagsText] = useState(pkg.manifest.metadata.tags.join('，'))
  const [subjectsText, setSubjectsText] = useState(pkg.manifest.metadata.subjects.join('，'))
  const [knowledgePointsText, setKnowledgePointsText] = useState(
    knowledgePointLines(pkg.manifest.metadata.knowledgePoints).join('\n')
  )

  // Always read the freshest controlled value, even when several edits arrive
  // before the parent has re-rendered.
  const latestPkgRef = useRef(pkg)
  latestPkgRef.current = pkg

  const historyRef = useRef<HistoryStore>({ past: [], future: [], lastKey: null, lastAt: 0 })
  const [historyCounts, setHistoryCounts] = useState({ undo: 0, redo: 0 })
  const caretRef = useRef<Map<string, number>>(new Map())
  const rootRef = useRef<HTMLDivElement | null>(null)
  const dragIdRef = useRef<string | null>(null)
  const dropTargetRef = useRef<DropTarget | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)
  const noteIdRef = useRef(pkg.manifest.noteId)

  const syncStagedFields = (source: NotePackageData) => {
    setTagsText(source.manifest.metadata.tags.join('，'))
    setSubjectsText(source.manifest.metadata.subjects.join('，'))
    setKnowledgePointsText(knowledgePointLines(source.manifest.metadata.knowledgePoints).join('\n'))
  }

  const resetInteraction = () => {
    historyRef.current = { past: [], future: [], lastKey: null, lastAt: 0 }
    setHistoryCounts({ undo: 0, redo: 0 })
    caretRef.current.clear()
    dragIdRef.current = null
    dropTargetRef.current = null
    setDraggingId(null)
    setDropTarget(null)
  }

  useEffect(() => {
    if (noteIdRef.current === pkg.manifest.noteId) return
    noteIdRef.current = pkg.manifest.noteId
    syncStagedFields(pkg)
    resetInteraction()
    // Only a different note resets local history; edits to the current note keep it.
  }, [pkg.manifest.noteId])

  const syncHistoryCounts = () => {
    const history = historyRef.current
    setHistoryCounts({ undo: history.past.length, redo: history.future.length })
  }

  /**
   * Central write path. Returns false when nothing changed, so structural
   * actions can avoid clearing cursor tracking they did not affect.
   */
  const mutate = (
    producer: (current: NotePackageData) => NotePackageData | null,
    coalesceKey?: string
  ): boolean => {
    if (locked) return false
    const current = latestPkgRef.current
    const next = producer(current)
    if (!next || next === current) return false

    const history = historyRef.current
    const now = Date.now()
    const coalesce =
      coalesceKey !== undefined &&
      history.past.length > 0 &&
      history.lastKey === coalesceKey &&
      now - history.lastAt <= TYPING_COALESCE_MS
    if (!coalesce) {
      history.past.push(current)
      if (history.past.length > HISTORY_LIMIT) {
        history.past.splice(0, history.past.length - HISTORY_LIMIT)
      }
    }
    history.future = []
    history.lastKey = coalesceKey ?? null
    history.lastAt = coalesceKey === undefined ? 0 : now

    latestPkgRef.current = next
    onChange(next)
    syncHistoryCounts()
    return true
  }

  const undo = () => {
    if (locked || busy) return
    const history = historyRef.current
    const snapshot = history.past.pop()
    if (!snapshot) return
    const current = latestPkgRef.current
    history.future.push(current)
    if (history.future.length > HISTORY_LIMIT) {
      history.future.splice(0, history.future.length - HISTORY_LIMIT)
    }
    history.lastKey = null
    history.lastAt = 0

    const next = applyEditableSnapshot(current, snapshot)
    if (editableContentKey(next) !== editableContentKey(current)) {
      latestPkgRef.current = next
      onChange(next)
      syncStagedFields(next)
    }
    caretRef.current.clear()
    syncHistoryCounts()
  }

  const redo = () => {
    if (locked || busy) return
    const history = historyRef.current
    const snapshot = history.future.pop()
    if (!snapshot) return
    const current = latestPkgRef.current
    history.past.push(current)
    if (history.past.length > HISTORY_LIMIT) {
      history.past.splice(0, history.past.length - HISTORY_LIMIT)
    }
    history.lastKey = null
    history.lastAt = 0

    const next = applyEditableSnapshot(current, snapshot)
    if (editableContentKey(next) !== editableContentKey(current)) {
      latestPkgRef.current = next
      onChange(next)
      syncStagedFields(next)
    }
    caretRef.current.clear()
    syncHistoryCounts()
  }

  // Only ordinary one-character typing coalesces; pastes and multi-character
  // replacements stay separate undo steps.
  const typingKey = (key: string, previous: string, next: string): string | undefined =>
    isSingleCharEdit(previous, next) ? key : undefined

  const updateManifest = (patch: Partial<NotePackageData['manifest']>, coalesceKey?: string) => {
    mutate((current) => ({
      ...current,
      manifest: { ...current.manifest, ...patch }
    }), coalesceKey)
  }

  const updateMetadata = (
    patch: Partial<NotePackageData['manifest']['metadata']>,
    coalesceKey?: string
  ) => {
    mutate((current) => ({
      ...current,
      manifest: {
        ...current.manifest,
        metadata: { ...current.manifest.metadata, ...patch }
      }
    }), coalesceKey)
  }

  const updateBlock = (id: string, patch: Partial<Block>, data?: BlockData, coalesceKey?: string) => {
    mutate((current) => ({
      ...current,
      blocks: current.blocks.map((block) =>
        block.id === id
          ? {
              ...block,
              ...patch,
              ...(data ? { data: { ...block.data, ...data } } : {}),
              origin: 'user_edit',
              status: 'accepted'
            }
          : block
      )
    }), coalesceKey)
  }

  const removeBlock = (id: string) => {
    if (locked) return
    if (!window.confirm('确定从这篇笔记中删除这个块？删除后仍可通过“取消”放弃本次修改。')) return
    const changed = mutate((current) =>
      current.blocks.some((block) => block.id === id)
        ? { ...current, blocks: current.blocks.filter((block) => block.id !== id) }
        : current
    )
    if (changed) {
      for (const key of Array.from(caretRef.current.keys())) {
        if (key.startsWith(`${id}:`)) caretRef.current.delete(key)
      }
    }
  }

  const addParagraph = () => {
    const block: Block = {
      id: newBlockId(),
      type: 'paragraph',
      version: 1,
      data: { text: '' },
      sourceRefs: [],
      origin: 'user_edit',
      status: 'accepted'
    }
    mutate((current) => ({ ...current, blocks: [...current.blocks, block] }))
  }

  const splitBlock = (blockId: string) => {
    const changed = mutate((current) => {
      const index = current.blocks.findIndex((block) => block.id === blockId)
      if (index < 0) return current
      const block = current.blocks[index]
      const field = splitFieldFor(block.type)
      if (!field) return current
      const caret = caretRef.current.get(caretKey(blockId, field))
      const parts = splitBlockData(block, caret)
      if (!parts) return current
      const [firstData, secondData] = parts
      const first: Block = {
        ...block,
        data: firstData,
        origin: 'user_edit',
        status: 'accepted'
      }
      const second: Block = {
        id: newBlockId(),
        type: block.type,
        version: 1,
        data: secondData,
        sourceRefs: [...block.sourceRefs],
        origin: 'user_edit',
        status: 'accepted'
      }
      const blocks = [...current.blocks]
      blocks.splice(index, 1, first, second)
      return { ...current, blocks }
    })
    if (changed) caretRef.current.clear()
  }

  const mergeBlockWithNext = (blockId: string) => {
    const changed = mutate((current) => {
      const index = current.blocks.findIndex((block) => block.id === blockId)
      if (index < 0 || index + 1 >= current.blocks.length) return current
      const block = current.blocks[index]
      const nextBlock = current.blocks[index + 1]
      if (!canMergeBlocks(block, nextBlock)) return current
      const data = mergeBlockData(block, nextBlock)
      if (!data) return current
      const merged: Block = {
        ...block,
        data,
        sourceRefs: mergeSourceRefs(block.sourceRefs, nextBlock.sourceRefs),
        origin: 'user_edit',
        status: 'accepted'
      }
      const blocks = [...current.blocks]
      blocks.splice(index, 2, merged)
      return { ...current, blocks }
    })
    if (changed) caretRef.current.clear()
  }

  const moveBlock = (dragId: string, targetId: string, position: DropPosition) => {
    if (dragId === targetId) return
    mutate((current) => {
      const fromIndex = current.blocks.findIndex((block) => block.id === dragId)
      if (fromIndex < 0) return current
      if (!current.blocks.some((block) => block.id === targetId)) return current
      const remaining = current.blocks.filter((block) => block.id !== dragId)
      const targetAfter = remaining.findIndex((block) => block.id === targetId)
      if (targetAfter < 0) return current
      const insertAt = position === 'before' ? targetAfter : targetAfter + 1
      remaining.splice(insertAt, 0, current.blocks[fromIndex])
      if (remaining.every((block, index) => block === current.blocks[index])) return current
      return { ...current, blocks: remaining }
    })
  }

  const moveBlockBy = (blockId: string, delta: -1 | 1) => {
    mutate((current) => {
      const index = current.blocks.findIndex((block) => block.id === blockId)
      const target = index + delta
      if (index < 0 || target < 0 || target >= current.blocks.length) return current
      const blocks = [...current.blocks]
      const [block] = blocks.splice(index, 1)
      blocks.splice(target, 0, block)
      return { ...current, blocks }
    })
  }

  const startDrag = (event: ReactDragEvent<HTMLElement>, blockId: string) => {
    if (locked) {
      event.preventDefault()
      return
    }
    dragIdRef.current = blockId
    dropTargetRef.current = null
    setDraggingId(blockId)
    setDropTarget(null)
    const transfer = event.dataTransfer
    if (transfer) {
      transfer.effectAllowed = 'move'
      transfer.setData('text/plain', blockId)
      const blockElement = event.currentTarget.closest('.editor-block')
      if (blockElement && typeof transfer.setDragImage === 'function') {
        transfer.setDragImage(blockElement, 24, 24)
      }
    }
  }

  const endDrag = () => {
    dragIdRef.current = null
    dropTargetRef.current = null
    setDraggingId(null)
    setDropTarget(null)
  }

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>, targetId: string) => {
    const dragId = dragIdRef.current
    if (locked || !dragId) return
    if (dragId === targetId) {
      if (dropTargetRef.current !== null) {
        dropTargetRef.current = null
        setDropTarget(null)
      }
      return
    }
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    const rect = event.currentTarget.getBoundingClientRect()
    const position: DropPosition = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    const previous = dropTargetRef.current
    if (previous && previous.id === targetId && previous.position === position) return
    const next: DropTarget = { id: targetId, position }
    dropTargetRef.current = next
    setDropTarget(next)
  }

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>, targetId: string) => {
    if (locked) {
      endDrag()
      return
    }
    const dragId =
      dragIdRef.current ?? (event.dataTransfer ? event.dataTransfer.getData('text/plain') : '')
    if (!dragId) {
      endDrag()
      return
    }
    event.preventDefault()
    let position = dropTargetRef.current?.id === targetId ? dropTargetRef.current.position : null
    if (!position) {
      const rect = event.currentTarget.getBoundingClientRect()
      position = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    }
    const draggedId = dragId
    endDrag()
    if (draggedId !== targetId) moveBlock(draggedId, targetId, position)
  }

  const handleDragHandleKeyDown = (event: ReactKeyboardEvent<HTMLSpanElement>, blockId: string) => {
    if (locked) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    moveBlockBy(blockId, event.key === 'ArrowUp' ? -1 : 1)
  }

  const rememberCaret = (blockId: string, field: SplitField, element: HTMLTextAreaElement) => {
    caretRef.current.set(caretKey(blockId, field), element.selectionStart)
  }

  const caretTracking = (blockId: string, field: SplitField) => ({
    onSelect: (event: SyntheticEvent<HTMLTextAreaElement>) =>
      rememberCaret(blockId, field, event.currentTarget),
    onKeyUp: (event: ReactKeyboardEvent<HTMLTextAreaElement>) =>
      rememberCaret(blockId, field, event.currentTarget),
    onClick: (event: ReactMouseEvent<HTMLTextAreaElement>) =>
      rememberCaret(blockId, field, event.currentTarget),
    onFocus: (event: SyntheticEvent<HTMLTextAreaElement>) =>
      rememberCaret(blockId, field, event.currentTarget)
  })

  const commitTags = () => {
    if (locked) return
    const tags = Array.from(
      new Set(tagsText.split(/[，,\n]/).map((tag) => tag.trim()).filter(Boolean))
    ).slice(0, 20)
    const existing = latestPkgRef.current.manifest.metadata.tags
    if (sameStrings(tags, existing)) return
    updateMetadata({ tags })
  }

  const commitSubjects = () => {
    if (locked) return
    const subjects = Array.from(
      new Set(subjectsText.split(/[，,\n]/).map((item) => item.trim()).filter(Boolean))
    ).slice(0, 6)
    const primarySubject = subjects[0] || undefined
    const metadata = latestPkgRef.current.manifest.metadata
    if (sameStrings(subjects, metadata.subjects) && metadata.primarySubject === primarySubject) return
    updateMetadata({ subjects, primarySubject })
  }

  const commitKnowledgePoints = () => {
    if (locked) return
    const existing = latestPkgRef.current.manifest.metadata.knowledgePoints
    const next = mergeKnowledgePoints(existing, knowledgePointsText, newId)
    const sameShape = (points: typeof existing) =>
      points.map((point) => ({ id: point.id, name: point.name, paths: point.paths }))
    if (JSON.stringify(sameShape(next)) === JSON.stringify(sameShape(existing))) return
    updateMetadata({ knowledgePoints: next })
  }

  // Editor-wide shortcuts. Text the editor writes to the package uses this
  // history (native undo would desync a controlled field), while the three
  // staged metadata fields keep native undo until they are committed on blur.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (locked || busy || event.defaultPrevented || event.isComposing) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const key = event.key.toLowerCase()
      const isZ = key === 'z' || event.code === 'KeyZ'
      const isY = key === 'y' || event.code === 'KeyY'
      const isUndo = isZ && !event.shiftKey
      const isRedo = (isY && !event.shiftKey) || (isZ && event.shiftKey)
      if (!isUndo && !isRedo) return

      const root = rootRef.current
      if (!root) return
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return

      const target = event.target instanceof Node ? event.target : null
      const active = document.activeElement
      const targetInside = target !== null && root.contains(target)
      const activeInside = active !== null && root.contains(active)
      if (!targetInside && !activeInside && active !== null && active !== document.body) return

      const stagedHost = target instanceof Element ? target.closest('[data-editor-staged]') : null
      if (stagedHost) {
        const kind = stagedHost.getAttribute('data-editor-staged')
        const metadata = latestPkgRef.current.manifest.metadata
        if (kind === 'tags' && tagsText !== metadata.tags.join('，')) return
        if (kind === 'subjects' && subjectsText !== metadata.subjects.join('，')) return
        if (
          kind === 'knowledge' &&
          knowledgePointsText !== knowledgePointLines(metadata.knowledgePoints).join('\n')
        ) {
          return
        }
      }

      if (isUndo) {
        if (historyRef.current.past.length === 0) return
        event.preventDefault()
        undo()
      } else {
        if (historyRef.current.future.length === 0) return
        event.preventDefault()
        redo()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [locked, busy, tagsText, subjectsText, knowledgePointsText, undo, redo])

  const renderFields = (block: Block) => {
    const d = block.data
    switch (block.type) {
      case 'heading':
        return (
          <>
            <div className="editor-row">
              <label className="field compact">
                <span>标题级别</span>
                <select
                  value={d.level ?? 2}
                  disabled={locked}
                  onChange={(event) => updateBlock(block.id, {}, { level: Number(event.target.value) })}
                >
                  {[1, 2, 3, 4].map((level) => <option key={level} value={level}>H{level}</option>)}
                </select>
              </label>
            </div>
            <textarea
              value={d.text ?? ''}
              rows={2}
              disabled={locked}
              {...caretTracking(block.id, 'text')}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { text: value },
                  typingKey(blockFieldKey(block.id, 'text'), d.text ?? '', value)
                )
              }}
            />
          </>
        )
      case 'paragraph':
        return (
          <textarea
            value={d.text ?? ''}
            rows={Math.min(12, Math.max(3, Math.ceil((d.text ?? '').length / 58)))}
            disabled={locked}
            {...caretTracking(block.id, 'text')}
            onChange={(event) => {
              const value = event.target.value
              updateBlock(
                block.id,
                {},
                { text: value },
                typingKey(blockFieldKey(block.id, 'text'), d.text ?? '', value)
              )
            }}
          />
        )
      case 'list':
        return (
          <>
            <label className="check-field">
              <input
                type="checkbox"
                checked={Boolean(d.ordered)}
                disabled={locked}
                onChange={(event) => updateBlock(block.id, {}, { ordered: event.target.checked })}
              />
              有序列表
            </label>
            <textarea
              value={linesFromItems(d.items)}
              rows={Math.max(3, (d.items?.length ?? 1) + 1)}
              disabled={locked}
              {...caretTracking(block.id, 'items')}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { items: itemsFromLines(value) },
                  typingKey(blockFieldKey(block.id, 'items'), linesFromItems(d.items), value)
                )
              }}
              placeholder="每行一项"
            />
          </>
        )
      case 'table':
        return (
          <>
            <span className="editor-hint">表头用制表符分隔列；每一行一条记录。</span>
            <input
              className="line-input"
              value={(d.header ?? []).join('\t')}
              disabled={locked}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { header: value.split('\t') },
                  typingKey(blockFieldKey(block.id, 'header'), (d.header ?? []).join('\t'), value)
                )
              }}
              placeholder="表头（Tab 分隔）"
            />
            <textarea
              value={rowsFromTable(d.rows)}
              rows={Math.max(3, (d.rows?.length ?? 1) + 1)}
              disabled={locked}
              {...caretTracking(block.id, 'rows')}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { rows: tableFromRows(value) },
                  typingKey(blockFieldKey(block.id, 'rows'), rowsFromTable(d.rows), value)
                )
              }}
            />
          </>
        )
      case 'formula':
        return (
          <textarea
            value={d.latex ?? d.text ?? ''}
            rows={3}
            disabled={locked}
            onChange={(event) => {
              const value = event.target.value
              updateBlock(
                block.id,
                {},
                { latex: value, text: value },
                typingKey(blockFieldKey(block.id, 'formula'), d.latex ?? d.text ?? '', value)
              )
            }}
            placeholder="LaTeX 公式"
          />
        )
      case 'code':
        return (
          <>
            <input
              className="line-input"
              value={d.language ?? ''}
              disabled={locked}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { language: value },
                  typingKey(blockFieldKey(block.id, 'language'), d.language ?? '', value)
                )
              }}
              placeholder="语言（可选）"
            />
            <textarea
              className="mono"
              value={d.text ?? ''}
              rows={Math.min(14, Math.max(4, Math.ceil((d.text ?? '').length / 70)))}
              disabled={locked}
              {...caretTracking(block.id, 'text')}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { text: value },
                  typingKey(blockFieldKey(block.id, 'text'), d.text ?? '', value)
                )
              }}
            />
          </>
        )
      case 'quote':
        return (
          <textarea
            value={d.text ?? ''}
            rows={4}
            disabled={locked}
            {...caretTracking(block.id, 'text')}
            onChange={(event) => {
              const value = event.target.value
              updateBlock(
                block.id,
                {},
                { text: value },
                typingKey(blockFieldKey(block.id, 'text'), d.text ?? '', value)
              )
            }}
          />
        )
      case 'callout':
        return (
          <>
            <input
              className="line-input"
              value={d.title ?? ''}
              disabled={locked}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { title: value },
                  typingKey(blockFieldKey(block.id, 'title'), d.title ?? '', value)
                )
              }}
              placeholder="提示标题"
            />
            <textarea
              value={d.text ?? ''}
              rows={3}
              disabled={locked}
              {...caretTracking(block.id, 'text')}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { text: value },
                  typingKey(blockFieldKey(block.id, 'text'), d.text ?? '', value)
                )
              }}
            />
          </>
        )
      case 'question':
        return (
          <>
            <textarea
              value={d.stem ?? d.text ?? ''}
              rows={3}
              disabled={locked}
              {...caretTracking(block.id, 'stem')}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { stem: value },
                  typingKey(blockFieldKey(block.id, 'stem'), d.stem ?? d.text ?? '', value)
                )
              }}
              placeholder="题干"
            />
            <span className="editor-hint">选项：每行一个</span>
            <textarea
              value={linesFromItems(d.options)}
              rows={4}
              disabled={locked}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { options: itemsFromLines(value) },
                  typingKey(blockFieldKey(block.id, 'options'), linesFromItems(d.options), value)
                )
              }}
              placeholder="选项 A&#10;选项 B&#10;选项 C"
            />
            <input
              className="line-input"
              value={d.answer ?? ''}
              disabled={locked}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { answer: value },
                  typingKey(blockFieldKey(block.id, 'answer'), d.answer ?? '', value)
                )
              }}
              placeholder="答案"
            />
            <textarea
              value={d.analysis ?? ''}
              rows={2}
              disabled={locked}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { analysis: value },
                  typingKey(blockFieldKey(block.id, 'analysis'), d.analysis ?? '', value)
                )
              }}
              placeholder="解析"
            />
          </>
        )
      case 'image':
        return (
          <>
            <input
              className="line-input"
              value={d.alt ?? ''}
              disabled={locked}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { alt: value },
                  typingKey(blockFieldKey(block.id, 'alt'), d.alt ?? '', value)
                )
              }}
              placeholder="替代文本（无障碍说明）"
            />
            <input
              className="line-input"
              value={d.caption ?? ''}
              disabled={locked}
              onChange={(event) => {
                const value = event.target.value
                updateBlock(
                  block.id,
                  {},
                  { caption: value },
                  typingKey(blockFieldKey(block.id, 'caption'), d.caption ?? '', value)
                )
              }}
              placeholder="图注（可选）"
            />
            <span className="editor-hint">图片文件保留在 .not 包内，这里只编辑说明文字。</span>
          </>
        )
      case 'divider':
        return <span className="editor-hint">分隔线不需要编辑。</span>
      default:
        return (
          <textarea
            value={d.text ?? ''}
            rows={4}
            disabled={locked}
            onChange={(event) => {
              const value = event.target.value
              updateBlock(
                block.id,
                {},
                { text: value },
                typingKey(blockFieldKey(block.id, 'text'), d.text ?? '', value)
              )
            }}
          />
        )
    }
  }

  return (
    <div className={`editor-shell${locked ? ' is-locked' : ''}`} ref={rootRef}>
      <div className={`editor-banner${locked ? ' is-locked' : ''}`}>
        <Icon name="edit" />
        <div>
          <strong>{locked ? '已锁定（只读）' : '正在编辑'}</strong>
          <span>
            {locked
              ? '只读模式：输入、排序、拆分、合并与保存均已停用，仅可取消失。'
              : '修改按块记录，保存时形成新版本；来源与原文快照不会改变。'}
          </span>
        </div>
        <div className="editor-banner-actions">
          <button
            type="button"
            className="btn ghost"
            onClick={undo}
            disabled={locked || busy || historyCounts.undo === 0}
            title="撤销（Ctrl+Z）"
            aria-keyshortcuts="Control+Z"
          >
            撤销
          </button>
          <button
            type="button"
            className="btn ghost"
            onClick={redo}
            disabled={locked || busy || historyCounts.redo === 0}
            title="重做（Ctrl+Y / Ctrl+Shift+Z）"
            aria-keyshortcuts="Control+Y Control+Shift+Z"
          >
            重做
          </button>
          {onShowHistory ? (
            <button
              type="button"
              className="btn ghost"
              onClick={onShowHistory}
              disabled={busy}
              title="查看历史版本"
            >
              历史版本
            </button>
          ) : null}
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>取消</button>
          <button
            type="button"
            className="btn primary"
            onClick={onSave}
            disabled={busy || locked}
            title={locked ? '已锁定，无法保存' : '保存修改'}
          >
            {busy ? '保存中…' : '保存修改'}
          </button>
        </div>
      </div>

      <div className="form-grid two">
        <label className="field">
          <span>标题</span>
          <input
            value={pkg.manifest.title}
            disabled={locked}
            onChange={(event) => {
              const value = event.target.value
              updateManifest(
                { title: value },
                typingKey('meta:title', latestPkgRef.current.manifest.title, value)
              )
            }}
            maxLength={500}
          />
        </label>
        <label className="field">
          <span>状态</span>
          <select
            value={pkg.manifest.metadata.status}
            disabled={locked}
            onChange={(event) => updateMetadata({ status: event.target.value as NotePackageData['manifest']['metadata']['status'] })}
          >
            {Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </div>
      <label className="field">
        <span>摘要</span>
        <textarea
          value={pkg.manifest.summary ?? ''}
          rows={2}
          disabled={locked}
          onChange={(event) => {
            const value = event.target.value
            updateManifest(
              { summary: value },
              typingKey('meta:summary', latestPkgRef.current.manifest.summary ?? '', value)
            )
          }}
          placeholder="用一两句话说明这篇笔记值得记住什么"
        />
      </label>

      <div className="form-grid three">
        <label className="field">
          <span>类型</span>
          <select
            value={pkg.manifest.metadata.types[0] ?? 'detail_note'}
            disabled={locked}
            onChange={(event) => updateMetadata({ types: [event.target.value as NotePackageData['manifest']['metadata']['types'][number]] })}
          >
            {['detail_note', 'mistake', 'knowledge_map', 'concept_card', 'summary', 'other'].map((type) => (
              <option key={type} value={type}>{typeLabel(type)}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>重要度</span>
          <select
            value={pkg.manifest.metadata.importance}
            disabled={locked}
            onChange={(event) => updateMetadata({ importance: Number(event.target.value) })}
          >
            {[1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{value}/5</option>)}
          </select>
        </label>
        <label className="field">
          <span>难度</span>
          <select
            value={pkg.manifest.metadata.difficulty}
            disabled={locked}
            onChange={(event) => updateMetadata({ difficulty: Number(event.target.value) })}
          >
            {[1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{value}/5</option>)}
          </select>
        </label>
      </div>

      <div className="form-grid two">
        <label className="field">
          <span>学科（逗号分隔）</span>
          <input
            value={subjectsText}
            disabled={locked}
            data-editor-staged="subjects"
            onChange={(event) => setSubjectsText(event.target.value)}
            onBlur={commitSubjects}
            placeholder="数学，计算机"
          />
        </label>
        <label className="field">
          <span>标签（逗号分隔）</span>
          <input
            value={tagsText}
            disabled={locked}
            data-editor-staged="tags"
            onChange={(event) => setTagsText(event.target.value)}
            onBlur={commitTags}
            placeholder="函数，复习，重点"
          />
        </label>
      </div>

      <label className="field">
        <span>知识点（一行一个；多级用 / 分隔，同一名称可写多条路径）</span>
        <textarea
          value={knowledgePointsText}
          rows={3}
          disabled={locked}
          data-editor-staged="knowledge"
          onChange={(event) => setKnowledgePointsText(event.target.value)}
          onBlur={commitKnowledgePoints}
          placeholder={'数学 / 函数 / 导数\n数学 / 单调性 / 导数\n三角函数'}
        />
      </label>

      <div className="editor-blocks">
        {pkg.blocks.map((block, index) => {
          const nextBlock = pkg.blocks[index + 1]
          const splitField = splitFieldFor(block.type)
          const splitEnabled = !locked && canSplitBlock(block)
          const mergeEnabled = !locked && nextBlock !== undefined && canMergeBlocks(block, nextBlock)
          const splitTitle = splitField === null
            ? '该类型不支持拆分'
            : !canSplitBlock(block)
              ? '内容为空，无法拆分'
              : '在当前光标位置拆分（无光标时从中间拆分）'
          const mergeTitle = nextBlock === undefined
            ? '已是最后一块，无法与下一块合并'
            : !canMergeBlocks(block, nextBlock)
              ? '下一块类型不兼容，无法合并'
              : '与下一块合并'
          const dropPosition = dropTarget !== null && dropTarget.id === block.id ? dropTarget.position : null
          const blockClass = [
            'editor-block',
            draggingId === block.id ? 'is-dragging' : '',
            dropPosition === 'before' ? 'drop-before' : '',
            dropPosition === 'after' ? 'drop-after' : ''
          ].filter(Boolean).join(' ')
          return (
            <div
              key={block.id}
              className={blockClass}
              onDragStart={(event) => {
                const target = event.target
                if (target === event.currentTarget) {
                  startDrag(event, block.id)
                  return
                }
                if (target instanceof Element && target.closest('.editor-drag-handle')) {
                  startDrag(event, block.id)
                }
              }}
              onDragOver={(event) => handleDragOver(event, block.id)}
              onDrop={(event) => handleDrop(event, block.id)}
              onDragEnd={endDrag}
            >
              <div className="editor-block-head">
                <div>
                  <span
                    className={`editor-drag-handle${locked ? ' is-disabled' : ''}`}
                    role="button"
                    tabIndex={locked ? -1 : 0}
                    draggable={!locked}
                    aria-disabled={locked || undefined}
                    aria-label={`拖动第 ${index + 1} 块调整顺序`}
                    title={locked ? '已锁定，无法调整顺序' : '拖动调整顺序（聚焦后可用 ↑/↓ 键移动）'}
                    onKeyDown={(event) => handleDragHandleKeyDown(event, block.id)}
                  >
                    <DragHandleIcon />
                  </span>
                  <span className="block-index">{String(index + 1).padStart(2, '0')}</span>
                  <span className="block-type-label">{BLOCK_LABELS[block.type] ?? block.type}</span>
                  <span className="origin-badge">{ORIGIN_LABELS[block.origin]}</span>
                </div>
                <div className="editor-block-actions">
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => splitBlock(block.id)}
                    disabled={!splitEnabled}
                    title={splitTitle}
                  >
                    拆分
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => mergeBlockWithNext(block.id)}
                    disabled={!mergeEnabled}
                    title={mergeTitle}
                  >
                    与下一块合并
                  </button>
                  <button
                    type="button"
                    className="icon-btn danger"
                    onClick={() => removeBlock(block.id)}
                    disabled={locked}
                    aria-label="删除块"
                    title={locked ? '已锁定，无法删除' : '删除块'}
                  >
                    <Icon name="trash" size={16} />
                  </button>
                </div>
              </div>
              {renderFields(block)}
            </div>
          )
        })}
      </div>

      <button type="button" className="btn dashed" onClick={addParagraph} disabled={locked}>+ 添加段落</button>
      <div className="editor-footer">
        <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>取消</button>
        <button
          type="button"
          className="btn primary"
          onClick={onSave}
          disabled={busy || locked}
          title={locked ? '已锁定，无法保存' : '保存修改'}
        >
          {busy ? '保存中…' : '保存修改'}
        </button>
      </div>
    </div>
  )
}
