import { describe, expect, it } from 'vitest'
import {
  buildKnowledgeGraph,
  countKnowledgeBranches,
  countLeafKnowledge,
  filterNotesForGraph,
  fitGraphViewBox,
  focusKnowledgeGraph,
  graphBounds,
  layoutKnowledgeGraph,
  type KnowledgeGraph
} from '../src/core/graph'
import { emptyMetadata, type NoteMetadata, type NoteSummary, type RelationRecord } from '../src/core/types'

const stamps = {
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z'
}

function note(id: string, title: string, metadata: Partial<NoteMetadata> = {}): NoteSummary {
  return {
    id,
    title,
    path: `${id}.not`,
    summary: `${title} 的摘要`,
    metadata: { ...emptyMetadata(), ...metadata },
    revision: 1,
    blockCount: 2,
    sourceCount: 1,
    ...stamps
  }
}

function relation(
  id: string,
  from: string,
  to: string,
  overrides: Partial<RelationRecord> = {}
): RelationRecord {
  return {
    id,
    from,
    to,
    type: 'relatedTo',
    origin: 'user',
    confirmed: true,
    ...overrides
  }
}

function knowledgeNodes(graph: KnowledgeGraph) {
  return graph.nodes.filter((node) => node.kind === 'knowledge')
}

function byLabel(graph: KnowledgeGraph, label: string) {
  const node = knowledgeNodes(graph).find((item) => item.label === label)
  if (!node) throw new Error(`missing knowledge node: ${label}`)
  return node
}

