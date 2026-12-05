import type { RenderedHeading } from '../markdown.ts'

export interface TocSidebarProps {
  collapsed: boolean
  headings: RenderedHeading[]
  activeHeadingId: string | null
  onJumpToHeading: (id: string) => void
}

export function TocSidebar({
  collapsed,
  headings,
  activeHeadingId,
  onJumpToHeading,
}: TocSidebarProps) {
  const minLevel = headings.length > 0 ? Math.min(...headings.map((h) => h.level)) : 1

  return (
    <aside
      id="sidebar-right"
      className={`sidebar sidebar-right${collapsed ? ' is-collapsed' : ''}`}
      aria-label="文章大纲"
    >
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
}
