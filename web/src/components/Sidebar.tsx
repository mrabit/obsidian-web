import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_ARCHIVE_DIR,
  isArchivedPath,
  normalizeArchiveDir,
} from '../../../src/archive-paths.ts'
import {
  createLatestRequestGuard,
  isAbortError,
  searchVault,
  type NoteListItem,
  type SearchHitItem,
  type TagEntryItem,
} from '../api.ts'
import { buildNoteTree, type TreeNode } from '../tree.ts'
import { TagPanel } from './TagPanel.tsx'

export interface SidebarProps {
  collapsed: boolean
  activeTab: 'files' | 'search' | 'tags'
  searchFocusSeq: number
  notes: NoteListItem[]
  /** 首次加载笔记列表失败的错误信息（已有数据时为 null，不显示） */
  notesError: string | null
  tags: TagEntryItem[]
  tagsLoaded: boolean
  tagsError: string | null
  activeTag: string | null
  currentPath: string | null
  expandedFolders: Set<string>
  scrollActiveSeq: number
  onGoHome: () => void
  onOpenQuickSwitcher: () => void
  onTabChange: (tab: 'files' | 'search' | 'tags') => void
  onSelectTag: (tag: string | null) => void
  onRetryTags: () => void
  onRetryNotes: () => void
  onOpenTagNote: (path: string) => void
  onToggleFolder: (folderPath: string) => void
  onExpandAll: () => void
  onCollapseAll: () => void
  showArchived?: boolean
  archivedCount?: number
  archiveDir?: string
  onToggleShowArchived?: () => void
  onOpenNote: (
    path: string,
    opts?: {
      line?: number
      highlightText?: string
      fallbackQuery?: string
      caseSensitive?: boolean
    },
  ) => void
}

function renderHighlightedText(text: string, query: string, ignoreCase: boolean) {
  if (!query) return text
  const hay = ignoreCase ? text.toLowerCase() : text
  const needle = ignoreCase ? query.toLowerCase() : query
  const parts: Array<string | { match: string; key: number }> = []
  let pos = 0
  let idx = hay.indexOf(needle, pos)
  let k = 0
  while (idx !== -1) {
    if (idx > pos) parts.push(text.slice(pos, idx))
    parts.push({ match: text.slice(idx, idx + query.length), key: k++ })
    pos = idx + query.length
    idx = hay.indexOf(needle, pos)
  }
  if (pos < text.length) parts.push(text.slice(pos))
  return parts.map((p) => (typeof p === 'string' ? p : <mark key={p.key}>{p.match}</mark>))
}

interface TreeBranchProps {
  nodes: TreeNode[]
  depth: number
  expandedFolders: Set<string>
  currentPath: string | null
  archiveDir: string
  onToggleFolder: (folderPath: string) => void
  onOpenNote: (path: string) => void
}

const TreeBranch = memo(function TreeBranch({
  nodes,
  depth,
  expandedFolders,
  currentPath,
  archiveDir,
  onToggleFolder,
  onOpenNote,
}: TreeBranchProps) {
  const indent = 8 + depth * 14
  let normalizedArchiveDir = DEFAULT_ARCHIVE_DIR
  try {
    normalizedArchiveDir = normalizeArchiveDir(archiveDir)
  } catch {
    normalizedArchiveDir = DEFAULT_ARCHIVE_DIR
  }
  const archiveDirLower = normalizedArchiveDir.toLowerCase()
  return (
    <>
      {nodes.map((node) => {
        const archived = isArchivedPath(node.path, normalizedArchiveDir)
        if (node.type === 'folder') {
          const isOpen = expandedFolders.has(node.path)
          const isArchiveRoot = node.path.toLowerCase() === archiveDirLower
          return (
            <div
              key={`f:${node.path}`}
              className={`tree-folder${isOpen ? ' is-open' : ''}${archived ? ' is-archived' : ''}`}
              data-folder-path={node.path}
            >
              <button
                type="button"
                className="tree-row tree-folder-row"
                style={{ paddingLeft: indent }}
                data-toggle-folder={node.path}
                aria-expanded={isOpen}
                onClick={() => onToggleFolder(node.path)}
              >
                <span className="tree-chevron" aria-hidden="true">
                  ▸
                </span>
                <span className="tree-label">{node.name}</span>
                {isArchiveRoot ? <span className="tree-archive-tag">归档</span> : null}
              </button>
              {isOpen ? (
                <div className="tree-children">
                  <TreeBranch
                    nodes={node.children}
                    depth={depth + 1}
                    expandedFolders={expandedFolders}
                    currentPath={currentPath}
                    archiveDir={archiveDir}
                    onToggleFolder={onToggleFolder}
                    onOpenNote={onOpenNote}
                  />
                </div>
              ) : null}
            </div>
          )
        }

        const isActive = node.path === currentPath
        return (
          <button
            key={node.path}
            type="button"
            className={`tree-row tree-file-row${isActive ? ' is-active' : ''}${archived ? ' is-archived' : ''}`}
            style={{ paddingLeft: indent + 12 }}
            data-open-note={node.path}
            title={node.path}
            onClick={() => onOpenNote(node.path)}
          >
            <span className="tree-label">{node.displayName}</span>
          </button>
        )
      })}
    </>
  )
})

