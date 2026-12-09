import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { normalizeTagQuery } from '../../src/tag-syntax.ts'
import {
  buildGraphUrl,
  buildNoteUrl,
  buildTagUrl,
  urlTagForNoteNavigation,
  createLatestRequestGuard,
  createNoteNavigationGate,
  fetchBacklinks,
  fetchGraph,
  fetchNote,
  fetchNotes,
  fetchTags,
  safeDecodeHash,
  type BacklinkItem,
  type NoteListItem,
  type NotePayload,
  type TagEntryItem,
  type VaultGraphPayload,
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

function syncNoteUrl(path: string, headingId?: string, tag?: string | null): void {
  const currentTag = tag !== undefined ? tag : new URLSearchParams(location.search).get('tag')
  const nextUrl = buildNoteUrl(path, currentTag, headingId)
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

interface OpenNoteOptions {
  source?: 'user' | 'background'
  pushUrl?: boolean
  preserveScroll?: boolean
  useEtag?: boolean
  headingId?: string
  line?: number
  highlightText?: string
  fallbackQuery?: string
  caseSensitive?: boolean
  /** 仅从标签面板的笔记清单进入时保留 URL 上的 tag */
  preserveTag?: boolean
  /** 本次导航来自 URL 同步（深链 / 前进后退），此时 URL 上的 tag 是用户意图 */
  fromUrl?: boolean
  /** 由调用方统一刷新反链时跳过 openNote 内部二次请求 */
  skipBacklinksRefresh?: boolean
}

export function App() {
  const isMobile = useMediaQuery(MOBILE_MEDIA_QUERY)
  const isTablet = useMediaQuery(TABLET_MEDIA_QUERY)
  const [theme, setTheme] = useState<'dark' | 'light'>(() => loadInitialTheme())
  const [leftCollapsed, setLeftCollapsed] = useState(false)
  // null = 跟随断点默认（平板收起）；用户手动切换后固定为显式值，跨断点不再被覆盖
  const [rightCollapsedOverride, setRightCollapsedOverride] = useState<boolean | null>(null)
  const [mobileDrawer, setMobileDrawer] = useState<'none' | 'left' | 'right'>('none')
  const [sidebarTab, setSidebarTab] = useState<'files' | 'search' | 'tags'>('files')
  const [tags, setTags] = useState<TagEntryItem[]>([])
  const [tagsLoaded, setTagsLoaded] = useState(false)
  // 是否已成功拿到过标签：用于区分「首次加载失败」与「后台刷新抖动」
  const hasTagsRef = useRef(false)
  const [tagsError, setTagsError] = useState<string | null>(null)
  const [activeTag, setActiveTag] = useState<string | null>(null)
  const [searchFocusSeq, setSearchFocusSeq] = useState(0)
  const [quickOpen, setQuickOpen] = useState(false)

  const [notes, setNotes] = useState<NoteListItem[]>([])
  const [notePaths, setNotePaths] = useState<string[]>([])
  // 首次加载失败时的错误态（已有数据后后台刷新失败只记日志，不打断浏览）
  const [notesError, setNotesError] = useState<string | null>(null)
  const hasNotesRef = useRef(false)
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => loadExpandedFolders())
  const [scrollActiveSeq, setScrollActiveSeq] = useState(0)

  const [viewMode, setViewMode] = useState<'home' | 'note' | 'deleted' | 'graph'>('home')
  const [currentPath, setCurrentPath] = useState<string | null>(null)
  const [notePayload, setNotePayload] = useState<NotePayload | null>(null)
  const [noteError, setNoteError] = useState<string | null>(null)
  const noteRetryRef = useRef<{ path: string; opts: OpenNoteOptions } | null>(null)
  const [backlinks, setBacklinks] = useState<BacklinkItem[]>([])
  const [backlinksError, setBacklinksError] = useState<string | null>(null)
  // 最近一次成功拿到反链的笔记路径：用于区分首次加载失败与后台刷新抖动
  const backlinksLoadedPathRef = useRef<string | null>(null)
  const [graph, setGraph] = useState<VaultGraphPayload | null>(null)
  const [graphError, setGraphError] = useState<string | null>(null)
  const hasGraphRef = useRef(false)
  const graphEtagRef = useRef<string | undefined>(undefined)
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
  const tagGuardRef = useRef(createLatestRequestGuard())
  const backlinkGuardRef = useRef(createLatestRequestGuard())
  const graphGuardRef = useRef(createLatestRequestGuard())
  const lastPathSigRef = useRef('')
  const lastListSigRef = useRef('')
  const currentPathRef = useRef<string | null>(null)
  const lastNotePathRef = useRef<string | null>(null)
  const [lastNotePath, setLastNotePath] = useState<string | null>(null)
  const viewModeRef = useRef<'home' | 'note' | 'deleted' | 'graph'>('home')
  viewModeRef.current = viewMode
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

  /**
   * 回到首页。clearTag=true 表示用户主动回首页（点品牌按钮 / 返回最近笔记），
   * 此时丢弃标签筛选；从 URL 同步（syncFromLocation）进来的首页不动 activeTag，
   * 否则 `?tag=xxx` 深链刚设上的标签会被立刻清掉。
   */
  const showHome = useCallback((pushUrl: boolean, clearTag = true) => {
    const ticket = navGateRef.current.beginUserNavigation(null)
    navGateRef.current.markLoaded(null, ticket)
    backlinkGuardRef.current.next()
    backlinksLoadedPathRef.current = null
    currentPathRef.current = null
    currentEtagRef.current = null
    noteRetryRef.current = null
    setCurrentPath(null)
    setNotePayload(null)
    setNoteError(null)
    setBacklinks([])
    setBacklinksError(null)
    setFrontmatterHighlight(null)
    setScrollAction(null)
    setViewMode('home')
    setActiveHeadingId(null)
    lastNotePathRef.current = null
    setLastNotePath(null)
    if (clearTag) setActiveTag(null)
    if (readerScrollRef.current) readerScrollRef.current.scrollTop = 0
    document.title = 'Obsidian Vault Preview'
    if (pushUrl) {
      history.pushState(null, '', '/')
    }
  }, [])

  /** 切到全局关系图谱；保留最近阅读笔记路径用于高亮及再次切回 */
  const showGraph = useCallback((pushUrl: boolean) => {
    if (currentPathRef.current) {
      lastNotePathRef.current = currentPathRef.current
      setLastNotePath(currentPathRef.current)
    }
    const ticket = navGateRef.current.beginUserNavigation(null)
    navGateRef.current.markLoaded(null, ticket)
    backlinkGuardRef.current.next()
    backlinksLoadedPathRef.current = null
    currentPathRef.current = null
    currentEtagRef.current = null
    noteRetryRef.current = null
    setCurrentPath(null)
    setNotePayload(null)
    setNoteError(null)
    setBacklinks([])
    setBacklinksError(null)
    setFrontmatterHighlight(null)
    setScrollAction(null)
    setViewMode('graph')
    setActiveHeadingId(null)
    document.title = '关系图谱 — Obsidian Vault'
    if (pushUrl) {
      const nextUrl = buildGraphUrl(new URLSearchParams(location.search).get('tag'))
      if (location.pathname + location.search + location.hash !== nextUrl) {
        history.pushState(null, '', nextUrl)
      }
    }
  }, [])

  /** 关系图谱增量刷新（带 If-None-Match 304 跳过无变化重绘） */
  const refreshGraph = useCallback(async (opts: { background?: boolean } = {}): Promise<void> => {
    const token = graphGuardRef.current.next()
    try {
      const res = await fetchGraph(graphEtagRef.current)
      if (!graphGuardRef.current.isCurrent(token)) return
      if (res.status === 'not-modified') {
        setGraphError(null)
        return
      }
      graphEtagRef.current = res.etag ?? undefined
      hasGraphRef.current = true
      setGraph(res.graph)
      setGraphError(null)
    } catch (err) {
      console.error('[obsidian-preview] load graph failed:', err)
      if (!graphGuardRef.current.isCurrent(token)) return
      if (opts.background && hasGraphRef.current) return
      setGraphError(err instanceof Error ? err.message : '加载关系图谱失败')
    }
  }, [])

  /** 反链随笔记加载与变更事件刷新；服务端有按文件缓存，后台偶发失败保留旧数据 */
  const refreshBacklinks = useCallback(
    async (path: string, opts: { background?: boolean } = {}): Promise<void> => {
      const token = backlinkGuardRef.current.next()
      try {
        const next = await fetchBacklinks(path)
        if (!backlinkGuardRef.current.isCurrent(token)) return
        backlinksLoadedPathRef.current = path
        setBacklinks(next)
        setBacklinksError(null)
      } catch (err) {
        if (!backlinkGuardRef.current.isCurrent(token)) return
        console.error('[obsidian-preview] load backlinks failed:', err)
        if (opts.background && backlinksLoadedPathRef.current === path) return
        setBacklinksError(err instanceof Error ? err.message : '加载反向链接失败')
      }
    },
    [],
  )

  const openNote = useCallback(
    async (path: string, opts: OpenNoteOptions = {}) => {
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
          backlinkGuardRef.current.next()
          backlinksLoadedPathRef.current = null
          currentPathRef.current = path
          currentEtagRef.current = null
          noteRetryRef.current = null
          navGateRef.current.markLoaded(path, ticket)
          setCurrentPath(path)
          setNotePayload(null)
          setNoteError(null)
          setBacklinks([])
          setBacklinksError(null)
          setFrontmatterHighlight(null)
          setScrollAction(null)
          setViewMode('deleted')
          setActiveHeadingId(null)
          if (readerScrollRef.current) readerScrollRef.current.scrollTop = 0
          document.title = '笔记不存在 — Obsidian Vault'
          if (opts.pushUrl) {
            if (!opts.preserveTag) {
              setActiveTag(null)
              setSidebarTab((tab) => (tab === 'tags' ? 'files' : tab))
            }
            syncNoteUrl(path, undefined, opts.preserveTag ? undefined : null)
          }
          return
        }

        const note = result.note
        const pathChanged = currentPathRef.current !== note.path
        const prevScrollTop = readerScrollRef.current?.scrollTop ?? 0
        currentPathRef.current = note.path
        lastNotePathRef.current = note.path
        setLastNotePath(note.path)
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
        // 仅用户主动打开成功时清除旧导航错误，后台刷新当前笔记不抹掉用户切别篇失败的横幅
        if (source === 'user') {
          setNoteError(null)
          noteRetryRef.current = null
        }
        // 切换笔记时清掉上一篇的反链，避免等待期间闪现旧数据；同笔记静默刷新则保留
        if (pathChanged) {
          backlinksLoadedPathRef.current = null
          setBacklinks([])
          setBacklinksError(null)
        }
        if (!opts.skipBacklinksRefresh) {
          void refreshBacklinks(note.path, { background: source === 'background' })
        }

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
          const urlTag = urlTagForNoteNavigation(
            opts.preserveTag ? 'tag-panel' : 'other',
            location.href,
            opts.fromUrl,
          )
          // URL 与左栏筛选必须同步：清掉 URL 的 tag 时，activeTag 也要一起清
          setActiveTag(urlTag)
          if (!urlTag) setSidebarTab((tab) => (tab === 'tags' ? 'files' : tab))
          syncNoteUrl(note.path, opts.headingId, opts.preserveTag ? undefined : null)
        } else {
          // 首次通过非规范 URL（如缺 .md）进入时用 replaceState 规范化地址栏
          const currentNoteParam = new URLSearchParams(location.search).get('note')
          if (currentNoteParam && currentNoteParam !== note.path) {
            const normalizedUrl = buildNoteUrl(
              note.path,
              urlTagForNoteNavigation(
                opts.preserveTag ? 'tag-panel' : 'other',
                location.href,
                opts.fromUrl,
              ),
              opts.headingId,
            )
            history.replaceState(null, '', normalizedUrl + (opts.headingId ? '' : location.hash))
          }
        }
        setSyncTime(formatTime(new Date()))
      } catch (err) {
        if (source === 'user' && navGateRef.current.canCommit(ticket)) {
          navGateRef.current.rollbackUserNavigation(ticket)
          // 仅当前最新导航失败时展示可重试错误态，避免晚到的过期请求污染新切开的笔记
          noteRetryRef.current = { path, opts }
          setNoteError(err instanceof Error ? err.message : '读取笔记失败')
        }
        console.error('[obsidian-preview] load note failed:', err)
      }
    },
    [findHeadingInArticle, refreshBacklinks],
  )

  /** 笔记加载失败后的重试：原样回放用户当时的导航参数（保留深链/锚点/标签筛选/高亮） */
  const retryOpenNote = useCallback(() => {
    const saved = noteRetryRef.current
    setNoteError(null)
    if (saved) void openNote(saved.path, saved.opts)
  }, [openNote])

  // 标签独立刷新：笔记内容（非结构性）变更也要重取，否则改 frontmatter/tags 或正文 #tag
  // 后左栏标签面板不会更新。用独立的 guard，避免与笔记列表刷新互相作废。
  const refreshTags = useCallback(async (): Promise<void> => {
    const token = tagGuardRef.current.next()
    try {
      const nextTags = await fetchTags()
      if (!tagGuardRef.current.isCurrent(token)) return
      setTags(nextTags)
      hasTagsRef.current = true
      setTagsLoaded(true)
      setTagsError(null)
    } catch (err) {
      console.error('[obsidian-preview] load tags failed:', err)
      // 过期请求的失败不能覆盖新请求的结果
      if (!tagGuardRef.current.isCurrent(token)) return
      setTagsLoaded(true)
      // 已有数据时，后台刷新的瞬时失败只记日志，不要把用户正在看的标签面板换成错误页
      setTagsError((prev) => {
        if (hasTagsRef.current) return null
        return prev ?? (err instanceof Error ? err.message : '加载标签失败')
      })
    }
  }, [])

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
      hasNotesRef.current = true
      setNotesError(null)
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
      // 过期请求的失败不能覆盖新请求的结果；已有数据时后台刷新失败也只记日志
      if (!listGuardRef.current.isCurrent(token)) {
        return { pathsChanged: false, metaChanged: false }
      }
      if (!hasNotesRef.current) {
        setNotesError(err instanceof Error ? err.message : '加载笔记列表失败')
      }
      return { pathsChanged: false, metaChanged: false }
    }
  }, [])

  const handleBackgroundSync = useCallback(
    async (opts: {
      refreshList: boolean
      refreshNote: boolean
      refreshTags?: boolean
      refreshGraph?: boolean
      ts?: number
    }) => {
      if (opts.refreshTags) {
        void refreshTags()
      }
      if (opts.refreshGraph) {
        void refreshGraph({ background: true })
      }
      if (opts.refreshList) {
        await refreshNotesList()
      }
      const targetPath = navGateRef.current.getDesiredPath()
      if (opts.refreshNote && targetPath && targetPath === navGateRef.current.getLoadedPath()) {
        await openNote(targetPath, {
          source: 'background',
          preserveScroll: true,
          useEtag: true,
          skipBacklinksRefresh: Boolean(opts.refreshTags),
        })
      }
      // 任何笔记的链接改动都可能影响当前笔记的反链；仅在仍停留在已加载笔记且未删除时刷一次
      if (opts.refreshTags) {
        const loaded = navGateRef.current.getLoadedPath()
        if (loaded && loaded === navGateRef.current.getDesiredPath() && currentEtagRef.current) {
          void refreshBacklinks(loaded, { background: true })
        }
      }
      if (opts.ts !== undefined) {
        setSyncTime(formatTime(new Date(opts.ts)))
      }
    },
    [refreshNotesList, refreshTags, refreshGraph, refreshBacklinks, openNote],
  )

  const syncFromLocation = useCallback(() => {
    const params = new URLSearchParams(location.search)
    const viewParam = params.get('view')
    const noteParam = params.get('note')
    const tagParam = params.get('tag')
    const headingId = safeDecodeHash(location.hash)
    // 与 TagPanel / 后端同一口径：`/?tag=%23`、`/?tag=/` 这类退化值不算有标签
    const normalizedTag = normalizeTagQuery(tagParam)
    const hasTag = normalizedTag !== ''
    const isGraphView = viewParam === 'graph'
    // 移动端直接打开 /?tag=xxx（不带 note 且非图谱）时，结果全在左栏抽屉里，不弹出来用户什么都看不到
    setMobileDrawer(
      hasTag && !noteParam && !isGraphView && matchesMedia(MOBILE_MEDIA_QUERY) ? 'left' : 'none',
    )
    setActiveTag(hasTag ? normalizedTag : null)
    if (hasTag) {
      setSidebarTab('tags')
      // 桌面端也要把左栏展开，否则前进/后退回到 /?tag=xxx 时结果被折叠在侧栏里看不到
      if (!matchesMedia(MOBILE_MEDIA_QUERY)) setLeftCollapsed(false)
    } else if (noteParam || isGraphView) {
      // 后退丢掉 tag 时，别把用户留在空的「标签」tab 上
      setSidebarTab((tab) => (tab === 'tags' ? 'files' : tab))
    }
    if (isGraphView) {
      showGraph(false)
    } else if (noteParam) {
      void openNote(noteParam, { pushUrl: false, headingId, fromUrl: true })
    } else {
      showHome(false, tagParam === null)
    }
  }, [openNote, showGraph, showHome])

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
          // 任何变更都可能改写 tags/#tag 或双链，标签与图谱一律重取（服务端有缓存 + 304 兜底）
          refreshTags: true,
          refreshGraph: true,
          ts: payload.ts,
        })
      },
      onReconnect: () => {
        void handleBackgroundSync({
          refreshList: true,
          refreshNote: true,
          refreshTags: true,
          refreshGraph: true,
        })
      },
      onPollTick: () => {
        void handleBackgroundSync({
          refreshList: true,
          refreshNote: true,
          refreshTags: true,
          refreshGraph: true,
        })
      },
    })

    let cancelled = false
    // 标签与图谱均不阻塞首屏：并行发起，笔记列表就绪后立即打开目标视图
    void refreshTags()
    void refreshGraph()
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
  }, [handleBackgroundSync, refreshNotesList, refreshTags, refreshGraph, syncFromLocation])

  useEffect(() => {
    if (!isMobile) setMobileDrawer('none')
  }, [isMobile])

  const closeMobileDrawer = useCallback(() => {
    setMobileDrawer('none')
  }, [])

  const toggleGraphView = useCallback(() => {
    closeMobileDrawer()
    if (viewModeRef.current === 'graph') {
      const prev = lastNotePathRef.current
      if (prev) void openNote(prev, { pushUrl: true })
      else showHome(true)
    } else {
      showGraph(true)
    }
  }, [closeMobileDrawer, openNote, showGraph, showHome])

  // 全局快捷键：Cmd/Ctrl+K 快搜，Cmd/Ctrl+Shift+F 全文搜索，Cmd/Ctrl+G 关系图谱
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
      } else if (mod && !ev.shiftKey && ev.key.toLowerCase() === 'g') {
        ev.preventDefault()
        toggleGraphView()
      } else if (ev.key === 'Escape') {
        setQuickOpen(false)
        setMobileDrawer('none')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isMobile, toggleGraphView])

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

  const handleSelectTag = useCallback(
    (tag: string | null) => {
      setActiveTag(tag)
      if (tag) {
        if (isMobile) setMobileDrawer('left')
        else setLeftCollapsed(false)
        setSidebarTab('tags')
      }
      const nextUrl = buildTagUrl(
        tag,
        currentPathRef.current,
        activeHeadingId,
        viewModeRef.current === 'graph' ? 'graph' : null,
      )
      // 必须把 hash 一并比较，否则带锚点的地址永远「不相等」，每次点击都重复压历史
      if (location.pathname + location.search + location.hash !== nextUrl) {
        history.pushState(null, '', nextUrl)
      }
    },
    [isMobile, activeHeadingId],
  )

  const handleOpenNoteDirect = useCallback(
    (path: string, headingId?: string) => {
      closeMobileDrawer()
      void openNote(path, { pushUrl: true, headingId })
    },
    [closeMobileDrawer, openNote],
  )

  const handleOpenLocalNote = useCallback(
    (path: string) => {
      closeMobileDrawer()
      void openNote(path, { pushUrl: true })
    },
    [closeMobileDrawer, openNote],
  )

  const effectiveLeftCollapsed = isMobile ? mobileDrawer !== 'left' : leftCollapsed
  const defaultRightCollapsed = isTablet
  const rightCollapsed = rightCollapsedOverride ?? defaultRightCollapsed
  // 全局图谱视图下无大纲与局部图谱，自动收起右栏把完整画布空间还给图谱
  const effectiveRightCollapsed =
    viewMode === 'graph' ? true : isMobile ? mobileDrawer !== 'right' : rightCollapsed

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
        notesError={notesError}
        tags={tags}
        tagsLoaded={tagsLoaded}
        tagsError={tagsError}
        onRetryTags={() => {
          // 立刻给用户反馈：清错误、回到加载态，再发请求
          setTagsError(null)
          setTagsLoaded(false)
          void refreshTags()
        }}
        onRetryNotes={() => {
          setNotesError(null)
          void refreshNotesList()
        }}
        activeTag={activeTag}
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
        onSelectTag={handleSelectTag}
        onOpenTagNote={(path) => {
          closeMobileDrawer()
          void openNote(path, { pushUrl: true, preserveTag: true })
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
        notesError={notesError}
        onRetryNotes={() => {
          setNotesError(null)
          void refreshNotesList()
        }}
        viewMode={viewMode}
        currentPath={currentPath}
        note={notePayload}
        noteError={noteError}
        onRetryNote={retryOpenNote}
        backlinks={backlinks}
        backlinksError={backlinksError}
        onRetryBacklinks={() => {
          const path = currentPathRef.current
          if (path) {
            setBacklinksError(null)
            void refreshBacklinks(path)
          }
        }}
        graph={graph}
        graphError={graphError}
        onRetryGraph={() => {
          setGraphError(null)
          graphEtagRef.current = undefined
          void refreshGraph()
        }}
        activeGraphNotePath={currentPath ?? lastNotePath}
        theme={theme}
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
        onToggleGraph={toggleGraphView}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onGoHome={() => showHome(true)}
        onOpenTag={handleSelectTag}
        onOpenNote={handleOpenNoteDirect}
      />

      <TocSidebar
        collapsed={effectiveRightCollapsed}
        headings={rendered.headings}
        activeHeadingId={activeHeadingId}
        currentPath={viewMode === 'note' ? currentPath : null}
        graph={graph}
        graphError={graphError}
        theme={theme}
        onRetryGraph={() => {
          setGraphError(null)
          graphEtagRef.current = undefined
          void refreshGraph()
        }}
        onOpenNote={handleOpenLocalNote}
        onOpenTag={handleSelectTag}
        onOpenGlobalGraph={() => {
          closeMobileDrawer()
          showGraph(true)
        }}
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