describe('knowledge graph projection', () => {
  it('builds a hierarchical knowledge tree and aggregates notes on every level', () => {
    const notes = [
      note('n1', '导数笔记', {
        knowledgePoints: [
          { id: 'kp_1', name: '导数', paths: ['数学 / 函数 / 导数'] },
          { id: 'kp_1', name: '导数', paths: ['数学 / 函数 / 导数'] }
        ]
      }),
      note('n2', '单调性笔记', {
        knowledgePoints: [{ id: 'kp_2', name: '导数', paths: ['数学 / 函数 / 导数'] }]
      })
    ]

    const graph = buildKnowledgeGraph(notes)

    const points = knowledgeNodes(graph)
    expect(points.map((node) => node.label)).toEqual(['数学', '函数', '导数'])
    const root = byLabel(graph, '数学')
    const middle = byLabel(graph, '函数')
    const leaf = byLabel(graph, '导数')

    expect(root).toMatchObject({
      detail: '数学',
      depth: 0,
      noteIds: ['n1', 'n2'],
      noteCount: 2
    })
    expect(root.parentId).toBeUndefined()
    expect(root.knowledgeId).toBeUndefined()
    expect(middle).toMatchObject({
      detail: '数学 / 函数',
      depth: 1,
      parentId: root.id,
      noteIds: ['n1', 'n2'],
      noteCount: 2
    })
    expect(middle.knowledgeId).toBeUndefined()
    expect(leaf).toMatchObject({
      label: '导数',
      detail: '数学 / 函数 / 导数',
      depth: 2,
      parentId: middle.id,
      knowledgeId: 'kp_1',
      noteIds: ['n1', 'n2'],
      noteCount: 2,
      childIds: []
    })

    expect(root.childIds).toEqual([middle.id])
    expect(middle.childIds).toEqual([leaf.id])
    expect(graph.edges.filter((edge) => edge.kind === 'knowledge')).toHaveLength(2)
    expect(graph.edges.filter((edge) => edge.kind === 'hierarchy')).toHaveLength(2)
    expect(graph.edges.find((edge) => edge.kind === 'knowledge')).toMatchObject({
      from: 'note:n1',
      to: leaf.id
    })
    expect(countLeafKnowledge(graph)).toBe(1)
    expect(countKnowledgeBranches(graph)).toBe(2)
  })

  it('merges a shared first segment and deduplicates aggregated notes on every ancestor', () => {
    const graph = buildKnowledgeGraph([
      note('n1', '导数与积分', {
        knowledgePoints: [
          { id: 'kp_derivative', name: '导数', paths: ['数学 / 函数 / 导数'] },
          { id: 'kp_integral', name: '积分', paths: ['数学 / 函数 / 积分'] },
          { id: 'kp_derivative', name: '导数', paths: ['数学 / 函数 / 导数'] }
        ]
      }),
      note('n2', '导数笔记', {
        knowledgePoints: [{ id: 'kp_derivative_2', name: '导数', paths: ['数学 / 函数 / 导数'] }]
      }),
      note('n3', '集合笔记', {
        knowledgePoints: [{ id: 'kp_set', name: '子集', paths: ['数学 / 集合 / 子集'] }]
      })
    ])

    const roots = knowledgeNodes(graph).filter((node) => node.label === '数学')
    expect(roots).toHaveLength(1)
    const root = roots[0]
    expect(root.childIds).toHaveLength(2)
    expect(root.noteIds).toEqual(['n1', 'n2', 'n3'])
    expect(root.noteCount).toBe(3)

    const functionBranch = byLabel(graph, '函数')
    expect(functionBranch.noteIds).toEqual(['n1', 'n2'])
    expect(functionBranch.noteCount).toBe(2)
    const derivative = byLabel(graph, '导数')
    expect(derivative.noteIds).toEqual(['n1', 'n2'])
    expect(derivative.noteCount).toBe(2)

    expect(countLeafKnowledge(graph)).toBe(3)
    expect(countKnowledgeBranches(graph)).toBe(3)
    expect(graph.edges.filter((edge) => edge.kind === 'hierarchy')).toHaveLength(5)
    expect(graph.edges.filter((edge) => edge.kind === 'knowledge')).toHaveLength(4)
  })

  it('keeps identical leaves under different paths as separate knowledge nodes', () => {
    const graph = buildKnowledgeGraph([
      note('n1', '甲', {
        knowledgePoints: [{ id: 'kp_a', name: '导数', paths: ['数学 / 函数 / 导数'] }]
      }),
      note('n2', '乙', {
        knowledgePoints: [{ id: 'kp_b', name: '导数', paths: ['数学 / 单调性 / 导数'] }]
      })
    ])

    const leaves = knowledgeNodes(graph).filter((node) => node.knowledgeId)
    expect(leaves).toHaveLength(2)
    expect(leaves.map((node) => node.label)).toEqual(['导数', '导数'])
    expect(new Set(leaves.map((node) => node.id)).size).toBe(2)
    expect(byLabel(graph, '数学').childIds).toHaveLength(2)
    expect(countLeafKnowledge(graph)).toBe(2)
    expect(countKnowledgeBranches(graph)).toBe(3)
  })

  it('adds only real note-to-note relations and keeps unconfirmed AI advice marked', () => {
    const notes = [note('n1', '甲'), note('n2', '乙'), note('n3', '丙')]
    const graph = buildKnowledgeGraph(notes, [
      relation('r1', 'n1', 'n2', { type: 'prerequisite', confirmed: false, origin: 'ai' }),
      relation('r2', 'n1', 'n3'),
      relation('r3', 'n1', 'n1'),
      relation('r4', 'n1', 'block_abc'),
      relation('r5', 'n1', 'kp_1')
    ])

    const links = graph.edges.filter((edge) => edge.kind === 'relation')
    expect(links).toHaveLength(2)
    expect(links.find((edge) => edge.id.endsWith('r1'))).toMatchObject({
      relationType: 'prerequisite',
      confirmed: false,
      origin: 'ai'
    })
    expect(graph.edges.filter((edge) => edge.kind !== 'relation')).toHaveLength(0)
  })

  it('filters notes by subject, approval status, title, tag, or knowledge point', () => {
    const notes = [
      note('n1', '导数笔记', {
        subjects: ['数学'],
        primarySubject: '数学',
        tags: ['复习'],
        status: 'approved',
        knowledgePoints: [{ id: 'kp_1', name: '导数', paths: ['数学 / 函数 / 导数'] }]
      }),
      note('n2', '物理力学', {
        subjects: ['物理'],
        primarySubject: '物理',
        status: 'needs_review'
      }),
      note('n3', '英语语法', {
        subjects: ['英语'],
        status: 'approved'
      })
    ]

    expect(filterNotesForGraph(notes, { subject: '数学' }).map((item) => item.id)).toEqual(['n1'])
    expect(filterNotesForGraph(notes, { subject: '数学', onlyApproved: true })).toHaveLength(1)
    expect(filterNotesForGraph(notes, { query: '物理' }).map((item) => item.id)).toEqual(['n2'])
    expect(filterNotesForGraph(notes, { query: '导数' }).map((item) => item.id)).toEqual(['n1'])
    expect(filterNotesForGraph(notes, { query: '英语语法' }).map((item) => item.id)).toEqual(['n3'])
  })

  it('does not create knowledge nodes for empty paths or names', () => {
    const graph = buildKnowledgeGraph([
      note('n1', '空白知识点', {
        knowledgePoints: [
          { id: 'kp_blank', name: '   ' },
          { id: 'kp_slash', name: '   ', paths: [' / '] },
          { id: 'kp_empty_path', name: '', paths: ['   '] }
        ]
      })
    ])
    expect(knowledgeNodes(graph)).toHaveLength(0)
    expect(graph.edges.filter((edge) => edge.kind === 'hierarchy')).toHaveLength(0)
  })
})