export const Sidebar = memo(function Sidebar({
  collapsed,
  activeTab,
  searchFocusSeq,
  notes,
  notesError,
  tags,
  tagsLoaded,
  tagsError,
  activeTag,
  currentPath,
  expandedFolders,
  scrollActiveSeq,
  onGoHome,
  onOpenQuickSwitcher,
  onTabChange,
  onSelectTag,
  onRetryTags,
  onRetryNotes,
  onOpenTagNote,
  onToggleFolder,
  onExpandAll,
  onCollapseAll,
  showArchived = false,
  archivedCount = 0,
  archiveDir = DEFAULT_ARCHIVE_DIR,
  onToggleShowArchived,
  onOpenNote,
}: SidebarProps) {
  const treeRef = useRef<HTMLElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const searchGuardRef = useRef(createLatestRequestGuard())

  const [query, setQuery] = useState('')
  const [searchMode, setSearchMode] = useState<'content' | 'path'>('content')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [searchStatus, setSearchStatus] = useState('')
  const [hits, setHits] = useState<SearchHitItem[]>([])
  const [submittedQuery, setSubmittedQuery] = useState('')
  const [activeHitKey, setActiveHitKey] = useState<string | null>(null)

  const tree = useMemo(() => buildNoteTree(notes), [notes])
  const handleTreeOpenNote = useCallback((path: string) => onOpenNote(path), [onOpenNote])

  // 仅当用户主动切换笔记时滚动高亮项进视野，后台刷新不打断侧栏浏览
  useEffect(() => {
    if (scrollActiveSeq === 0 || !currentPath) return
    const active = treeRef.current?.querySelector('.tree-file-row.is-active')
    if (active instanceof HTMLElement) {
      active.scrollIntoView({ block: 'nearest' })
    }
  }, [scrollActiveSeq, currentPath])

  useEffect(() => {
    if (activeTab === 'search' && searchFocusSeq > 0) {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }
  }, [activeTab, searchFocusSeq])

  useEffect(() => {
    const trimmed = query.trim()
    const token = searchGuardRef.current.next()
    if (!trimmed) {
      setSearchStatus('')
      setHits([])
      setSubmittedQuery('')
      setActiveHitKey(null)
      return
    }
    const ac = new AbortController()
    const timer = setTimeout(() => {
      setSearchStatus('搜索中...')
      const ignoreCase = !caseSensitive
      void searchVault({
        query: trimmed,
        mode: searchMode,
        ignoreCase,
        limit: 100,
        includeArchived: showArchived,
        signal: ac.signal,
      })
        .then((result) => {
          if (!searchGuardRef.current.isCurrent(token)) return
          setHits(result)
          setSubmittedQuery(trimmed)
          if (result.length === 0) {
            setSearchStatus('没有找到匹配结果')
          } else {
            const fileCount = new Set(result.map((h) => h.path)).size
            setSearchStatus(
              result.length >= 100
                ? `显示前 100 处匹配（${fileCount} 篇笔记，结果已截断，可细化关键词）`
                : `找到 ${result.length} 处匹配（${fileCount} 篇笔记）`,
            )
          }
        })
        .catch((err) => {
          if (isAbortError(err) || !searchGuardRef.current.isCurrent(token)) return
          setSearchStatus(err instanceof Error ? err.message : '搜索失败')
        })
    }, 200)
    return () => {
      clearTimeout(timer)
      ac.abort()
    }
  }, [query, searchMode, caseSensitive, showArchived])

  const groupedHits = useMemo(() => {
    const map = new Map<string, SearchHitItem[]>()
    for (const hit of hits) {
      const arr = map.get(hit.path) ?? []
      arr.push(hit)
      map.set(hit.path, arr)
    }
    return [...map.entries()]
  }, [hits])

  return (
    <aside
      id="sidebar-left"
      className={`sidebar sidebar-left${collapsed ? ' is-collapsed' : ''}`}
      aria-label="导航侧边栏"
      inert={collapsed || undefined}
    >
      <div className="sidebar-header">
        <button
          type="button"
          id="brand-home"
          className="brand-btn"
          title="回到首页"
          onClick={onGoHome}
        >
          <span className="brand-mark" aria-hidden="true">
            ◈
          </span>
          <span className="brand-name">Obsidian Vault</span>
        </button>
        <button
          type="button"
          id="btn-quick-open"
          className="icon-pill"
          title="快速切换笔记 (⌘K / Ctrl+K)"
          onClick={onOpenQuickSwitcher}
        >
          <span>⌘K</span>
        </button>
      </div>

      <div className="sidebar-tabs" role="tablist">
        <button
          type="button"
          id="tab-files"
          className={`tab-btn${activeTab === 'files' ? ' is-active' : ''}`}
          data-tab="files"
          role="tab"
          aria-selected={activeTab === 'files'}
          aria-controls="panel-files"
          onClick={() => onTabChange('files')}
        >
          文件
        </button>
        <button
          type="button"
          id="tab-search"
          className={`tab-btn${activeTab === 'search' ? ' is-active' : ''}`}
          data-tab="search"
          role="tab"
          aria-selected={activeTab === 'search'}
          aria-controls="panel-search"
          onClick={() => onTabChange('search')}
        >
          搜索
        </button>
        <button
          type="button"
          id="tab-tags"
          className={`tab-btn${activeTab === 'tags' ? ' is-active' : ''}`}
          data-tab="tags"
          role="tab"
          aria-selected={activeTab === 'tags'}
          aria-controls="panel-tags"
          onClick={() => onTabChange('tags')}
        >
          标签
        </button>
      </div>

      <section
        id="panel-files"
        role="tabpanel"
        aria-labelledby="tab-files"
        className={`sidebar-panel${activeTab === 'files' ? ' is-active' : ''}`}
      >
        <div className="tree-toolbar">
          <span id="note-count" className="muted-meta">
            {notes.length} 篇笔记
          </span>
          <div className="tree-toolbar-actions">
            <button
              type="button"
              id="btn-expand-all"
              className="text-btn"
              title="全部展开"
              onClick={onExpandAll}
            >
              展开
            </button>
            <button
              type="button"
              id="btn-collapse-all"
              className="text-btn"
              title="全部折叠"
              onClick={onCollapseAll}
            >
              折叠
            </button>
          </div>
        </div>
        {notesError && notes.length === 0 ? (
          <div className="tag-panel-empty">
            <p className="muted-meta">加载笔记列表失败：{notesError}</p>
            <button type="button" className="text-btn" onClick={onRetryNotes}>
              重试
            </button>
          </div>
        ) : (
          <nav id="file-tree" ref={treeRef} className="file-tree" aria-label="笔记目录树">
            <TreeBranch
              nodes={tree}
              depth={0}
              expandedFolders={expandedFolders}
              currentPath={currentPath}
              archiveDir={archiveDir}
              onToggleFolder={onToggleFolder}
              onOpenNote={handleTreeOpenNote}
            />
          </nav>
        )}
      </section>

      <section
        id="panel-search"
        role="tabpanel"
        aria-labelledby="tab-search"
        className={`sidebar-panel${activeTab === 'search' ? ' is-active' : ''}`}
      >
        <div className="search-controls">
          <input
            ref={searchInputRef}
            id="search-input"
            type="search"
            className="search-input"
            placeholder="搜索笔记内容或文件名..."
            aria-label="搜索笔记内容或文件名"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="search-options">
            <div className="segmented" role="group" aria-label="搜索模式">
              <button
                type="button"
                className={`seg-btn${searchMode === 'content' ? ' is-active' : ''}`}
                data-search-mode="content"
                onClick={() => setSearchMode('content')}
              >
                正文
              </button>
              <button
                type="button"
                className={`seg-btn${searchMode === 'path' ? ' is-active' : ''}`}
                data-search-mode="path"
                onClick={() => setSearchMode('path')}
              >
                文件名
              </button>
            </div>
            <label className="case-toggle" title="区分大小写">
              <input
                id="search-case"
                type="checkbox"
                checked={caseSensitive}
                onChange={(e) => setCaseSensitive(e.target.checked)}
              />
              <span>Aa</span>
            </label>
          </div>
        </div>
        <div id="search-status" className="search-status" role="status">
          {searchStatus}
        </div>
        <div id="search-results" className="search-results">
          {groupedHits.map(([path, fileHits]) => {
            const groupKey = `group:${path}`
            const groupActive = activeHitKey === groupKey && currentPath === path
            return (
              <div key={path} className="search-group">
                <button
                  type="button"
                  className={`search-group-title${groupActive ? ' is-active' : ''}`}
                  data-open-note={path}
                  onClick={() => {
                    setActiveHitKey(groupKey)
                    onOpenNote(path)
                  }}
                >
                  {renderHighlightedText(path, submittedQuery, !caseSensitive)}
                </button>
                {fileHits.map((h, idx) => {
                  if (h.text === undefined) return null
                  const hitKey = `${path}:${h.line ?? idx}`
                  const hitActive = activeHitKey === hitKey && currentPath === path
                  return (
                    <button
                      key={hitKey}
                      type="button"
                      className={`search-hit${hitActive ? ' is-active' : ''}`}
                      data-open-note={path}
                      onClick={() => {
                        setActiveHitKey(hitKey)
                        onOpenNote(path, {
                          line: h.line,
                          highlightText: h.text,
                          fallbackQuery: submittedQuery,
                          caseSensitive,
                        })
                      }}
                    >
                      {h.line !== undefined ? (
                        <span className="search-line-no">L{h.line}</span>
                      ) : null}
                      {renderHighlightedText(h.text, submittedQuery, !caseSensitive)}
                    </button>
                  )
                })}
              </div>
            )
          })}
        </div>
      </section>

      <section
        id="panel-tags"
        role="tabpanel"
        aria-labelledby="tab-tags"
        className={`sidebar-panel${activeTab === 'tags' ? ' is-active' : ''}`}
      >
        <TagPanel
          tags={tags}
          tagsLoaded={tagsLoaded}
          tagsError={tagsError}
          onRetry={onRetryTags}
          activeTag={activeTag}
          currentPath={currentPath}
          onSelectTag={onSelectTag}
          onOpenNote={onOpenTagNote}
        />
      </section>

      {archivedCount > 0 || showArchived ? (
        <div className="sidebar-footer">
          <button
            id="btn-toggle-archived"
            type="button"
            className={`archive-toggle-btn${showArchived ? ' is-active' : ''}`}
            aria-pressed={showArchived}
            title={showArchived ? '隐藏归档笔记' : '在列表、搜索、标签与图谱中显示归档笔记'}
            onClick={onToggleShowArchived}
          >
            <span className="archive-toggle-label">显示归档</span>
            <span className="archive-toggle-count">{archivedCount}</span>
          </button>
        </div>
      ) : null}
    </aside>
  )
})
