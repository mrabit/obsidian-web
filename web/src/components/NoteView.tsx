import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  Component,
  Fragment,
  Suspense,
  lazy,
} from 'react'
import {
  fetchShareLink,
  type BacklinkItem,
  type NoteListItem,
  type NotePayload,
  type VaultGraphPayload,
} from '../api.ts'
import { copyTextWithFallback } from '../clipboard.ts'
import { slugifyHeading } from '../markdown.ts'
import type { FrontmatterHighlight } from '../searchHighlight.ts'
import type { SyncStatus } from '../sync.ts'
import { normalizeFrontmatterTag, splitFrontmatterTagValue } from '../../../src/tag-syntax.ts'

const LazyGlobalGraphView = lazy(() =>
  import('./GlobalGraphView.tsx').then((m) => ({ default: m.GlobalGraphView })),
)

interface GraphErrorBoundaryState {
  error: Error | null
}

/** 兜底懒加载图谱 chunk 404（服务发版后旧页未刷新）或瞬态网络异常，避免白屏崩溃 */
class GraphErrorBoundary extends Component<{ children: ReactNode }, GraphErrorBoundaryState> {
  state: GraphErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): GraphErrorBoundaryState {
    return { error }
  }

  render() {
    if (this.state.error) {
      return (
        <section className="graph-stage graph-stage-state" aria-label="关系图谱">
          <div className="load-error-banner" role="alert">
            <p>关系图谱模块加载失败（服务可能已更新，请刷新页面）</p>
            <button
              type="button"
              className="text-btn"
              onClick={() => {
                if (
                  typeof window !== 'undefined' &&
                  typeof window.location?.reload === 'function'
                ) {
                  window.location.reload()
                } else {
                  this.setState({ error: null })
                }
              }}
            >
              刷新页面
            </button>
          </div>
        </section>
      )
    }
    return this.props.children
  }
}

function preferredScrollBehavior(): ScrollBehavior {
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return 'auto'
  }
  return 'smooth'
}

export interface NoteViewProps {
  notes: NoteListItem[]
  /** 首次加载笔记列表失败的错误信息（已有数据时为 null） */
  notesError: string | null
  onRetryNotes: () => void
  viewMode: 'home' | 'note' | 'deleted' | 'graph'
  currentPath: string | null
  note: NotePayload | null
  /** 用户主动打开笔记但加载失败：显示可重试横幅，正文保留回滚前的旧笔记 */
  noteError: string | null
  onRetryNote: () => void
  backlinks: BacklinkItem[]
  backlinksError: string | null
  onRetryBacklinks: () => void
  graph: VaultGraphPayload | null
  graphError: string | null
  onRetryGraph: () => void
  activeGraphNotePath?: string | null
  theme: 'dark' | 'light'
  renderedHtml: string
  frontmatterHighlight: FrontmatterHighlight | null
  syncStatus: SyncStatus
  syncTime: string
  readerScrollRef: RefObject<HTMLElement | null>
  articleContentRef: RefObject<HTMLDivElement | null>
  onScroll: () => void
  leftExpanded?: boolean
  rightExpanded?: boolean
  shareEnabled?: boolean
  onToggleLeft: () => void
  onToggleRight: () => void
  onToggleGraph: () => void
  onToggleTheme: () => void
  onGoHome: () => void
  onOpenNote: (path: string, headingId?: string) => void
  onOpenTag: (tag: string) => void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function noteName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '')
}

const BACKLINK_KIND_LABEL: Record<BacklinkItem['kind'], string> = {
  wikilink: '双链',
  embed: '嵌入',
  'md-link': '链接',
}

/** 安全解码锚点文本，非法百分号序列原样返回 */
function safeDecodeFragment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/** 按 id 精确查找正文内元素（与 App 的 findHeadingInArticle 同一口径） */
function findElementById(container: HTMLElement, id: string): HTMLElement | null {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    const found = container.querySelector(`[id="${CSS.escape(id)}"]`)
    return found instanceof HTMLElement ? found : null
  }
  for (const el of container.querySelectorAll('[id]')) {
    if (el instanceof HTMLElement && el.id === id) return el
  }
  return null
}

function formatMtime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function renderHighlightedPiece(text: string, highlight: FrontmatterHighlight | null) {
  if (!highlight || !highlight.query) return text
  const hay = highlight.caseSensitive ? text : text.toLowerCase()
  const needle = highlight.caseSensitive ? highlight.query : highlight.query.toLowerCase()
  const idx = hay.indexOf(needle)
  if (idx === -1) return text
  return (
    <>
      {text.slice(0, idx)}
      <mark className="search-hit-mark">{text.slice(idx, idx + highlight.query.length)}</mark>
      {text.slice(idx + highlight.query.length)}
    </>
  )
}

