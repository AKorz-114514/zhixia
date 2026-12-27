import { useEffect, useMemo, useState } from 'react'
import {
  buildKnowledgeGraph,
  countKnowledgeBranches,
  countLeafKnowledge,
  filterNotesForGraph,
  fitGraphViewBox,
  focusKnowledgeGraph,
  graphBounds,
  isKnowledgeBranch,
  isKnowledgeLeaf,
  layoutKnowledgeGraph,
  type GraphNode,
  type KnowledgeGraph,
  type KnowledgeGraphData
} from '../../../core/graph'
import { Icon, Spinner } from '../ui'
import './KnowledgeMapView.css'

function truncate(text: string, max = 14): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function nodeRadius(node: GraphNode): number {
  if (node.kind === 'knowledge') {
    if (isKnowledgeBranch(node)) {
      return 11 + Math.min(6, Math.sqrt(Math.max(1, node.noteCount)) * 1.5)
    }
    return 6 + Math.min(7, node.noteCount * 1.2)
  }
  return 10 + Math.max(0, Math.min(4, node.weight - 1)) * 1.5
}

export function KnowledgeMapView({
  onOpen,
  onGoImport
}: {
  onOpen: (noteId: string) => void
  onGoImport: () => void
}) {
  const [data, setData] = useState<KnowledgeGraphData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [subject, setSubject] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const [focusId, setFocusId] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    window.zhixia.notes
      .graph()
      .then((next) => {
        if (cancelled) return
        setData(next)
        setError(null)
      })
      .catch((reason: Error) => {
        if (!cancelled) setError(reason.message)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  const subjects = useMemo(
    () =>
      [...new Set((data?.notes ?? []).flatMap((note) => note.metadata.subjects))].sort((a, b) =>
        a.localeCompare(b, 'zh-CN')
      ),
    [data]
  )

  useEffect(() => {
    if (subject && !subjects.includes(subject)) setSubject('')
  }, [subject, subjects])

  const visibleNotes = useMemo(
    () => filterNotesForGraph(data?.notes ?? [], { subject, query }),
    [data, subject, query]
  )
  const graph = useMemo<KnowledgeGraph>(
    () => buildKnowledgeGraph(visibleNotes, data?.relations ?? []),
    [visibleNotes, data]
  )

  const focusNode = focusId
    ? graph.nodes.find((node) => node.id === focusId && node.kind === 'knowledge') ?? null
    : null
  const effectiveFocusId = focusNode ? focusNode.id : null
  const displayGraph = useMemo<KnowledgeGraph>(
    () => (effectiveFocusId ? focusKnowledgeGraph(graph, effectiveFocusId) : graph),
    [graph, effectiveFocusId]
  )
  const layout = useMemo(() => layoutKnowledgeGraph(displayGraph), [displayGraph])
  const viewBox = useMemo(() => {
    if (!effectiveFocusId) return `0 0 ${layout.width} ${layout.height}`
    const box = fitGraphViewBox(graphBounds(layout), layout.width, layout.height)
    return `${box.x} ${box.y} ${box.width} ${box.height}`
  }, [effectiveFocusId, layout])
  const focusTrail = useMemo(() => {
    if (!effectiveFocusId) return [] as GraphNode[]
    const byId = new Map(graph.nodes.map((node) => [node.id, node]))
    const trail: GraphNode[] = []
    const visited = new Set<string>()
    let current = byId.get(effectiveFocusId)
    while (current && !visited.has(current.id)) {
      visited.add(current.id)
      trail.unshift(current)
      current = current.parentId ? byId.get(current.parentId) : undefined
    }
    return trail
  }, [effectiveFocusId, graph])

  const noteNodes = graph.nodes.filter((node) => node.kind === 'note')
  const knowledgeNodes = graph.nodes.filter((node) => node.kind === 'knowledge')
  const relationCount = graph.edges.filter((edge) => edge.kind === 'relation').length
  const leafKnowledgeCount = countLeafKnowledge(graph)
  const branchCount = countKnowledgeBranches(graph)
  const visibleNoteCount = displayGraph.nodes.filter((node) => node.kind === 'note').length
  const visibleKnowledgeCount = displayGraph.nodes.filter((node) => node.kind === 'knowledge').length
  const selectedNode = selected
    ? displayGraph.nodes.find((node) => node.id === selected) ?? null
    : null
  const selectedIsBranch =
    selectedNode?.kind === 'knowledge' ? isKnowledgeBranch(selectedNode) : false
  const selectedChildNodes =
    selectedNode?.kind === 'knowledge'
      ? selectedNode.childIds
          .map((id) => displayGraph.nodes.find((node) => node.id === id))
          .filter((node): node is GraphNode => Boolean(node))
      : []
  const activeId = hover ?? selected
  const connectedIds = useMemo(() => {
    if (!activeId) return new Set<string>()
    const ids = new Set<string>([activeId])
    for (const edge of displayGraph.edges) {
      if (edge.from === activeId) ids.add(edge.to)
      else if (edge.to === activeId) ids.add(edge.from)
    }
    return ids
  }, [activeId, displayGraph])

  useEffect(() => {
    if (focusId && !focusNode) setFocusId(null)
  }, [focusId, focusNode])

  useEffect(() => {
    if (selected && !displayGraph.nodes.some((node) => node.id === selected)) setSelected(null)
  }, [displayGraph, selected])

  useEffect(() => {
    if (hover && !displayGraph.nodes.some((node) => node.id === hover)) setHover(null)
  }, [displayGraph, hover])

  const showAllLabels = visibleNoteCount <= 30 && visibleKnowledgeCount <= 24
  const topKnowledge = useMemo(
    () =>
      [...graph.nodes]
        .filter((node) => node.kind === 'knowledge' && isKnowledgeLeaf(node))
        .sort((a, b) => b.noteCount - a.noteCount || a.label.localeCompare(b.label, 'zh-CN'))
        .slice(0, 8),
    [graph]
  )

  const goAll = () => {
    setFocusId(null)
    setHover(null)
  }

  const selectAndFocus = (node: GraphNode, toggle: boolean) => {
    setHover(null)
    setFocusId(node.id)
    setSelected((current) => (toggle && current === node.id ? null : node.id))
  }

  const handleNode = (node: GraphNode) => {
    if (node.kind === 'note' && node.noteId) {
      onOpen(node.noteId)
      return
    }
    if (node.kind === 'knowledge') {
      selectAndFocus(node, true)
    }
  }

  const clearFilters = () => {
    setQuery('')
    setSubject('')
  }

  return (
    <div className="page map-page">
      <header className="page-head map-head">
        <div>
          <div className="eyebrow">知识地图 / KNOWLEDGE MAP</div>
          <h1>把散落的笔记，连成一张自己的地图。</h1>
          <p className="lede">
            绿色节点是笔记，琥珀色圆点是知识点，带环的琥珀色节点是知识分支；点线表示知识点之间的层级归属，连线表示笔记归属与已保存的关联（虚线是尚未确认的 AI 建议）。点击任一知识点或分支即可放大进入该分支，面包屑可以逐级返回。
          </p>
        </div>
        <div className="map-head-actions">
          <button className="btn" onClick={() => setRefreshKey((key) => key + 1)} disabled={loading}>
            <span aria-hidden="true">↻</span>
            刷新
          </button>
        </div>
      </header>

      <div className="map-summary" aria-label="知识地图统计">
        <div>
          <strong>{noteNodes.length}</strong>
          <span>篇笔记</span>
        </div>
        <div>
          <strong>{leafKnowledgeCount}</strong>
          <span>个知识点</span>
        </div>
        <div>
          <strong>{branchCount}</strong>
          <span>个分支</span>
        </div>
        <div>
          <strong>{relationCount}</strong>
          <span>条笔记关联</span>
        </div>
        <div className="map-summary-hint">
          {data && data.notes.length > 0
            ? '点击笔记打开；点击知识点或分支放大查看，用面包屑逐级返回。'
            : '导入第一份资料后，这里会生长出你的知识网络。'}
        </div>
      </div>

      <div className="map-toolbar">
        <label className="map-search">
          <Icon name="search" size={17} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="按标题、标签或知识点筛选…"
            aria-label="筛选知识地图"
          />
        </label>
        <select value={subject} onChange={(event) => setSubject(event.target.value)} aria-label="按学科筛选">
          <option value="">全部学科</option>
          {subjects.map((item) => (
            <option key={item} value={item}>
              {item}
            </option>
          ))}
        </select>
        {query || subject ? (
          <button className="map-clear" onClick={clearFilters}>
            清除筛选
          </button>
        ) : null}
        <span className="map-mobile-hint">窄窗口可左右滑动查看完整地图</span>
      </div>

      <div className="map-layout">
        <section className="map-canvas" aria-label="知识地图画布">
          {loading ? (
            <div className="map-loading">
              <Spinner label="正在整理笔记之间的关系…" />
            </div>
          ) : error ? (
            <div className="map-empty">
              <Icon name="warning" size={28} />
              <h2>地图暂时没有生成</h2>
              <p>{error}</p>
              <button className="btn" onClick={() => setRefreshKey((key) => key + 1)}>
                重试
              </button>
            </div>
          ) : !data || data.notes.length === 0 ? (
            <div className="map-empty">
              <Icon name="map" size={34} />
              <h2>还没有可以连成地图的笔记</h2>
              <p>先导入一份资料，或者在资料库里创建笔记。知识地图会随着你的标签、知识点和关联一起生长。</p>
              <button className="btn primary" onClick={onGoImport}>
                <Icon name="import" size={16} />
                去导入第一份资料
              </button>
            </div>
          ) : graph.nodes.length === 0 ? (
            <div className="map-empty">
              <Icon name="search" size={30} />
              <h2>没有符合条件的节点</h2>
              <p>换一个关键词或学科，或者清除筛选查看全部。</p>
              <button className="btn" onClick={clearFilters}>
                清除筛选
              </button>
            </div>
          ) : (
            <>
              {effectiveFocusId && focusTrail.length > 0 ? (
                <nav className="map-breadcrumb" aria-label="知识分支导航">
                  <button className="map-breadcrumb-root" onClick={goAll}>
                    全部
                  </button>
                  {focusTrail.map((node, index) => (
                    <span className="map-breadcrumb-item" key={node.id}>
                      <span className="map-breadcrumb-sep" aria-hidden="true">
                        ›
                      </span>
                      {index === focusTrail.length - 1 ? (
                        <span className="map-breadcrumb-current" aria-current="page">
                          {node.label}
                        </span>
                      ) : (
                        <button
                          onClick={() => {
                            setFocusId(node.id)
                            setHover(null)
                          }}
                        >
                          {node.label}
                        </button>
                      )}
                    </span>
                  ))}
                  <button className="map-breadcrumb-back" onClick={goAll}>
                    返回全图
                  </button>
                </nav>
              ) : null}
              <div className="map-scroll">
                <svg
                  className="map-svg"
                  viewBox={viewBox}
                  role="img"
                  aria-label={
                    effectiveFocusId
                      ? `知识地图，聚焦于 ${focusNode?.label ?? ''}，包含 ${visibleNoteCount} 篇笔记和 ${visibleKnowledgeCount} 个知识节点`
                      : `知识地图，包含 ${noteNodes.length} 篇笔记、${leafKnowledgeCount} 个知识点和 ${branchCount} 个分支`
                  }
                >
                  <defs>
                    <marker
                      id="map-arrow"
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="5"
                      markerHeight="5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 0 L 10 5 L 0 10 z" fill="#a89473" />
                    </marker>
                  </defs>
                  <g className="map-edges">
                    {displayGraph.edges.map((edge) => {
                      const from = layout.positions[edge.from]
                      const to = layout.positions[edge.to]
                      if (!from || !to) return null
                      const active = !activeId || edge.from === activeId || edge.to === activeId
                      return (
                        <line
                          key={edge.id}
                          x1={from.x}
                          y1={from.y}
                          x2={to.x}
                          y2={to.y}
                          className={`map-edge ${edge.kind} ${edge.confirmed === false ? 'unconfirmed' : ''} ${active ? 'active' : 'dim'}`}
                          markerEnd={edge.kind === 'relation' ? 'url(#map-arrow)' : undefined}
                        />
                      )
                    })}
                  </g>
                  <g className="map-nodes">
                    {displayGraph.nodes.map((node) => {
                      const point = layout.positions[node.id]
                      if (!point) return null
                      const branch = node.kind === 'knowledge' && isKnowledgeBranch(node)
                      const radius = nodeRadius(node)
                      const isActive = activeId === node.id
                      const isDim = Boolean(activeId) && !connectedIds.has(node.id)
                      const label = showAllLabels || isActive || connectedIds.has(node.id) || branch
                      const kindLabel = node.kind === 'note' ? '笔记' : branch ? '知识分支' : '知识点'
                      return (
                        <g
                          key={node.id}
                          className={`map-node ${node.kind} ${branch ? 'branch' : ''} ${isActive ? 'selected' : ''} ${isDim ? 'dim' : ''}`}
                          transform={`translate(${point.x} ${point.y})`}
                          onClick={() => handleNode(node)}
                          onMouseEnter={() => setHover(node.id)}
                          onMouseLeave={() => setHover(null)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              handleNode(node)
                            }
                          }}
                          tabIndex={0}
                          role="button"
                          aria-label={
                            node.kind === 'knowledge'
                              ? `${kindLabel}：${node.label}，${branch ? '聚合' : '连接'} ${node.noteCount} 篇笔记，点击放大查看`
                              : `${kindLabel}：${node.label}，点击打开`
                          }
                        >
                          {isActive ? <circle className="map-node-halo" r={radius + (branch ? 8 : 7)} /> : null}
                          {branch ? <circle className="map-node-ring" r={radius + 3.5} /> : null}
                          <circle className="map-node-dot" r={radius} />
                          {label ? (
                            <text
                              className="map-node-label"
                              y={
                                node.kind === 'knowledge'
                                  ? radius + (branch ? 18 : 15)
                                  : -radius - 10
                              }
                              textAnchor="middle"
                            >
                              {truncate(node.label, node.kind === 'note' ? 18 : branch ? 16 : 14)}
                            </text>
                          ) : null}
                          <title>
                            {node.kind === 'knowledge'
                              ? `${node.detail || node.label}（${branch ? '聚合' : '连接'} ${node.noteCount} 篇笔记）`
                              : node.detail || node.label}
                          </title>
                        </g>
                      )
                    })}
                  </g>
                </svg>
              </div>
              <div className="map-legend">
                <span><i className="legend-dot note" />笔记</span>
                <span><i className="legend-dot knowledge" />知识点</span>
                <span><i className="legend-dot branch" />知识分支</span>
                <span><i className="legend-line hierarchy" />层级</span>
                <span><i className="legend-line" />笔记关联</span>
                <span><i className="legend-line dashed" />未确认</span>
                <span className="legend-hint">点击知识点放大</span>
              </div>
            </>
          )}
        </section>

        <aside className="map-side" aria-label="知识地图详情">
          {selectedNode?.kind === 'knowledge' ? (
            <div className="map-side-card">
              <div className="map-side-kicker">{selectedIsBranch ? '知识分支' : '知识点'}</div>
              <h2>{selectedNode.label}</h2>
              {selectedNode.detail ? <p className="map-side-path">{selectedNode.detail}</p> : null}
              <p className="map-side-muted">
                {selectedIsBranch
                  ? `聚合 ${selectedNode.noteCount} 篇笔记 · ${selectedNode.childIds.length} 个子分支`
                  : `连接 ${selectedNode.noteCount} 篇笔记`}
              </p>
              {selectedIsBranch && selectedChildNodes.length > 0 ? (
                <>
                  <div className="map-side-section">子分支</div>
                  <div className="map-child-list">
                    {selectedChildNodes.map((child) => (
                      <button key={child.id} onClick={() => selectAndFocus(child, false)}>
                        <span>{child.label}</span>
                        <small>
                          {isKnowledgeBranch(child)
                            ? `${child.childIds.length} 个分支`
                            : `${child.noteCount} 篇`}
                        </small>
                      </button>
                    ))}
                  </div>
                  <div className="map-side-section">聚合笔记</div>
                </>
              ) : (
                <div className="map-side-section">连接笔记</div>
              )}
              <div className="map-note-list">
                {selectedNode.noteIds.map((noteId) => {
                  const note = data?.notes.find((item) => item.id === noteId)
                  if (!note) return null
                  return (
                    <button key={noteId} className="map-note-link" onClick={() => onOpen(noteId)}>
                      <span>{note.title || '未命名笔记'}</span>
                      <small>{note.metadata.primarySubject || note.metadata.subjects[0] || '未分学科'}</small>
                    </button>
                  )
                })}
              </div>
              <div className="map-side-actions">
                <button
                  className="map-side-action"
                  onClick={() => {
                    setFocusId(selectedNode.id)
                    setHover(null)
                  }}
                  disabled={effectiveFocusId === selectedNode.id}
                >
                  {selectedIsBranch ? '放大此分支' : '放大此节点'}
                </button>
                <button
                  className="map-side-action ghost"
                  onClick={goAll}
                  disabled={!effectiveFocusId}
                >
                  返回全图
                </button>
              </div>
              <button className="map-side-close" onClick={() => setSelected(null)}>
                收起详情
              </button>
            </div>
          ) : (
            <div className="map-side-card">
              <div className="map-side-kicker">这样看地图</div>
              <h2>从知识点出发，找到相关的笔记。</h2>
              <ul className="map-guide">
                <li>点击绿色笔记节点，直接打开阅读。</li>
                <li>点击琥珀色知识点或带环的知识分支，会放大进入该分支并在右侧显示详情。</li>
                <li>父节点是知识分支，聚合了它下面所有子分支的笔记。</li>
                <li>面包屑或“返回全图”可以逐级返回上一级。</li>
                <li>悬停节点可暂时聚焦与它直接相连的边。</li>
                <li>关系只来自你保存的笔记；未确认的 AI 建议用虚线标出。</li>
              </ul>
              {topKnowledge.length > 0 ? (
                <>
                  <div className="map-side-section">连接最多的知识点</div>
                  <div className="map-top-list">
                    {topKnowledge.map((node) => (
                      <button key={node.id} onClick={() => selectAndFocus(node, false)}>
                        <span>{node.label}</span>
                        <small>{node.noteCount} 篇</small>
                      </button>
                    ))}
                  </div>
                </>
              ) : null}
            </div>
          )}
        </aside>
      </div>
    </div>
  )
}