describe('knowledge focus subgraph', () => {
  function buildFocusGraph() {
    return buildKnowledgeGraph(
      [
        note('n1', '导数笔记', {
          knowledgePoints: [{ id: 'kp_d', name: '导数', paths: ['数学 / 函数 / 导数'] }]
        }),
        note('n2', '积分笔记', {
          knowledgePoints: [{ id: 'kp_i', name: '积分', paths: ['数学 / 函数 / 积分'] }]
        }),
        note('n3', '子集笔记', {
          knowledgePoints: [{ id: 'kp_s', name: '子集', paths: ['数学 / 集合 / 子集'] }]
        }),
        note('n4', '阅读笔记', {
          knowledgePoints: [{ id: 'kp_r', name: '阅读', paths: ['语文 / 阅读'] }]
        }),
        note('n5', '无知识点')
      ],
      [relation('r1', 'n1', 'n2'), relation('r2', 'n1', 'n4')]
    )
  }

  it('keeps a focused branch, its descendants and only their notes', () => {
    const graph = buildFocusGraph()
    const math = byLabel(graph, '数学')
    const focused = focusKnowledgeGraph(graph, math.id)

    expect(knowledgeNodes(focused).map((node) => node.label).sort()).toEqual(
      ['函数', '导数', '子集', '数学', '积分', '集合'].sort()
    )
    expect(
      focused.nodes
        .filter((node) => node.kind === 'note')
        .map((node) => node.noteId)
        .sort()
    ).toEqual(['n1', 'n2', 'n3'])
    expect(focused.edges.filter((edge) => edge.kind === 'hierarchy')).toHaveLength(5)
    expect(focused.edges.filter((edge) => edge.kind === 'knowledge')).toHaveLength(3)
    expect(focused.edges.filter((edge) => edge.kind === 'relation').map((edge) => edge.id)).toEqual([
      'relation:n1|n2|relatedTo|r1'
    ])
    expect(focused.nodes.some((node) => node.noteId === 'n4' || node.noteId === 'n5')).toBe(false)
  })

  it('narrows drill-down to a branch or leaf', () => {
    const graph = buildFocusGraph()

    const functionBranch = byLabel(graph, '函数')
    const branchFocus = focusKnowledgeGraph(graph, functionBranch.id)
    expect(knowledgeNodes(branchFocus).map((node) => node.label).sort()).toEqual(
      ['函数', '导数', '积分'].sort()
    )
    expect(
      branchFocus.nodes
        .filter((node) => node.kind === 'note')
        .map((node) => node.noteId)
        .sort()
    ).toEqual(['n1', 'n2'])
    expect(branchFocus.edges.filter((edge) => edge.kind === 'hierarchy')).toHaveLength(2)
    expect(branchFocus.edges.filter((edge) => edge.kind === 'knowledge')).toHaveLength(2)
    expect(branchFocus.edges.filter((edge) => edge.kind === 'relation')).toHaveLength(1)

    const derivative = byLabel(graph, '导数')
    const leafFocus = focusKnowledgeGraph(graph, derivative.id)
    expect(knowledgeNodes(leafFocus).map((node) => node.label)).toEqual(['导数'])
    expect(leafFocus.nodes.filter((node) => node.kind === 'note').map((node) => node.noteId)).toEqual(['n1'])
    expect(leafFocus.edges.filter((edge) => edge.kind === 'hierarchy')).toHaveLength(0)
    expect(leafFocus.edges.filter((edge) => edge.kind === 'knowledge')).toHaveLength(1)
    expect(leafFocus.edges.filter((edge) => edge.kind === 'relation')).toHaveLength(0)
  })

  it('returns the full graph when no valid focus exists', () => {
    const graph = buildFocusGraph()
    expect(focusKnowledgeGraph(graph, null)).toBe(graph)
    expect(focusKnowledgeGraph(graph, 'knowledge:不存在')).toBe(graph)
  })
})

