/**
 * Knowledge-map projection for Zhixia.
 *
 * This module is deliberately pure: it only turns note summaries and relation
 * records into a small, renderable graph and computes a deterministic layout.
 * The renderer can draw the same input the same way on every machine, and the
 * layout can be unit-tested without Electron or SQLite.
 */

import type {
  KnowledgePointRef,
  NoteStatus,
  NoteSummary,
  RelationRecord,
  RelationType
} from './types'

export interface GraphNode {
  id: string
  kind: 'note' | 'knowledge'
  label: string
  detail?: string
  noteId?: string
  knowledgeId?: string
  subject?: string
  status?: NoteStatus
  paths?: string[]
  /** 0-based depth inside the knowledge tree; notes always sit at depth 0. */
  depth: number
  /** Parent knowledge node for a branch/leaf; roots and notes have no parent. */
  parentId?: string
  /** Immediate knowledge children. Non-empty means this node is a branch. */
  childIds: string[]
  noteIds: string[]
  noteCount: number
  weight: number
}

export interface GraphEdge {
  id: string
  from: string
  to: string
  kind: 'knowledge' | 'hierarchy' | 'relation'
  relationType?: RelationType
  origin?: RelationRecord['origin']
  confirmed?: boolean
}

export interface KnowledgeGraph {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

/** The raw data returned by the main process for the map view. */
export interface KnowledgeGraphData {
  notes: NoteSummary[]
  relations: RelationRecord[]
}

export interface KnowledgeGraphFilters {
  subject?: string
  query?: string
  onlyApproved?: boolean
}

export interface GraphLayout {
  width: number
  height: number
  positions: Record<string, { x: number; y: number }>
}

export interface GraphBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

function knowledgePath(kp: KnowledgePointRef): string {
  const path = kp.paths?.map((item) => item.trim()).find(Boolean)
  return (path ?? kp.name ?? '').trim()
}

/** Split a breadcrumb such as "数学 / 函数 / 导数" into trimmed segments. */
function knowledgeSegments(kp: KnowledgePointRef): string[] {
  return knowledgePath(kp)
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
}

function knowledgeKey(segments: string[]): string {
  return segments.map((part) => part.toLocaleLowerCase()).join('/')
}

/**
 * Keep only notes that pass the map's basic filters. Relations are filtered
 * again in buildKnowledgeGraph, so hidden notes cannot leave dangling edges.
 */
export function filterNotesForGraph(
  notes: NoteSummary[],
  filters: KnowledgeGraphFilters = {}
): NoteSummary[] {
  const subject = filters.subject?.trim()
  const query = filters.query?.trim().toLocaleLowerCase()
  return notes.filter((note) => {
    if (subject && !note.metadata.subjects.some((item) => item === subject)) return false
    if (filters.onlyApproved && note.metadata.status !== 'approved') return false
    if (!query) return true
    const haystack = [
      note.title,
      note.summary,
      ...note.metadata.tags,
      ...note.metadata.subjects,
      ...note.metadata.knowledgePoints.flatMap((kp) => [kp.name, ...(kp.paths ?? [])])
    ]
      .join('\n')
      .toLocaleLowerCase()
    return haystack.includes(query)
  })
}

/**
 * Build a note/knowledge-point graph whose knowledge points form a tree by
 * their primary breadcrumb. "数学 / 函数 / 导数" yields the three knowledge
 * nodes "数学", "数学 / 函数" and "数学 / 函数 / 导数"; notes attach only to
 * the terminal (leaf) node while parents aggregate the notes of their whole
 * subtree. A path without a slash produces a single root-level leaf.
 */
export function buildKnowledgeGraph(
  notes: NoteSummary[],
  relations: RelationRecord[] = []
): KnowledgeGraph {
  const nodes = new Map<string, GraphNode>()
  const edges: GraphEdge[] = []
  const edgeIds = new Set<string>()
  const noteIds = new Set<string>()

  const addEdge = (edge: GraphEdge) => {
    if (edgeIds.has(edge.id)) return
    edgeIds.add(edge.id)
    edges.push(edge)
  }

  const addNoteToKnowledge = (node: GraphNode, noteId: string) => {
    if (node.noteIds.includes(noteId)) return
    node.noteIds.push(noteId)
    node.noteCount = node.noteIds.length
  }

  for (const note of notes) {
    noteIds.add(note.id)
    nodes.set(`note:${note.id}`, {
      id: `note:${note.id}`,
      kind: 'note',
      label: note.title || '未命名笔记',
      noteId: note.id,
      subject: note.metadata.primarySubject ?? note.metadata.subjects[0],
      status: note.metadata.status,
      depth: 0,
      childIds: [],
      noteIds: [note.id],
      noteCount: 1,
      weight: Math.min(5, Math.max(1, note.metadata.importance))
    })
  }

  for (const note of notes) {
    const noteNodeId = `note:${note.id}`
    const seenLeaves = new Set<string>()
    const importance = Math.min(5, Math.max(1, note.metadata.importance))
    for (const kp of note.metadata.knowledgePoints) {
      const segments = knowledgeSegments(kp)
      if (segments.length === 0) continue

      const chain: GraphNode[] = []
      let parent: GraphNode | undefined
      for (let index = 0; index < segments.length; index += 1) {
        const prefix = segments.slice(0, index + 1)
        const nodeId = `knowledge:${knowledgeKey(prefix)}`
        let node = nodes.get(nodeId)
        if (!node) {
          node = {
            id: nodeId,
            kind: 'knowledge',
            label: segments[index].slice(0, 40),
            detail: prefix.join(' / '),
            paths: [prefix.join(' / ')],
            depth: index,
            parentId: parent?.id,
            childIds: [],
            noteIds: [],
            noteCount: 0,
            weight: 1
          }
          nodes.set(nodeId, node)
        }
        if (parent) {
          if (!parent.childIds.includes(nodeId)) parent.childIds.push(nodeId)
          addEdge({
            id: `hierarchy:${parent.id}->${nodeId}`,
            from: parent.id,
            to: nodeId,
            kind: 'hierarchy'
          })
        }
        chain.push(node)
        parent = node
      }

      const leaf = chain[chain.length - 1]
      if (!leaf.knowledgeId) leaf.knowledgeId = kp.id
      if (kp.paths) leaf.paths = kp.paths

      for (const node of chain) {
        addNoteToKnowledge(node, note.id)
        node.weight = Math.max(node.weight, importance)
      }

      if (!seenLeaves.has(leaf.id)) {
        seenLeaves.add(leaf.id)
        addEdge({
          id: `knowledge:${noteNodeId}->${leaf.id}`,
          from: noteNodeId,
          to: leaf.id,
          kind: 'knowledge'
        })
      }
    }
  }

  for (const relation of relations) {
    if (!noteIds.has(relation.from) || !noteIds.has(relation.to)) continue
    if (relation.from === relation.to) continue
    const id = `relation:${relation.from}|${relation.to}|${relation.type}|${relation.id}`
    if (edgeIds.has(id)) continue
    edgeIds.add(id)
    edges.push({
      id,
      from: `note:${relation.from}`,
      to: `note:${relation.to}`,
      kind: 'relation',
      relationType: relation.type,
      origin: relation.origin,
      confirmed: relation.confirmed
    })
  }

  return { nodes: [...nodes.values()], edges }
}

export function isKnowledgeBranch(node: GraphNode): boolean {
  return node.kind === 'knowledge' && node.childIds.length > 0
}

export function isKnowledgeLeaf(node: GraphNode): boolean {
  return node.kind === 'knowledge' && node.childIds.length === 0
}

/** Number of terminal knowledge points (parents/branches are excluded). */
export function countLeafKnowledge(graph: KnowledgeGraph): number {
  return graph.nodes.filter(isKnowledgeLeaf).length
}

/** Number of parent knowledge branches that own at least one child. */
export function countKnowledgeBranches(graph: KnowledgeGraph): number {
  return graph.nodes.filter(isKnowledgeBranch).length
}

function collectKnowledgeSubtree(graph: KnowledgeGraph, rootId: string): Set<string> {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  const root = byId.get(rootId)
  const ids = new Set<string>()
  if (!root || root.kind !== 'knowledge') return ids
  const stack: GraphNode[] = [root]
  while (stack.length > 0) {
    const node = stack.pop() as GraphNode
    if (ids.has(node.id)) continue
    ids.add(node.id)
    for (const childId of node.childIds) {
      const child = byId.get(childId)
      if (child && child.kind === 'knowledge' && !ids.has(child.id)) stack.push(child)
    }
  }
  return ids
}

/**
 * Return the drill-down subgraph for a knowledge node: the node itself, all of
 * its knowledge descendants, and the notes attached to those knowledge nodes.
 * Relations between two visible notes stay visible; everything else is
 * dropped. An unknown or non-knowledge focus is a no-op and returns the input.
 */
export function focusKnowledgeGraph(
  graph: KnowledgeGraph,
  focusId: string | null | undefined
): KnowledgeGraph {
  if (!focusId) return graph
  const knowledgeIds = collectKnowledgeSubtree(graph, focusId)
  if (knowledgeIds.size === 0) return graph

  const include = new Set<string>(knowledgeIds)
  const noteNodeIds = new Set<string>()
  const noteNodeByNoteId = new Map<string, string>()
  for (const node of graph.nodes) {
    if (node.kind !== 'note' || !node.noteId) continue
    noteNodeIds.add(node.id)
    noteNodeByNoteId.set(node.noteId, node.id)
  }

  for (const node of graph.nodes) {
    if (!knowledgeIds.has(node.id)) continue
    for (const noteId of node.noteIds) {
      const noteNodeId = noteNodeByNoteId.get(noteId)
      if (noteNodeId) include.add(noteNodeId)
    }
  }
  for (const edge of graph.edges) {
    if (edge.kind === 'knowledge' && knowledgeIds.has(edge.to) && noteNodeIds.has(edge.from)) {
      include.add(edge.from)
    }
  }

  return {
    nodes: graph.nodes.filter((node) => include.has(node.id)),
    edges: graph.edges.filter((edge) => include.has(edge.from) && include.has(edge.to))
  }
}

export interface GraphViewBox {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Fit a focus subgraph's bounds into the canvas. The view box keeps the
 * canvas aspect ratio, adds room for labels and never zooms in beyond
 * `minSpan`, so a single-node drill-down still shows a readable neighbourhood.
 */
export function fitGraphViewBox(
  bounds: GraphBounds,
  canvasWidth: number,
  canvasHeight: number,
  options: { padding?: number; minSpan?: number } = {}
): GraphViewBox {
  const width = Number.isFinite(canvasWidth) && canvasWidth > 0 ? canvasWidth : 1200
  const height = Number.isFinite(canvasHeight) && canvasHeight > 0 ? canvasHeight : 760
  const padding = Math.max(0, options.padding ?? 64)
  const minSpan = Math.max(1, options.minSpan ?? 280)
  const spanX = Number.isFinite(bounds.minX) && Number.isFinite(bounds.maxX) ? Math.max(0, bounds.maxX - bounds.minX) : 0
  const spanY = Number.isFinite(bounds.minY) && Number.isFinite(bounds.maxY) ? Math.max(0, bounds.maxY - bounds.minY) : 0
  let viewWidth = Math.max(minSpan, spanX + padding * 2)
  let viewHeight = Math.max(minSpan, spanY + padding * 2)
  const aspect = width / height
  if (viewWidth / viewHeight < aspect) viewWidth = viewHeight * aspect
  else viewHeight = viewWidth / aspect

  const centerX = Number.isFinite(bounds.minX) && Number.isFinite(bounds.maxX) ? (bounds.minX + bounds.maxX) / 2 : width / 2
  const centerY = Number.isFinite(bounds.minY) && Number.isFinite(bounds.maxY) ? (bounds.minY + bounds.maxY) / 2 : height / 2
  let x = centerX - viewWidth / 2
  let y = centerY - viewHeight / 2
  if (viewWidth >= width) x = (width - viewWidth) / 2
  else x = Math.min(width - viewWidth, Math.max(0, x))
  if (viewHeight >= height) y = (height - viewHeight) / 2
  else y = Math.min(height - viewHeight, Math.max(0, y))
  return { x, y, width: viewWidth, height: viewHeight }
}

function seededUnit(index: number, salt: number): number {
  const value = Math.sin((index + 1) * 12.9898 + salt * 78.233) * 43758.5453
  return value - Math.floor(value)
}

/**
 * Small deterministic force layout. It is intentionally not a full graph-layout
 * library: maps in Zhixia are read-only and normally contain tens to hundreds
 * of nodes, so a stable O(n²) simulation keeps the dependency surface empty.
 */
export function layoutKnowledgeGraph(
  graph: KnowledgeGraph,
  width = 1200,
  height = 760
): GraphLayout {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 1200
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 760
  const nodes = [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id))
  const positions: Record<string, { x: number; y: number }> = {}
  if (nodes.length === 0) return { width: safeWidth, height: safeHeight, positions }

