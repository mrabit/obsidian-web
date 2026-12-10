import { memo, useCallback, useMemo, useState } from 'react'
import type { VaultGraphPayload } from '../api.ts'
import { collectGraphGroups, extractLocalSubgraph, type FilteredGraphNode } from '../graphLayout.ts'
import type { RenderedHeading } from '../markdown.ts'
import { GraphCanvas } from './GraphCanvas.tsx'

const LOCAL_GRAPH_SHOW_TAGS_KEY = 'obsidian-preview-local-graph-show-tags'

function loadLocalShowTagsPref(): boolean {
  try {
    return window.localStorage.getItem(LOCAL_GRAPH_SHOW_TAGS_KEY) === '1'
  } catch {
    return false
  }
}

function saveLocalShowTagsPref(value: boolean): void {
  try {
    window.localStorage.setItem(LOCAL_GRAPH_SHOW_TAGS_KEY, value ? '1' : '0')
  } catch {
    // ignore
  }
}

export interface TocSidebarProps {
  collapsed: boolean
  headings: RenderedHeading[]
  activeHeadingId: string | null
  onJumpToHeading: (id: string) => void
  /** 以下为局部图谱扩展属性（保持可选以兼容只测大纲的调用方） */
  currentPath?: string | null
  graph?: VaultGraphPayload | null
  graphError?: string | null
  theme?: 'dark' | 'light'
  onRetryGraph?: () => void
  onOpenNote?: (path: string) => void
  onOpenTag?: (tag: string) => void
  onOpenGlobalGraph?: () => void
  onLocalExpandedChange?: (expanded: boolean) => void
}

export const TocSidebar = memo(function TocSidebar({
  collapsed,
  headings,
  activeHeadingId,
  onJumpToHeading,
  currentPath = null,
  graph = null,
  graphError = null,
  theme = 'dark',
  onRetryGraph,
  onOpenNote,
  onOpenTag,
  onOpenGlobalGraph,
  onLocalExpandedChange,
}: TocSidebarProps) {
  const [localExpanded, setLocalExpanded] = useState(true)
  const [depth, setDepth] = useState<1 | 2>(1)
  const [showTags, setShowTags] = useState(() => loadLocalShowTagsPref())
  const [localFitSeq, setLocalFitSeq] = useState(0)

  const handleDepthChange = useCallback(
    (nextDepth: 1 | 2) => {
      if (nextDepth === depth) return
      setDepth(nextDepth)
      setLocalFitSeq((n) => n + 1)
    },
    [depth],
  )

  const handleToggleTags = useCallback(() => {
    const next = !showTags
    setShowTags(next)
    saveLocalShowTagsPref(next)
    setLocalFitSeq((n) => n + 1)
  }, [showTags])

  const minLevel = headings.length > 0 ? Math.min(...headings.map((h) => h.level)) : 1

  const allGroups = useMemo(() => (graph ? collectGraphGroups(graph.nodes) : []), [graph])

  const localSubgraph = useMemo(() => {
    if (!graph || !currentPath) return null
    return extractLocalSubgraph(graph, currentPath, {
      depth,
      showTags,
      showUnresolved: true,
    })
  }, [graph, currentPath, depth, showTags])

  const handleSelectLocalNode = useCallback(
    (node: FilteredGraphNode) => {
      if (node.kind === 'note' && node.id !== currentPath) {
        onOpenNote?.(node.id)
      } else if (node.kind === 'tag') {
        onOpenTag?.(node.id.replace(/^tag:/, ''))
      }
    },
    [currentPath, onOpenNote, onOpenTag],
  )

  const showLocalSection =
    Boolean(currentPath) && (graph !== null || graphError !== null || Boolean(onOpenGlobalGraph))

  return (
    <aside
      id="sidebar-right"
      className={`sidebar sidebar-right${collapsed ? ' is-collapsed' : ''}`}
      aria-label="局部图谱与文章大纲"
      inert={collapsed || undefined}
    >
      {showLocalSection ? (
        <section id="local-graph-panel" className="local-graph-section" aria-label="局部关系图谱">
          <div className="local-graph-header">
            <button
              type="button"
              className="local-graph-toggle"
              aria-expanded={localExpanded}
              onClick={() => {
                const next = !localExpanded
                setLocalExpanded(next)
                onLocalExpandedChange?.(next)
              }}
            >
              <span className="local-graph-chevron" aria-hidden="true">
                {localExpanded ? '▾' : '▸'}
              </span>
              <span>局部图谱</span>
            </button>
            <div className="local-graph-actions">
              <div className="local-depth-group" role="group" aria-label="图谱深度">
                <button
                  type="button"
                  className={`local-depth-btn${depth === 1 ? ' is-active' : ''}`}
                  aria-pressed={depth === 1}
                  title="仅显示直接关联（1 跳）"
                  onClick={() => handleDepthChange(1)}
                >
                  1跳
                </button>
                <button
                  type="button"
                  className={`local-depth-btn${depth === 2 ? ' is-active' : ''}`}
                  aria-pressed={depth === 2}
                  title="显示二度关联（2 跳）"
                  onClick={() => handleDepthChange(2)}
                >
                  2跳
                </button>
              </div>
              <button
                type="button"
                className={`local-tag-btn${showTags ? ' is-active' : ''}`}
                aria-pressed={showTags}
                aria-label="显示标签关联"
                title={showTags ? '隐藏标签节点' : '显示标签节点'}
                onClick={handleToggleTags}
              >
                #
              </button>
              {onOpenGlobalGraph ? (
                <button
                  type="button"
                  className="local-graph-expand-btn"
                  title="打开全局关系图谱"
                  aria-label="打开全局关系图谱"
                  onClick={onOpenGlobalGraph}
                >
                  ⤢
                </button>
              ) : null}
            </div>
          </div>

          {!collapsed && localExpanded ? (
            graphError && !graph ? (
              <div className="local-graph-empty">
                <span>图谱加载失败</span>
                {onRetryGraph ? (
                  <button type="button" className="text-btn" onClick={onRetryGraph}>
                    重试
                  </button>
                ) : null}
              </div>
            ) : !localSubgraph ? (
              <div className="local-graph-empty">加载中…</div>
            ) : localSubgraph.edges.length === 0 ? (
              <div className="local-graph-empty">
                {showTags ? '暂无关联笔记或标签' : '暂无关联笔记'}
              </div>
            ) : (
              <div className="local-graph-body">
                <GraphCanvas
                  graph={localSubgraph}
                  allGroups={allGroups}
                  theme={theme}
                  variant="local"
                  activeNodeId={currentPath}
                  centerNodeId={currentPath}
                  fitSeq={localFitSeq}
                  onSelectNode={handleSelectLocalNode}
                  ariaLabel="当前笔记局部关系图谱"
                />
              </div>
            )
          ) : null}
        </section>
      ) : null}

      <div className="toc-header">大纲</div>
      <nav id="toc-list" className="toc-list">
        {headings.length === 0 ? (
          <div className="toc-empty">无大纲</div>
        ) : (
          headings.map((h) => {
            const indent = 8 + Math.max(0, h.level - minLevel) * 12
            return (
              <button
                key={h.id}
                type="button"
                className={`toc-item${activeHeadingId === h.id ? ' is-active' : ''}`}
                style={{ paddingLeft: indent }}
                data-heading-id={h.id}
                title={h.text}
                onClick={() => onJumpToHeading(h.id)}
              >
                {h.text}
              </button>
            )
          })
        )}
      </nav>
    </aside>
  )
})