describe('focus view box', () => {
  it('keeps the canvas aspect, contains the bounds and clamps the minimum span', () => {
    const bounds = { minX: 100, maxX: 140, minY: 200, maxY: 220 }
    const view = fitGraphViewBox(bounds, 1000, 600, { padding: 40, minSpan: 300 })

    expect(view.width / view.height).toBeCloseTo(1000 / 600, 5)
    expect(view.width).toBeGreaterThanOrEqual(300)
    expect(view.height).toBeGreaterThanOrEqual(300)
    expect(view.x).toBeLessThanOrEqual(bounds.minX)
    expect(view.x + view.width).toBeGreaterThanOrEqual(bounds.maxX)
    expect(view.y).toBeLessThanOrEqual(bounds.minY)
    expect(view.y + view.height).toBeGreaterThanOrEqual(bounds.maxY)
    expect(view.width).toBeLessThan(1000)
    expect(view.height).toBeLessThan(600)
  })
})

describe('knowledge graph layout', () => {
  const graph = buildKnowledgeGraph(
    [
      note('n1', '甲', {
        knowledgePoints: [{ id: 'kp_1', name: '导数', paths: ['数学 / 函数 / 导数'] }]
      }),
      note('n2', '乙', {
        knowledgePoints: [{ id: 'kp_2', name: '导数', paths: ['数学 / 函数 / 导数'] }]
      })
    ],
    [relation('r1', 'n1', 'n2')]
  )

  it('places every node with finite coordinates inside the canvas', () => {
    const layout = layoutKnowledgeGraph(graph, 900, 600)
    expect(Object.keys(layout.positions).sort()).toEqual(graph.nodes.map((node) => node.id).sort())
    for (const point of Object.values(layout.positions)) {
      expect(Number.isFinite(point.x)).toBe(true)
      expect(Number.isFinite(point.y)).toBe(true)
      expect(point.x).toBeGreaterThanOrEqual(0)
      expect(point.x).toBeLessThanOrEqual(900)
      expect(point.y).toBeGreaterThanOrEqual(0)
      expect(point.y).toBeLessThanOrEqual(600)
    }
    const bounds = graphBounds(layout)
    expect(bounds.minX).toBeGreaterThanOrEqual(0)
    expect(bounds.maxX).toBeLessThanOrEqual(900)
    expect(bounds.minY).toBeGreaterThanOrEqual(0)
    expect(bounds.maxY).toBeLessThanOrEqual(600)
  })

  it('is deterministic for the same graph and size', () => {
    expect(layoutKnowledgeGraph(graph, 900, 600)).toEqual(layoutKnowledgeGraph(graph, 900, 600))
  })

  it('handles an empty graph without NaN bounds', () => {
    const layout = layoutKnowledgeGraph({ nodes: [], edges: [] }, 800, 500)
    expect(layout.positions).toEqual({})
    expect(graphBounds(layout)).toEqual({ minX: 0, maxX: 0, minY: 0, maxY: 0 })
  })
})