  const count = nodes.length
  const centerX = safeWidth / 2
  const centerY = safeHeight / 2
  const noteNodes = nodes.filter((node) => node.kind === 'note')
  const knowledgeNodes = nodes.filter((node) => node.kind === 'knowledge')

  const placeRing = (list: GraphNode[], radius: number, phase: number, salt: number) => {
    list.forEach((node, index) => {
      const angle = phase + (Math.PI * 2 * index) / Math.max(1, list.length)
      const jitter = 0.82 + seededUnit(index, salt) * 0.34
      positions[node.id] = {
        x: centerX + Math.cos(angle) * radius * jitter,
        y: centerY + Math.sin(angle) * radius * jitter
      }
    })
  }

  if (noteNodes.length > 0 && knowledgeNodes.length > 0) {
    const outer = Math.min(safeWidth, safeHeight) * 0.34
    placeRing(noteNodes, outer, -Math.PI / 2, 1.1)
    const minKnowledgeDepth = Math.min(...knowledgeNodes.map((node) => node.depth ?? 0))
    const levels = new Map<number, GraphNode[]>()
    for (const node of knowledgeNodes) {
      const relativeDepth = Math.max(0, (node.depth ?? 0) - minKnowledgeDepth)
      const level = Math.min(relativeDepth, 5)
      const bucket = levels.get(level) ?? []
      bucket.push(node)
      levels.set(level, bucket)
    }
    for (const [level, bucket] of [...levels.entries()].sort((a, b) => a[0] - b[0])) {
      const radius = outer * Math.min(0.8, 0.27 + level * 0.125)
      placeRing(bucket, radius, Math.PI / 2.7 + level * 0.5, 4.7 + level)
    }
  } else {
    placeRing(nodes, Math.min(safeWidth, safeHeight) * 0.31, -Math.PI / 2, 2.3)
  }

