import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  createLatestRequestGuard,
  createNoteNavigationGate,
  fetchNote,
  fetchNotes,
  safeDecodeHash,
  type NoteListItem,
  type NotePayload,
} from './api.ts'
import { NoteView } from './components/NoteView.tsx'
import { QuickSwitcher } from './components/QuickSwitcher.tsx'
import { Sidebar } from './components/Sidebar.tsx'
import { TocSidebar } from './components/TocSidebar.tsx'
import { renderMarkdown } from './markdown.ts'
import {
  clearSearchHighlights,
  locateAndHighlightMatch,
  resolveFrontmatterHighlight,
  type FrontmatterHighlight,
} from './searchHighlight.ts'
import { VaultSyncClient, type SyncStatus } from './sync.ts'
import { ancestorFolders, buildNoteTree, type TreeNode } from './tree.ts'

const THEME_KEY = 'obsidian-preview-theme'
const EXPANDED_KEY = 'obsidian-preview-expanded'
const MOBILE_MEDIA_QUERY = '(max-width: 768px)'
const TABLET_MEDIA_QUERY = '(min-width: 769px) and (max-width: 1024px)'

function matchesMedia(query: string): boolean {
  // jsdom（node:test 环境）不实现 matchMedia，组件测试下按未命中处理
  if (typeof window.matchMedia !== 'function') return false
  return window.matchMedia(query).matches
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => matchesMedia(query))

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(query)
    const onChange = (ev: MediaQueryListEvent) => setMatches(ev.matches)
    setMatches(mql.matches)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [query])

  return matches
}

function formatTime(date: Date): string {
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function loadInitialTheme(): 'dark' | 'light' {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    // ignore
  }
  return 'dark'
}

function loadExpandedFolders(): Set<string> {
  try {
    const raw = sessionStorage.getItem(EXPANDED_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((x): x is string => typeof x === 'string'))
    }
  } catch {
    // ignore
  }
  return new Set()
}

function saveExpandedFolders(set: Set<string>): void {
  try {
    sessionStorage.setItem(EXPANDED_KEY, JSON.stringify([...set]))
  } catch {
    // ignore
  }
}

function collectAllFolderPaths(tree: TreeNode[], acc: string[] = []): string[] {
  for (const node of tree) {
    if (node.type === 'folder') {
      acc.push(node.path)
      collectAllFolderPaths(node.children, acc)
    }
  }
  return acc
}

