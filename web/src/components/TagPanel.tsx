import { useMemo } from 'react'
import type { TagEntryItem } from '../api.ts'
import { normalizeTagQuery } from '../../../src/tag-syntax.ts'

export interface TagPanelProps {
  tags: TagEntryItem[]
  /** false 表示首次加载尚未返回：区分「加载中」与「确实没有标签」 */
  tagsLoaded: boolean
  tagsError?: string | null
  onRetry?: () => void
  activeTag: string | null
  currentPath: string | null
  onSelectTag: (tag: string | null) => void
  onOpenNote: (path: string) => void
}

/** 与后端 normalizeTag 口径一致：去掉前导 # 与尾部 /，再小写比较 */
/** 与 Obsidian 搜索语义一致：父标签命中自身与所有子标签 */
export function matchTagPaths(tags: TagEntryItem[], tag: string | null): string[] {
  const target = normalizeTagQuery(tag)
  if (!target) return []
  const out = new Set<string>()
  for (const entry of tags) {
    const key = entry.tag.toLowerCase()
    if (key === target || key.startsWith(`${target}/`)) {
      for (const path of entry.paths) out.add(path)
    }
  }
  return [...out].sort((a, b) => a.localeCompare(b))
}

function noteName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '')
}

export function TagPanel({
  tags,
  tagsLoaded,
  tagsError,
  onRetry,
  activeTag,
  currentPath,
  onSelectTag,
  onOpenNote,
}: TagPanelProps) {
  const matchedPaths = useMemo(() => matchTagPaths(tags, activeTag), [tags, activeTag])
  // 深链可能带 `#ops` 或 `ops/`，高亮与标题都按同一口径规范化
  const normalizedActive = normalizeTagQuery(activeTag)
  // 标题优先用全库标签里的原始大小写（Obsidian 显示首次创建的写法）
  const displayActive =
    tags.find((entry) => entry.tag.toLowerCase() === normalizedActive)?.tag ?? normalizedActive

  if (tagsError) {
    return (
      <div className="tag-panel-empty">
        <p className="muted-meta">加载标签失败：{tagsError}</p>
        {onRetry ? (
          <button type="button" className="text-btn" onClick={onRetry}>
            重试
          </button>
        ) : null}
      </div>
    )
  }

  if (!tagsLoaded) {
    return (
      <div className="tag-panel-empty">
        <p className="muted-meta">正在加载标签…</p>
      </div>
    )
  }

  if (tags.length === 0) {
    return (
      <div className="tag-panel-empty">
        <p className="muted-meta">
          暂无标签。在笔记正文写 #标签，或在 frontmatter 的 tags 里添加。
        </p>
      </div>
    )
  }

  return (
    <div className="tag-panel">
      <div className="tag-list" aria-label="全库标签">
        {tags.map((entry) => {
          const isActive = activeTag !== null && entry.tag.toLowerCase() === normalizedActive
          return (
            <button
              key={entry.tag}
              type="button"
              className={`tag-list-item${isActive ? ' is-active' : ''}`}
              data-tag-select={entry.tag}
              title={`#${entry.tag}（${entry.count} 篇）`}
              onClick={() => onSelectTag(isActive ? null : entry.tag)}
            >
              <span className="tag-list-name">#{entry.tag}</span>
              <span className="tag-list-count">{entry.count}</span>
            </button>
          )
        })}
      </div>

      {normalizedActive ? (
        <div className="tag-notes">
          <div className="tag-notes-header">
            <span className="tag-notes-title" title={`#${displayActive}`}>
              #{displayActive}
            </span>
            <span className="tag-notes-meta muted-meta">{matchedPaths.length} 篇（含子标签）</span>
            <button
              type="button"
              className="text-btn"
              data-tag-clear="1"
              title="清除标签筛选"
              onClick={() => onSelectTag(null)}
            >
              清除
            </button>
          </div>
          {matchedPaths.length === 0 ? (
            <p className="muted-meta tag-notes-empty">该标签下暂无笔记。</p>
          ) : (
            matchedPaths.map((path) => (
              <button
                key={path}
                type="button"
                className={`tag-note-item${path === currentPath ? ' is-active' : ''}`}
                data-tag-note={path}
                title={path}
                onClick={() => onOpenNote(path)}
              >
                <span className="tag-note-name">{noteName(path)}</span>
                <span className="tag-note-path">{path}</span>
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  )
}