  const indexById = new Map(nodes.map((node, index) => [node.id, index]))
  const xs = nodes.map((node) => positions[node.id].x)
  const ys = nodes.map((node) => positions[node.id].y)
  const iterations = count <= 80 ? 220 : count <= 200 ? 120 : 60
  const desiredKnowledge = 104
  const desiredRelation = 148
  const paddingX = Math.min(78, safeWidth * 0.16)
  const paddingY = Math.min(64, safeHeight * 0.16)

  for (let step = 0; step < iterations; step += 1) {
    const fx = new Float64Array(count)
    const fy = new Float64Array(count)
    const cooling = 1 - step / (iterations + 1)

    for (let i = 0; i < count; i += 1) {
      for (let j = i + 1; j < count; j += 1) {
        let dx = xs[i] - xs[j]
        let dy = ys[i] - ys[j]
        let distance = Math.hypot(dx, dy)
        if (distance < 0.01) {
          dx = seededUnit(i, 9.1) - 0.5 || 0.1
          dy = seededUnit(j, 3.7) - 0.5 || 0.1
          distance = Math.hypot(dx, dy)
        }
        const force = 9000 / (distance * distance + 90)
        const ux = dx / distance
        const uy = dy / distance
        fx[i] += ux * force
        fy[i] += uy * force
        fx[j] -= ux * force
        fy[j] -= uy * force
      }
    }

    for (const edge of graph.edges) {
      const from = indexById.get(edge.from)
      const to = indexById.get(edge.to)
      if (from === undefined || to === undefined) continue
      const dx = xs[to] - xs[from]
      const dy = ys[to] - ys[from]
      const distance = Math.max(1, Math.hypot(dx, dy))
      const target =
        edge.kind === 'hierarchy' ? 92 : edge.kind === 'knowledge' ? desiredKnowledge : desiredRelation
      const force = (distance - target) * 0.018
      const ux = dx / distance
      const uy = dy / distance
      fx[from] += ux * force
      fy[from] += uy * force
      fx[to] -= ux * force
      fy[to] -= uy * force
    }

    for (let i = 0; i < count; i += 1) {
      fx[i] += (centerX - xs[i]) * 0.006
      fy[i] += (centerY - ys[i]) * 0.006
      const stepX = Math.max(-24, Math.min(24, fx[i] * cooling))
      const stepY = Math.max(-24, Math.min(24, fy[i] * cooling))
      xs[i] = Math.min(safeWidth - paddingX, Math.max(paddingX, xs[i] + stepX))
      ys[i] = Math.min(safeHeight - paddingY, Math.max(paddingY, ys[i] + stepY))
    }
  }

  nodes.forEach((node, index) => {
    positions[node.id] = {
      x: Math.round(xs[index] * 10) / 10,
      y: Math.round(ys[index] * 10) / 10
    }
  })
  return { width: safeWidth, height: safeHeight, positions }
}

/** Convenience for tests / debugging; all returned bounds are real numbers. */
export function graphBounds(layout: GraphLayout): GraphBounds {
  const points = Object.values(layout.positions)
  if (points.length === 0) return { minX: 0, maxX: 0, minY: 0, maxY: 0 }
  return points.reduce(
    (bounds, point) => ({
      minX: Math.min(bounds.minX, point.x),
      maxX: Math.max(bounds.maxX, point.x),
      minY: Math.min(bounds.minY, point.y),
      maxY: Math.max(bounds.maxY, point.y)
    }),
    { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }
  )
}