function syncNoteUrl(path: string, headingId?: string): void {
  const nextUrl = `/?note=${encodeURIComponent(path)}${
    headingId ? `#${encodeURIComponent(headingId)}` : ''
  }`
  if (location.pathname + location.search + location.hash !== nextUrl) {
    history.pushState(null, '', nextUrl)
  }
}

interface PendingScrollAction {
  seq: number
  preserveScroll?: number
  headingId?: string
  line?: number
  highlightText?: string
  fallbackQuery?: string
  caseSensitive?: boolean
  markdown?: string
  resetTop?: boolean
  instant?: boolean
}

export function App() {
  const isMobile = useMediaQuery(MOBILE_MEDIA_QUERY)
  const isTablet = useMediaQuery(TABLET_MEDIA_QUERY)
  const [theme, setTheme] = useState<'dark' | 'light'>(() => loadInitialTheme())
  const [leftCollapsed, setLeftCollapsed] = useState(false)
  // null = 跟随断点默认（平板收起）；用户手动切换后固定为显式值，跨断点不再被覆盖
  const [rightCollapsedOverride, setRightCollapsedOverride] = useState<boolean | null>(null)
  const [mobileDrawer, setMobileDrawer] = useState<'none' | 'left' | 'right'>('none')
  const [sidebarTab, setSidebarTab] = useState<'files' | 'search'>('files')
  const [searchFocusSeq, setSearchFocusSeq] = useState(0)
  const [quickOpen, setQuickOpen] = useState(false)

  const [notes, setNotes] = useState<NoteListItem[]>([])
  const [notePaths, setNotePaths] = useState<string[]>([])
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => loadExpandedFolders())
  const [scrollActiveSeq, setScrollActiveSeq] = useState(0)

  const [viewMode, setViewMode] = useState<'home' | 'note' | 'deleted'>('home')
  const [currentPath, setCurrentPath] = useState<string | null>(null)
  const [notePayload, setNotePayload] = useState<NotePayload | null>(null)
  const [frontmatterHighlight, setFrontmatterHighlight] = useState<FrontmatterHighlight | null>(
    null,
  )
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null)

  const [syncStatus, setSyncStatus] = useState<SyncStatus>('reconnecting')
  const [syncTime, setSyncTime] = useState('')
  const [scrollAction, setScrollAction] = useState<PendingScrollAction | null>(null)

  const readerScrollRef = useRef<HTMLElement | null>(null)
  const articleContentRef = useRef<HTMLDivElement | null>(null)
  const navGateRef = useRef(createNoteNavigationGate())
  const listGuardRef = useRef(createLatestRequestGuard())
  const lastPathSigRef = useRef('')
  const lastListSigRef = useRef('')
  const currentPathRef = useRef<string | null>(null)
  const currentEtagRef = useRef<string | null>(null)
  const scrollActionSeqRef = useRef(0)
  const lastHandledScrollSeqRef = useRef(0)

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem(THEME_KEY, theme)
    } catch {
      // ignore
    }
  }, [theme])

  // 仅当正文内容或路径集合变化时重新渲染 Markdown（路径变更自动更新 [[双链]] 可解析状态）
  const rendered = useMemo(() => {
    if (!notePayload) return { html: '', headings: [] }
    return renderMarkdown(notePayload.content ?? '', {
      notePaths,
      currentPath: notePayload.path,
    })
  }, [notePayload, notePaths])

  const findHeadingInArticle = useCallback((id: string): HTMLElement | null => {
    const container = articleContentRef.current
    if (!container) return null
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      const found = container.querySelector(`[id="${CSS.escape(id)}"]`)
      return found instanceof HTMLElement ? found : null
    }
    for (const el of container.querySelectorAll('[id]')) {
      if (el instanceof HTMLElement && el.id === id) return el
    }
    return null
  }, [])

  const updateTocActive = useCallback(() => {
    const headings = rendered.headings
    if (headings.length === 0) {
      setActiveHeadingId(null)
      return
    }
    const reader = readerScrollRef.current
    if (!reader) return
    const readerTop = reader.getBoundingClientRect().top

    const visibleHeadings: Array<{ id: string; relTop: number }> = []
    for (const h of headings) {
      const el = findHeadingInArticle(h.id)
      if (!el || el.getClientRects().length === 0) continue
      visibleHeadings.push({ id: h.id, relTop: el.getBoundingClientRect().top - readerTop })
    }
    if (visibleHeadings.length === 0) return

    const atBottom =
      reader.scrollTop > 0 && reader.scrollTop + reader.clientHeight >= reader.scrollHeight - 8
    let nextActive = atBottom
      ? visibleHeadings[visibleHeadings.length - 1].id
      : visibleHeadings[0].id
    if (!atBottom) {
      for (const item of visibleHeadings) {
        if (item.relTop <= 48) {
          nextActive = item.id
        } else {
          break
        }
      }
    }
    setActiveHeadingId((prev) => (prev === nextActive ? prev : nextActive))
  }, [rendered.headings, findHeadingInArticle])

  const updateTocActiveRef = useRef(updateTocActive)
  useLayoutEffect(() => {
    updateTocActiveRef.current = updateTocActive
  }, [updateTocActive])

  // 大纲变更时单独同步当前活跃标题，不触发旧 scrollAction 劫持用户滚动条
  useLayoutEffect(() => {
    updateTocActive()
  }, [rendered.headings, updateTocActive])

  // 每个 scrollAction.seq 仅消费一次：避免无关笔记增删触发 notePaths/headings 变更时重复滚动
  useLayoutEffect(() => {
    if (!scrollAction || scrollAction.seq === lastHandledScrollSeqRef.current) return
    lastHandledScrollSeqRef.current = scrollAction.seq
    const reader = readerScrollRef.current
    if (!reader) return
    const behavior: ScrollBehavior = scrollAction.instant ? 'auto' : 'smooth'

    if (scrollAction.preserveScroll !== undefined) {
      reader.scrollTop = scrollAction.preserveScroll
    } else if (scrollAction.headingId) {
      clearSearchHighlights(articleContentRef.current)
      const target = findHeadingInArticle(scrollAction.headingId)
      if (target) target.scrollIntoView({ behavior, block: 'start' })
      else reader.scrollTop = 0
    } else if (scrollAction.highlightText || scrollAction.fallbackQuery) {
      const target = {
        markdown: scrollAction.markdown ?? '',
        line: scrollAction.line,
        snippet: scrollAction.highlightText,
        query: scrollAction.fallbackQuery,
        caseSensitive: scrollAction.caseSensitive,
      }
      const fmHighlight = resolveFrontmatterHighlight(target)
      if (fmHighlight) {
        clearSearchHighlights(articleContentRef.current)
        reader.scrollTop = 0
      } else {
        const container = articleContentRef.current
        const res = container ? locateAndHighlightMatch({ articleEl: container, target }) : null
        if (res?.matched && res.element) {
          res.element.scrollIntoView({ behavior, block: 'center' })
        } else {
          reader.scrollTop = 0
        }
      }
    } else if (scrollAction.resetTop) {
      clearSearchHighlights(articleContentRef.current)
      reader.scrollTop = 0
    }
    updateTocActiveRef.current()
  }, [scrollAction, findHeadingInArticle])

  const showHome = useCallback((pushUrl: boolean) => {
    const ticket = navGateRef.current.beginUserNavigation(null)
    navGateRef.current.markLoaded(null, ticket)
    currentPathRef.current = null
    currentEtagRef.current = null
    setCurrentPath(null)
    setNotePayload(null)
    setFrontmatterHighlight(null)
    setScrollAction(null)
    setViewMode('home')
    setActiveHeadingId(null)
    if (readerScrollRef.current) readerScrollRef.current.scrollTop = 0
    document.title = 'Obsidian Vault Preview'
    if (pushUrl) {
      history.pushState(null, '', '/')
    }
  }, [])

  const openNote = useCallback(
    async (
      path: string,
      opts: {
        source?: 'user' | 'background'
        pushUrl?: boolean
        preserveScroll?: boolean
        useEtag?: boolean
        headingId?: string
        line?: number
        highlightText?: string
        fallbackQuery?: string
        caseSensitive?: boolean
      } = {},
    ) => {
      const source = opts.source ?? 'user'
      const ticket =
        source === 'background'
          ? navGateRef.current.beginBackgroundRefresh(path)
          : navGateRef.current.beginUserNavigation(path)
      if (!ticket) return

      const sameNote = currentPathRef.current === path
      const etagToSend =
        opts.useEtag && sameNote && currentEtagRef.current ? currentEtagRef.current : undefined

      try {
        const result = await fetchNote(path, etagToSend)
        if (!navGateRef.current.canCommit(ticket)) return

        if (result.status === 'not-modified') {
          if (source === 'user') navGateRef.current.markLoaded(path, ticket)
          if (opts.headingId) {
            findHeadingInArticle(opts.headingId)?.scrollIntoView({
              behavior: 'smooth',
              block: 'start',
            })
          }
          return
        }

        if (result.status === 'not-found') {
          currentPathRef.current = path
          currentEtagRef.current = null
          navGateRef.current.markLoaded(path, ticket)
          setCurrentPath(path)
          setNotePayload(null)
          setFrontmatterHighlight(null)
          setScrollAction(null)
          setViewMode('deleted')
          setActiveHeadingId(null)
          if (readerScrollRef.current) readerScrollRef.current.scrollTop = 0
          document.title = '笔记不存在 — Obsidian Vault'
          if (opts.pushUrl) syncNoteUrl(path)
          return
        }

        const note = result.note
        const pathChanged = currentPathRef.current !== note.path
        const prevScrollTop = readerScrollRef.current?.scrollTop ?? 0
        currentPathRef.current = note.path
        currentEtagRef.current = note.etag
        navGateRef.current.markLoaded(note.path, ticket)

        setExpandedFolders((prev) => {
          const ancestors = ancestorFolders(note.path)
          if (ancestors.every((f) => prev.has(f))) return prev
          const next = new Set(prev)
          for (const f of ancestors) next.add(f)
          saveExpandedFolders(next)
          return next
        })

        setCurrentPath(note.path)
        setNotePayload(note)
        setViewMode('note')

        // Frontmatter 高亮完全由 React 状态声明式驱动；非 Frontmatter 跳转或后台静默刷新时清除旧高亮
        const nextFmHighlight =
          opts.highlightText || opts.fallbackQuery
            ? resolveFrontmatterHighlight({
                markdown: note.content ?? '',
                line: opts.line,
                snippet: opts.highlightText,
                query: opts.fallbackQuery,
                caseSensitive: opts.caseSensitive,
              })
            : null
        setFrontmatterHighlight(nextFmHighlight)

        const fileName = note.path.slice(note.path.lastIndexOf('/') + 1).replace(/\.md$/i, '')
        document.title = `${fileName} — Obsidian Vault`

        scrollActionSeqRef.current += 1
        setScrollAction({
          seq: scrollActionSeqRef.current,
          preserveScroll: opts.preserveScroll ? prevScrollTop : undefined,
          headingId: opts.headingId,
          line: opts.line,
          highlightText: opts.highlightText,
          fallbackQuery: opts.fallbackQuery,
          caseSensitive: opts.caseSensitive,
          markdown: note.content ?? '',
          resetTop:
            !opts.preserveScroll && !opts.headingId && !opts.highlightText && !opts.fallbackQuery,
          instant: pathChanged,
        })

        if (source === 'user' && pathChanged) {
          setScrollActiveSeq((n) => n + 1)
        }
        if (opts.pushUrl) {
          syncNoteUrl(note.path, opts.headingId)
        } else {
          // 首次通过非规范 URL（如缺 .md）进入时用 replaceState 规范化地址栏
          const currentNoteParam = new URLSearchParams(location.search).get('note')
          if (currentNoteParam && currentNoteParam !== note.path) {
            const normalizedUrl = `/?note=${encodeURIComponent(note.path)}${
              opts.headingId ? `#${encodeURIComponent(opts.headingId)}` : location.hash
            }`
            history.replaceState(null, '', normalizedUrl)
          }
        }
        setSyncTime(formatTime(new Date()))
      } catch (err) {
        if (source === 'user') {
          navGateRef.current.rollbackUserNavigation(ticket)
        }
        console.error('[obsidian-preview] load note failed:', err)
      }
    },
    [findHeadingInArticle],
  )

  const refreshNotesList = useCallback(async (): Promise<{
    pathsChanged: boolean
    metaChanged: boolean
  }> => {
    const token = listGuardRef.current.next()
    try {
      const nextNotes = await fetchNotes()
      if (!listGuardRef.current.isCurrent(token)) {
        return { pathsChanged: false, metaChanged: false }
      }
      const nextPathSig = nextNotes.map((n) => n.path).join('\0')
      const nextListSig = nextNotes.map((n) => `${n.path}\0${n.bytes}\0${n.mtime}`).join('\n')
      const pathsChanged = nextPathSig !== lastPathSigRef.current
      const metaChanged = nextListSig !== lastListSigRef.current
      if (!pathsChanged && !metaChanged) {
        return { pathsChanged: false, metaChanged: false }
      }
      lastPathSigRef.current = nextPathSig
      lastListSigRef.current = nextListSig
      setNotes(nextNotes)
      // 仅路径集合变化时更新 notePaths，避免无关笔记编辑引起正文双链无谓重算
      if (pathsChanged) {
        setNotePaths(nextNotes.map((n) => n.path))
      }
      return { pathsChanged, metaChanged }
    } catch (err) {
      console.error('[obsidian-preview] load notes list failed:', err)
      return { pathsChanged: false, metaChanged: false }
    }
  }, [])

  const handleBackgroundSync = useCallback(
    async (opts: { refreshList: boolean; refreshNote: boolean; ts?: number }) => {
      if (opts.refreshList) {
        await refreshNotesList()
      }
      const targetPath = navGateRef.current.getDesiredPath()
      if (opts.refreshNote && targetPath && targetPath === navGateRef.current.getLoadedPath()) {
        await openNote(targetPath, {
          source: 'background',
          preserveScroll: true,
          useEtag: true,
        })
      }
      if (opts.ts !== undefined) {
        setSyncTime(formatTime(new Date(opts.ts)))
      }
    },
    [refreshNotesList, openNote],
  )

  const syncFromLocation = useCallback(() => {
    const params = new URLSearchParams(location.search)
    const noteParam = params.get('note')
    const headingId = safeDecodeHash(location.hash)
    setMobileDrawer('none')
    if (noteParam) {
      void openNote(noteParam, { pushUrl: false, headingId })
    } else {
      showHome(false)
    }
  }, [openNote, showHome])

  // 启动加载、popstate 同步与 SSE 实时推送
  useEffect(() => {
    const syncClient = new VaultSyncClient({
      onStatusChange: (status) => setSyncStatus(status),
      onChange: (payload) => {
        const targetPath = navGateRef.current.getDesiredPath()
        const needListRefresh = payload.structural || payload.paths.length === 0
        const needNoteRefresh =
          targetPath !== null &&
          (payload.structural || payload.paths.length === 0 || payload.paths.includes(targetPath))
        void handleBackgroundSync({
          refreshList: needListRefresh,
          refreshNote: needNoteRefresh,
          ts: payload.ts,
        })
      },
      onReconnect: () => {
        void handleBackgroundSync({ refreshList: true, refreshNote: true })
      },
      onPollTick: () => {
        void handleBackgroundSync({ refreshList: true, refreshNote: true })
      },
    })

    let cancelled = false
    void refreshNotesList().then(() => {
      if (cancelled) return
      syncFromLocation()
      syncClient.start()
    })

    const onPopState = () => syncFromLocation()
    window.addEventListener('popstate', onPopState)
    return () => {
      cancelled = true
      window.removeEventListener('popstate', onPopState)
      syncClient.stop()
    }
  }, [handleBackgroundSync, refreshNotesList, syncFromLocation])

  useEffect(() => {
    if (!isMobile) setMobileDrawer('none')
  }, [isMobile])

  const closeMobileDrawer = useCallback(() => {
    setMobileDrawer('none')
  }, [])

  // 全局快捷键：Cmd/Ctrl+K 快搜，Cmd/Ctrl+Shift+F 全文搜索
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return
      const mod = ev.metaKey || ev.ctrlKey
      if (mod && ev.key.toLowerCase() === 'k') {
        ev.preventDefault()
        setMobileDrawer('none')
        setQuickOpen((prev) => !prev)
      } else if (mod && ev.shiftKey && ev.key.toLowerCase() === 'f') {
        ev.preventDefault()
        if (isMobile) setMobileDrawer('left')
        else setLeftCollapsed(false)
        setSidebarTab('search')
        setSearchFocusSeq((n) => n + 1)
      } else if (ev.key === 'Escape') {
        setQuickOpen(false)
        setMobileDrawer('none')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isMobile])

  const handleToggleFolder = useCallback((folderPath: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folderPath)) next.delete(folderPath)
      else next.add(folderPath)
      saveExpandedFolders(next)
      return next
    })
  }, [])

  const handleExpandAll = useCallback(() => {
    const all = new Set(collectAllFolderPaths(buildNoteTree(notes)))
    saveExpandedFolders(all)
    setExpandedFolders(all)
  }, [notes])

  const handleCollapseAll = useCallback(() => {
    const empty = new Set<string>()
    saveExpandedFolders(empty)
    setExpandedFolders(empty)
  }, [])

  const effectiveLeftCollapsed = isMobile ? mobileDrawer !== 'left' : leftCollapsed
  const defaultRightCollapsed = isTablet
  const rightCollapsed = rightCollapsedOverride ?? defaultRightCollapsed
  const effectiveRightCollapsed = isMobile ? mobileDrawer !== 'right' : rightCollapsed

  return (
    <div id="app" className="app-shell">
      {isMobile && mobileDrawer !== 'none' ? (
        <div className="drawer-backdrop" aria-hidden="true" onClick={closeMobileDrawer} />
      ) : null}

      <Sidebar
        collapsed={effectiveLeftCollapsed}
        activeTab={sidebarTab}
        searchFocusSeq={searchFocusSeq}
        notes={notes}
        currentPath={currentPath}
        expandedFolders={expandedFolders}
        scrollActiveSeq={scrollActiveSeq}
        onGoHome={() => {
          closeMobileDrawer()
          showHome(true)
        }}
        onOpenQuickSwitcher={() => {
          closeMobileDrawer()
          setQuickOpen(true)
        }}
        onTabChange={(tab) => {
          setSidebarTab(tab)
          if (tab === 'search') {
            if (isMobile) setMobileDrawer('left')
            else setLeftCollapsed(false)
            setSearchFocusSeq((n) => n + 1)
          }
        }}
        onToggleFolder={handleToggleFolder}
        onExpandAll={handleExpandAll}
        onCollapseAll={handleCollapseAll}
        onOpenNote={(path, extra) => {
          closeMobileDrawer()
          void openNote(path, {
            pushUrl: true,
            line: extra?.line,
            highlightText: extra?.highlightText,
            fallbackQuery: extra?.fallbackQuery,
            caseSensitive: extra?.caseSensitive,
          })
        }}
      />

      <NoteView
        notes={notes}
        viewMode={viewMode}
        currentPath={currentPath}
        note={notePayload}
        renderedHtml={rendered.html}
        frontmatterHighlight={frontmatterHighlight}
        syncStatus={syncStatus}
        syncTime={syncTime}
        readerScrollRef={readerScrollRef}
        articleContentRef={articleContentRef}
        onScroll={updateTocActive}
        onToggleLeft={() => {
          if (isMobile) setMobileDrawer((d) => (d === 'left' ? 'none' : 'left'))
          else setLeftCollapsed((v) => !v)
        }}
        onToggleRight={() => {
          if (isMobile) setMobileDrawer((d) => (d === 'right' ? 'none' : 'right'))
          else setRightCollapsedOverride((v) => !(v ?? defaultRightCollapsed))
        }}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onGoHome={() => showHome(true)}
        onOpenNote={(path, headingId) => {
          closeMobileDrawer()
          void openNote(path, { pushUrl: true, headingId })
        }}
      />

      <TocSidebar
        collapsed={effectiveRightCollapsed}
        headings={rendered.headings}
        activeHeadingId={activeHeadingId}
        onJumpToHeading={(id) => {
          setActiveHeadingId(id)
          if (isMobile) closeMobileDrawer()
          findHeadingInArticle(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }}
      />

      <QuickSwitcher
        open={quickOpen}
        notes={notes}
        onClose={() => setQuickOpen(false)}
        onSelect={(path) => {
          closeMobileDrawer()
          void openNote(path, { pushUrl: true })
        }}
      />
    </div>
  )
}