/** 与后端一致：只有 tags/tag 这两个键的值算标签 */
const FRONTMATTER_TAG_KEYS = new Set(['tags', 'tag'])

/**
 * 与后端 normalizeTag 口径一致：去掉前导 # 与尾部 /，拒绝前导 / 与纯数字。
 * 返回空串表示这个值不是可点标签。
 */
/**
 * frontmatter 值的渲染：键是 tags/tag 时，每个合法标签渲染成可点胶囊；
 * 非法片段（被字符集校验拒绝）与普通值一样按原文显示，避免信息静默丢失。
 */
function renderFrontmatterValue(
  key: string,
  value: unknown,
  rowHighlight: FrontmatterHighlight | null,
  onOpenTag?: (tag: string) => void,
): React.ReactNode[] {
  const isTagKey = FRONTMATTER_TAG_KEYS.has(key.toLowerCase())
  const scalar = typeof value === 'string' || typeof value === 'number'
  // 非 string|number 标量（true / null 等）按原文显示，不能被当成标签后静默变成空行
  if (!isTagKey || !onOpenTag || !scalar) {
    return [renderHighlightedPiece(String(value ?? ''), rowHighlight)]
  }
  return splitFrontmatterTagValue(value).map((raw, i) => {
    const tag = normalizeFrontmatterTag(raw)
    if (!tag) return <span key={i}>{renderHighlightedPiece(raw, rowHighlight)}</span>
    return (
      <button
        key={i}
        type="button"
        className="fm-pill tag-pill"
        data-tag={tag}
        title={`查看所有含 #${tag} 的笔记`}
        onClick={() => onOpenTag(tag)}
      >
        {renderHighlightedPiece(raw, rowHighlight)}
      </button>
    )
  })
}

export function FrontmatterPanel({
  frontmatter,
  highlight,
  onOpenTag,
}: {
  frontmatter: Record<string, unknown>
  highlight: FrontmatterHighlight | null
  onOpenTag?: (tag: string) => void
}) {
  const detailsRef = useRef<HTMLDetailsElement | null>(null)
  const entries = Object.entries(frontmatter)
  const tagHandler = onOpenTag

  useEffect(() => {
    if (highlight && detailsRef.current) {
      detailsRef.current.open = true
    }
  }, [highlight])

  if (entries.length === 0) {
    return <section id="frontmatter-panel" className="frontmatter-panel is-hidden" />
  }

  return (
    <section id="frontmatter-panel" className="frontmatter-panel">
      <details ref={detailsRef} open>
        <summary>属性 ({entries.length})</summary>
        <div className="fm-grid">
          {entries.map(([k, v]) => {
            const rowHighlight =
              highlight && (!highlight.key || highlight.key === k) ? highlight : null
            return (
              <Fragment key={k}>
                <div className="fm-key" title={k}>
                  {renderHighlightedPiece(k, rowHighlight)}
                </div>
                <div className="fm-val">
                  {Array.isArray(v) ? (
                    v.length === 0 ? (
                      <span className="muted-meta">[]</span>
                    ) : (
                      v.flatMap((item, i) => {
                        const text =
                          item !== null && typeof item === 'object'
                            ? JSON.stringify(item)
                            : String(item ?? '')
                        const scalar = typeof item === 'string' || typeof item === 'number'
                        // 数组元素本身就是一个完整标签：与后端一致，不再按逗号二次拆分
                        const tag =
                          scalar && FRONTMATTER_TAG_KEYS.has(k.toLowerCase()) && tagHandler
                            ? (normalizeFrontmatterTag(text) ?? '')
                            : ''
                        if (tag) {
                          return [
                            <button
                              key={i}
                              type="button"
                              className="fm-pill tag-pill"
                              data-tag={tag}
                              title={`查看所有含 #${tag} 的笔记`}
                              onClick={() => tagHandler?.(tag)}
                            >
                              {renderHighlightedPiece(text, rowHighlight)}
                            </button>,
                          ]
                        }
                        return [
                          <span key={i} className="fm-pill">
                            {renderHighlightedPiece(text, rowHighlight)}
                          </span>,
                        ]
                      })
                    )
                  ) : v !== null && typeof v === 'object' ? (
                    <code>{renderHighlightedPiece(JSON.stringify(v), rowHighlight)}</code>
                  ) : (
                    renderFrontmatterValue(k, v, rowHighlight, tagHandler).map((node, i) => (
                      <Fragment key={i}>{node}</Fragment>
                    ))
                  )}
                </div>
              </Fragment>
            )
          })}
        </div>
      </details>
    </section>
  )
}

