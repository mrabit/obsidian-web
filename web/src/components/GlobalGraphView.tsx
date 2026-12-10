import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
import type { VaultGraphPayload } from '../api.ts'
import {
  collectGraphGroups,
  DEFAULT_GLOBAL_FORCES,
  filterVaultGraph,
  getGroupColor,
  type FilteredGraphNode,
  type ForceParams,
} from '../graphLayout.ts'
import { GraphCanvas } from './GraphCanvas.tsx'

const GRAPH_SHOW_TAGS_KEY = 'obsidian-preview-graph-show-tags'

function loadShowTagsPref(): boolean {
  try {
    return window.localStorage.getItem(GRAPH_SHOW_TAGS_KEY) === '1'
  } catch {
    return false
  }
}

function saveShowTagsPref(value: boolean): void {
  try {
    window.localStorage.setItem(GRAPH_SHOW_TAGS_KEY, value ? '1' : '0')
  } catch {
    // ignore
  }
}

export interface GlobalGraphViewProps {
  graph: VaultGraphPayload | null
  graphError: string | null
  onRetryGraph: () => void
  theme: 'dark' | 'light'
  activeNotePath: string | null
  onOpenNote: (path: string) => void
  onOpenTag: (tag: string) => void
}

export function GlobalGraphView({
  graph,
  graphError,
  onRetryGraph,
  theme,
  activeNotePath,
  onOpenNote,
  onOpenTag,
}: GlobalGraphViewProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const deferredQuery = useDeferredValue(searchQuery)
  const [showOrphans, setShowOrphans] = useState(true)
  const [showTags, setShowTags] = useState(() => loadShowTagsPref())
  const [showUnresolved, setShowUnresolved] = useState(true)

  const updateShowTags = useCallback((next: boolean) => {
    setShowTags(next)
    saveShowTagsPref(next)
  }, [])
  const [showArrows, setShowArrows] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [forces, setForces] = useState<ForceParams>(() => ({ ...DEFAULT_GLOBAL_FORCES }))
  const [fitSeq, setFitSeq] = useState(0)
  const [relayoutSeq, setRelayoutSeq] = useState(0)
  const [hoveredGroup, setHoveredGroup] = useState<string | null>(null)
  const [pinnedGroup, setPinnedGroup] = useState<string | null>(null)

  const allGroups = useMemo(() => (graph ? collectGraphGroups(graph.nodes) : []), [graph])

  const filtered = useMemo(() => {
    if (!graph) return { nodes: [], edges: [] }
    return filterVaultGraph(graph, {
      showOrphans,
      showTags,
      showUnresolved,
      searchQuery: deferredQuery,
    })
  }, [graph, showOrphans, showTags, showUnresolved, deferredQuery])

  const visibleGroups = useMemo(() => {
    const present = new Set<string>()
    for (const n of filtered.nodes) {
      if (n.kind === 'note' && n.group) present.add(n.group)
    }
    return allGroups.filter((g) => present.has(g)).slice(0, 8)
  }, [allGroups, filtered.nodes])

  const effectiveHovered =
    hoveredGroup && visibleGroups.includes(hoveredGroup) ? hoveredGroup : null
  const effectivePinned = pinnedGroup && visibleGroups.includes(pinnedGroup) ? pinnedGroup : null
  const highlightGroup = effectiveHovered ?? effectivePinned

  // 打开设置面板时支持 Escape 快捷收起（不误关闭同时打开的其他弹窗）
  useEffect(() => {
    if (!settingsOpen) return
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !ev.defaultPrevented) {
        ev.preventDefault()
        setSettingsOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [settingsOpen])

  const handleSelectNode = useCallback(
    (node: FilteredGraphNode) => {
      if (node.kind === 'note') {
        onOpenNote(node.id)
      } else if (node.kind === 'tag') {
        onOpenTag(node.id.replace(/^tag:/, ''))
      }
    },
    [onOpenNote, onOpenTag],
  )

  const hasFilterActive = searchQuery.trim() !== '' || !showOrphans || !showUnresolved

  if (graphError && !graph) {
    return (
      <section
        id="global-graph-view"
        className="graph-stage graph-stage-state"
        aria-label="关系图谱"
      >
        <div className="load-error-banner" role="alert">
          <p>加载关系图谱失败：{graphError}</p>
          <button type="button" className="text-btn" onClick={onRetryGraph}>
            重试
          </button>
        </div>
      </section>
    )
  }

  if (!graph) {
    return (
      <section
        id="global-graph-view"
        className="graph-stage graph-stage-state"
        aria-label="关系图谱"
      >
        <p className="muted-meta">正在构建关系图谱…</p>
      </section>
    )
  }

  return (
    <section id="global-graph-view" className="graph-stage" aria-label="全局关系图谱">
      {/* 始终保留 GraphCanvas 挂载，避免搜索中途瞬时 0 命中销毁模拟器并丢失平移/缩放视角 */}
      <GraphCanvas
        graph={filtered}
        allGroups={allGroups}
        theme={theme}
        variant="global"
        activeNodeId={activeNotePath}
        highlightGroup={highlightGroup}
        showArrows={showArrows}
        forces={forces}
        fitSeq={fitSeq}
        relayoutSeq={relayoutSeq}
        onSelectNode={handleSelectNode}
        ariaLabel="全局关系图谱画布"
      />
      {filtered.nodes.length === 0 ? (
        <div className="graph-stage-empty graph-stage-empty-overlay">
          <p className="muted-meta">
            {graph.nodes.length === 0 ? '当前 Vault 暂无笔记。' : '没有符合当前筛选条件的节点。'}
          </p>
          {hasFilterActive ? (
            <button
              type="button"
              className="text-btn"
              onClick={() => {
                setSearchQuery('')
                setShowOrphans(true)
                setShowUnresolved(true)
              }}
            >
              重置筛选
            </button>
          ) : null}
        </div>
      ) : null}

      {/* 左上浮层：搜索与实时统计 */}
      <div className="graph-hud-left">
        <div className="graph-search-box">
          <input
            type="search"
            id="graph-search-input"
            className="graph-search-input"
            placeholder="过滤节点名称或路径…"
            aria-label="过滤图谱节点"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery ? (
            <button
              type="button"
              className="graph-clear-btn"
              title="清空过滤"
              aria-label="清空过滤"
              onClick={() => setSearchQuery('')}
            >
              ×
            </button>
          ) : null}
        </div>
        <div id="graph-stats" className="graph-stats" aria-live="polite">
          {filtered.nodes.length} 节点 · {filtered.edges.length} 连线
        </div>
      </div>

      {/* 右上浮层：画布操作与可折叠设置面板 */}
      <div className="graph-hud-right">
        <div className="graph-toolbar">
          <button
            type="button"
            className="graph-tool-btn"
            title="适应画布"
            aria-label="适应画布"
            onClick={() => setFitSeq((n) => n + 1)}
          >
            ⌖
          </button>
          <button
            type="button"
            className="graph-tool-btn"
            title="重新布局"
            aria-label="重新布局"
            onClick={() => setRelayoutSeq((n) => n + 1)}
          >
            ↻
          </button>
          <button
            type="button"
            id="btn-graph-settings"
            className={`graph-tool-btn${settingsOpen ? ' is-active' : ''}`}
            title="图谱显示与力学设置"
            aria-label="图谱设置"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((v) => !v)}
          >
            ⚙
          </button>
        </div>

        {settingsOpen ? (
          <div className="graph-settings-panel" role="region" aria-label="图谱设置">
            <div className="graph-settings-group">
              <div className="graph-settings-title">过滤器</div>
              <label className="graph-toggle-row">
                <span>孤立笔记</span>
                <input
                  type="checkbox"
                  checked={showOrphans}
                  onChange={(e) => setShowOrphans(e.target.checked)}
                />
              </label>
              <label className="graph-toggle-row">
                <span>标签节点</span>
                <input
                  type="checkbox"
                  checked={showTags}
                  onChange={(e) => updateShowTags(e.target.checked)}
                />
              </label>
              <label className="graph-toggle-row">
                <span>未创建双链</span>
                <input
                  type="checkbox"
                  checked={showUnresolved}
                  onChange={(e) => setShowUnresolved(e.target.checked)}
                />
              </label>
              <label className="graph-toggle-row">
                <span>方向箭头</span>
                <input
                  type="checkbox"
                  checked={showArrows}
                  onChange={(e) => setShowArrows(e.target.checked)}
                />
              </label>
            </div>

            <div className="graph-settings-group">
              <div className="graph-settings-head">
                <span className="graph-settings-title">力学参数</span>
                <button
                  type="button"
                  className="graph-reset-link"
                  onClick={() => setForces({ ...DEFAULT_GLOBAL_FORCES })}
                >
                  重置
                </button>
              </div>
              <label className="graph-slider-row">
                <span>斥力强度</span>
                <input
                  type="range"
                  min={160}
                  max={1000}
                  step={20}
                  value={forces.repulsion}
                  onChange={(e) => setForces((f) => ({ ...f, repulsion: Number(e.target.value) }))}
                />
              </label>
              <label className="graph-slider-row">
                <span>连线距离</span>
                <input
                  type="range"
                  min={60}
                  max={240}
                  step={4}
                  value={forces.linkDistance}
                  onChange={(e) =>
                    setForces((f) => ({ ...f, linkDistance: Number(e.target.value) }))
                  }
                />
              </label>
              <label className="graph-slider-row">
                <span>中心引力</span>
                <input
                  type="range"
                  min={0.008}
                  max={0.12}
                  step={0.004}
                  value={forces.centerGravity}
                  onChange={(e) =>
                    setForces((f) => ({ ...f, centerGravity: Number(e.target.value) }))
                  }
                />
              </label>
            </div>
          </div>
        ) : null}
      </div>

      {/* 左下角目录图例（悬停/点选可高亮该目录） */}
      {visibleGroups.length > 0 ? (
        <div className="graph-legend" aria-label="目录分组图例">
          {visibleGroups.map((group) => {
            const active = pinnedGroup === group
            const color = getGroupColor(group, allGroups, theme)
            return (
              <button
                key={group}
                type="button"
                className={`graph-legend-item${active ? ' is-active' : ''}`}
                aria-pressed={active}
                title={`点击高亮目录「${group}」`}
                onPointerEnter={(ev) => {
                  if (ev.pointerType === 'mouse') setHoveredGroup(group)
                }}
                onPointerLeave={(ev) => {
                  if (ev.pointerType === 'mouse') setHoveredGroup(null)
                }}
                onClick={() => setPinnedGroup((prev) => (prev === group ? null : group))}
              >
                <span className="graph-legend-dot" style={{ backgroundColor: color }} />
                <span className="graph-legend-label">{group}</span>
              </button>
            )
          })}
        </div>
      ) : null}
    </section>
  )
}