export function NoteView({
  notes,
  notesError,
  onRetryNotes,
  viewMode,
  currentPath,
  note,
  noteError,
  onRetryNote,
  backlinks,
  backlinksError,
  onRetryBacklinks,
  graph,
  graphError,
  onRetryGraph,
  activeGraphNotePath = null,
  theme,
  renderedHtml,
  frontmatterHighlight,
  syncStatus,
  syncTime,
  readerScrollRef,
  articleContentRef,
  onScroll,
  leftExpanded,
  rightExpanded,
  shareEnabled = false,
  onToggleLeft,
  onToggleRight,
  onToggleGraph,
  onToggleTheme,
  onGoHome,
  onOpenNote,
  onOpenTag,
}: NoteViewProps) {
  const copyTimersRef = useRef(new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>())
  const shareUrlRef = useRef<{ path: string; url: string } | null>(null)
  const shareTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const shareClickSeqRef = useRef(0)
  const shareClickAbortRef = useRef<AbortController | null>(null)
  const currentNotePathRef = useRef<string | null>(note?.path ?? null)
  currentNotePathRef.current = note?.path ?? null
  const [shareState, setShareState] = useState<'idle' | 'copied' | 'error'>('idle')

  useEffect(() => {
    setShareState('idle')
    shareClickSeqRef.current += 1
    shareClickAbortRef.current?.abort()
    shareClickAbortRef.current = null
    if (shareTimerRef.current) {
      clearTimeout(shareTimerRef.current)
      shareTimerRef.current = null
    }
    if (!shareEnabled || viewMode !== 'note' || !note?.path) {
      shareUrlRef.current = null
      return
    }
    const targetPath = note.path
    shareUrlRef.current = null
    const ac = new AbortController()
    // 预取分享链接，保证点击复制图标时同步调用剪贴板 API（兼容 iOS Safari 用户手势限制）
    fetchShareLink(targetPath, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted && currentNotePathRef.current === targetPath) {
          shareUrlRef.current = { path: targetPath, url: `${window.location.origin}${res.urlPath}` }
        }
      })
      .catch(() => {
        // 点击时会再次兜底请求并提示失败
      })
    return () => {
      ac.abort()
      shareClickSeqRef.current += 1
      shareClickAbortRef.current?.abort()
      shareClickAbortRef.current = null
    }
  }, [shareEnabled, viewMode, note?.path])

  useEffect(
    () => () => {
      shareClickAbortRef.current?.abort()
      if (shareTimerRef.current) clearTimeout(shareTimerRef.current)
    },
    [],
  )

  const handleCopyShareLink = useCallback(async () => {
    if (!note?.path) return
    const targetPath = note.path
    const clickSeq = ++shareClickSeqRef.current
    shareClickAbortRef.current?.abort()
    shareClickAbortRef.current = null
    let url = shareUrlRef.current?.path === targetPath ? shareUrlRef.current.url : ''
    if (!url) {
      const ac = new AbortController()
      shareClickAbortRef.current = ac
      try {
        const res = await fetchShareLink(targetPath, ac.signal)
        if (
          ac.signal.aborted ||
          shareClickSeqRef.current !== clickSeq ||
          currentNotePathRef.current !== targetPath
        ) {
          return
        }
        url = `${window.location.origin}${res.urlPath}`
        shareUrlRef.current = { path: targetPath, url }
      } catch {
        if (
          ac.signal.aborted ||
          shareClickSeqRef.current !== clickSeq ||
          currentNotePathRef.current !== targetPath
        ) {
          return
        }
        setShareState('error')
        if (shareTimerRef.current) clearTimeout(shareTimerRef.current)
        shareTimerRef.current = setTimeout(() => setShareState('idle'), 2000)
        return
      } finally {
        if (shareClickAbortRef.current === ac) shareClickAbortRef.current = null
      }
    }
    const ok = await copyTextWithFallback(url)
    if (shareClickSeqRef.current !== clickSeq || currentNotePathRef.current !== targetPath) {
      return
    }
    setShareState(ok ? 'copied' : 'error')
    if (shareTimerRef.current) clearTimeout(shareTimerRef.current)
    shareTimerRef.current = setTimeout(() => setShareState('idle'), 1800)
  }, [note?.path])

  const recentNotes = useMemo(() => {
    if (viewMode !== 'home') return []
    return [...notes].sort((a, b) => b.mtime.localeCompare(a.mtime)).slice(0, 10)
  }, [notes, viewMode])

  const syncLabel =
    syncStatus === 'live' ? '实时同步' : syncStatus === 'polling' ? '轮询同步' : '重连中'
  const syncTitle = syncTime ? `${syncLabel} · ${syncTime}` : syncLabel

  const breadcrumbParts = currentPath ? currentPath.split('/') : []
  const fileName = note ? note.path.slice(note.path.lastIndexOf('/') + 1).replace(/\.md$/i, '') : ''
  const handleOpenGraphNote = useCallback((path: string) => onOpenNote(path), [onOpenNote])

  const handleContentClick = (ev: MouseEvent<HTMLDivElement>) => {
    const target = ev.target as HTMLElement
    const copyBtn = target.closest<HTMLButtonElement>('[data-copy-code]')
    if (copyBtn) {
      const code = copyBtn.closest('.code-block')?.querySelector('code')?.textContent ?? ''
      void copyTextWithFallback(code).then((ok) => {
        if (!copyBtn.isConnected) return
        const prevTimer = copyTimersRef.current.get(copyBtn)
        if (prevTimer) clearTimeout(prevTimer)
        copyBtn.textContent = ok ? '已复制' : '复制失败'
        const nextTimer = setTimeout(() => {
          copyTimersRef.current.delete(copyBtn)
          if (copyBtn.isConnected) copyBtn.textContent = '复制'
        }, 1500)
        copyTimersRef.current.set(copyBtn, nextTimer)
      })
      return
    }

    const tagPill = target.closest<HTMLAnchorElement>('a.tag-pill')
    if (tagPill && tagPill.dataset.tag) {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return
      ev.preventDefault()
      onOpenTag(tagPill.dataset.tag)
      return
    }

    const wiki = target.closest<HTMLAnchorElement>('a.wikilink')
    if (wiki && wiki.dataset.notePath) {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return
      ev.preventDefault()
      onOpenNote(wiki.dataset.notePath, wiki.dataset.noteHeading || undefined)
      return
    }

    // 本页 `#锚点` 链接：标题 id 是 slug 化的，浏览器按原文找不到；先按原 id 再按 slug 兜底
    const frag = target.closest<HTMLAnchorElement>('a[href^="#"]')
    if (frag && !frag.classList.contains('wikilink')) {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return
      const id = (frag.getAttribute('href') ?? '').slice(1)
      if (!id) return
      ev.preventDefault()
      const container = articleContentRef.current
      if (!container) return
      const el =
        findElementById(container, id) ??
        findElementById(container, slugifyHeading(safeDecodeFragment(id)))
      if (el) el.scrollIntoView({ behavior: preferredScrollBehavior(), block: 'start' })
    }
  }

  return (
    <div className="main-column">
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            id="btn-toggle-left"
            className="icon-btn"
            title="折叠/展开左侧边栏"
            aria-label="折叠/展开左侧边栏"
            aria-expanded={leftExpanded}
            onClick={onToggleLeft}
          >
            ☰
          </button>
          <nav id="breadcrumbs" className="breadcrumbs" aria-label="当前路径">
            {viewMode === 'graph' ? (
              <span className="crumb-current">关系图谱</span>
            ) : breadcrumbParts.length === 0 ? (
              <span className="crumb-current">全部笔记</span>
            ) : (
              breadcrumbParts.map((part, i) => {
                const isLast = i === breadcrumbParts.length - 1
                const label = isLast ? part.replace(/\.md$/i, '') : part
                return (
                  <Fragment key={`${i}:${part}`}>
                    {i > 0 ? <span className="crumb-sep">/</span> : null}
                    <span className={isLast ? 'crumb-current' : ''}>{label}</span>
                  </Fragment>
                )
              })
            )}
          </nav>
        </div>

        <div className="topbar-right">
          {/*
            live region 只包状态标签本身。时间每次写盘都会变，留在 region 里
            (role=status 默认 aria-atomic) 会反复朗读时间戳；挂在容器上还会让
            移动端（标签被隐藏时）回退用含时间的 title 当可访问名，所以这里
            把 role 下放到 #sync-label，时间彻底在 region 之外。
          */}
          <div id="sync-indicator" className={`sync-indicator is-${syncStatus}`} title={syncTitle}>
            <span className="sync-dot" aria-hidden="true" />
            <span id="sync-label" role="status">
              {syncLabel}
            </span>
            <span id="sync-time" className="sync-time">
              {syncTime}
            </span>
          </div>
          {shareEnabled && viewMode === 'note' && note ? (
            <button
              type="button"
              id="btn-share"
              className={`icon-btn${shareState === 'copied' ? ' is-copied' : shareState === 'error' ? ' is-error' : ''}`}
              title={
                shareState === 'copied'
                  ? '已复制访客分享链接'
                  : shareState === 'error'
                    ? '复制分享链接失败，请重试'
                    : '复制访客分享链接'
              }
              aria-label={
                shareState === 'copied'
                  ? '已复制访客分享链接'
                  : shareState === 'error'
                    ? '复制分享链接失败'
                    : '复制访客分享链接'
              }
              onClick={() => void handleCopyShareLink()}
            >
              {shareState === 'copied' ? (
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3.2 8.4l3 3 6.6-6.8" />
                </svg>
              ) : (
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M6.8 9.2l2.4-2.4" />
                  <path d="M5.6 10.4L4.4 11.6a2.3 2.3 0 0 1-3.2-3.2L3.8 5.8a2.3 2.3 0 0 1 3.2 0" />
                  <path d="M10.4 5.6l1.2-1.2a2.3 2.3 0 0 1 3.2 3.2l-2.6 2.6a2.3 2.3 0 0 1-3.2 0" />
                </svg>
              )}
            </button>
          ) : null}
          <button
            type="button"
            id="btn-graph"
            className={`icon-btn${viewMode === 'graph' ? ' is-active' : ''}`}
            title="打开/关闭关系图谱 (⌘G / Ctrl+G)"
            aria-label="关系图谱"
            aria-pressed={viewMode === 'graph'}
            onClick={onToggleGraph}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <line x1="4.4" y1="5.2" x2="10.8" y2="3.8" />
              <line x1="4.4" y1="6.4" x2="10.2" y2="11.2" />
              <line x1="12" y1="5.2" x2="11.4" y2="10.4" />
              <circle cx="3.2" cy="5.8" r="2" fill="currentColor" stroke="none" />
              <circle cx="12.2" cy="3.6" r="1.8" fill="currentColor" stroke="none" />
              <circle cx="11.2" cy="12" r="2.1" fill="currentColor" stroke="none" />
            </svg>
          </button>
          <button
            type="button"
            id="btn-theme"
            className="icon-btn"
            title="切换暗色/浅色主题"
            aria-label="切换主题"
            onClick={onToggleTheme}
          >
            ◐
          </button>
          {viewMode !== 'graph' ? (
            <button
              type="button"
              id="btn-toggle-right"
              className="icon-btn"
              title="折叠/展开右侧大纲"
              aria-label="折叠/展开右侧大纲"
              aria-expanded={rightExpanded}
              onClick={onToggleRight}
            >
              ≣
            </button>
          ) : null}
        </div>
      </header>

      {noteError ? (
        <div className="load-error-banner top-error-banner" role="alert">
          <p>读取笔记失败：{noteError}</p>
          <button type="button" className="text-btn" onClick={onRetryNote}>
            重试
          </button>
        </div>
      ) : null}

      {viewMode === 'graph' ? (
        <GraphErrorBoundary>
          <Suspense
            fallback={
              <section className="graph-stage graph-stage-state" aria-label="关系图谱">
                <p className="muted-meta">正在加载关系图谱…</p>
              </section>
            }
          >
            <LazyGlobalGraphView
              graph={graph}
              graphError={graphError}
              onRetryGraph={onRetryGraph}
              theme={theme}
              activeNotePath={activeGraphNotePath ?? currentPath}
              onOpenNote={handleOpenGraphNote}
              onOpenTag={onOpenTag}
            />
          </Suspense>
        </GraphErrorBoundary>
      ) : null}

      <main
        id="reader-scroll"
        ref={readerScrollRef}
        className={`reader-scroll${viewMode === 'graph' ? ' is-hidden' : ''}`}
        onScroll={onScroll}
      >
        <div id="reader-inner" className="reader-inner">
          <div id="empty-state" className={`empty-state${viewMode === 'home' ? '' : ' is-hidden'}`}>
            <h2>Obsidian Vault 只读预览</h2>
            {notesError && notes.length === 0 ? (
              <div className="load-error-banner" role="alert">
                <p>加载笔记列表失败：{notesError}</p>
                <button type="button" className="text-btn" onClick={onRetryNotes}>
                  重试
                </button>
              </div>
            ) : (
              <>
                <p className="empty-subtitle">
                  共 {notes.length} 篇笔记，Agent 修改时打开的页面会自动实时更新。
                </p>
                {recentNotes.length > 0 ? (
                  <div className="recent-grid">
                    {recentNotes.map((n) => {
                      const name = n.path.slice(n.path.lastIndexOf('/') + 1).replace(/\.md$/i, '')
                      return (
                        <button
                          key={n.path}
                          type="button"
                          className="recent-card"
                          data-open-note={n.path}
                          onClick={() => onOpenNote(n.path)}
                        >
                          <span className="recent-card-title">{name}</span>
                          <span className="recent-card-path">{n.path}</span>
                          <span className="recent-card-time">更新于 {formatMtime(n.mtime)}</span>
                        </button>
                      )
                    })}
                  </div>
                ) : (
                  <p className="empty-subtitle">当前 Vault 暂无笔记。</p>
                )}
              </>
            )}
            <div className="shortcuts-hint">
              <span>
                <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> 快速切换笔记
              </span>
              <span>
                <kbd>⌘⇧F</kbd> / <kbd>Ctrl+Shift+F</kbd> 全文搜索
              </span>
              <span>
                <kbd>⌘G</kbd> / <kbd>Ctrl+G</kbd> 关系图谱
              </span>
            </div>
          </div>

          <article
            id="note-view"
            className={`note-view${viewMode === 'note' && note ? '' : ' is-hidden'}`}
          >
            {note ? (
              <>
                <header className="note-header">
                  <h1 id="note-title" className="note-title">
                    {fileName}
                  </h1>
                  <div id="note-meta" className="note-meta">
                    {note.archived ? (
                      <span className="note-archived-badge" title="该笔记位于归档目录中">
                        已归档
                      </span>
                    ) : null}
                    <span>
                      {note.totalLines} 行 · {formatBytes(note.size)}
                    </span>
                  </div>
                </header>
                <FrontmatterPanel
                  frontmatter={note.frontmatter ?? {}}
                  highlight={frontmatterHighlight}
                  onOpenTag={onOpenTag}
                />
                <div
                  id="note-content"
                  ref={articleContentRef}
                  className="markdown-body"
                  onClick={handleContentClick}
                  dangerouslySetInnerHTML={{ __html: renderedHtml }}
                />
                {backlinksError ? (
                  <div className="backlinks-panel backlinks-error" role="status">
                    <p className="muted-meta">反向链接加载失败：{backlinksError}</p>
                    <button type="button" className="text-btn" onClick={onRetryBacklinks}>
                      重试
                    </button>
                  </div>
                ) : (
                  (() => {
                    // Web 阅读面板只展示来自其它笔记的引用；后端 MCP 工具保留自引用用于移动/重命名影响面评估
                    const noteLower = note.path.toLowerCase()
                    const visibleBacklinks = backlinks.filter(
                      (b) => b.path.toLowerCase() !== noteLower,
                    )
                    if (visibleBacklinks.length === 0) return null
                    return (
                      <section className="backlinks-panel" aria-label="反向链接">
                        <h2 className="backlinks-title">反向链接（{visibleBacklinks.length}）</h2>
                        <div className="backlinks-list">
                          {visibleBacklinks.map((b) => (
                            <button
                              key={`${b.kind}:${b.path}`}
                              type="button"
                              className="backlink-item"
                              title={b.path}
                              onClick={() => onOpenNote(b.path)}
                            >
                              <span className="backlink-kind">{BACKLINK_KIND_LABEL[b.kind]}</span>
                              <span className="backlink-name">{noteName(b.path)}</span>
                              <span className="backlink-path">{b.path}</span>
                            </button>
                          ))}
                        </div>
                      </section>
                    )
                  })()
                )}
              </>
            ) : null}
          </article>

          <div
            id="deleted-notice"
            className={`deleted-notice${viewMode === 'deleted' ? '' : ' is-hidden'}`}
          >
            <h2>该笔记已被删除或移动</h2>
            <p id="deleted-notice-path">{currentPath ?? ''}</p>
            <button type="button" id="btn-back-home" className="primary-btn" onClick={onGoHome}>
              返回最近笔记
            </button>
          </div>
        </div>
      </main>
    </div>
  )
}
