import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { copyTextWithFallback } from '../clipboard.ts'
import { renderMarkdown, slugifyHeading } from '../markdown.ts'

const THEME_KEY = 'obsidian-preview-theme'
const SHARE_PATH_RE = /^\/share\/([a-f0-9]{32})\/?$/
const MOBILE_MQ = '(max-width: 768px)'
const DESKTOP_TOC_MQ = '(min-width: 1025px)'

interface SharedNotePayload {
  title: string
  content: string
  etag: string
}

function loadInitialTheme(): 'dark' | 'light' {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    // ignore storage errors
  }
  return 'dark'
}

function extractShareToken(): string | null {
  if (typeof window === 'undefined') return null
  const m = SHARE_PATH_RE.exec(window.location.pathname)
  return m ? m[1] : null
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

function safeDecodeFragment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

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

export function ShareView() {
  const token = useMemo(() => extractShareToken(), [])
  const [theme, setTheme] = useState<'dark' | 'light'>(() => loadInitialTheme())
  const [status, setStatus] = useState<'loading' | 'ready' | 'not-found' | 'error'>(() =>
    token ? 'loading' : 'not-found',
  )
  const [errorMessage, setErrorMessage] = useState('')
  const [note, setNote] = useState<SharedNotePayload | null>(null)
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null)
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(MOBILE_MQ).matches
      : false,
  )
  const [defaultTocCollapsed, setDefaultTocCollapsed] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? !window.matchMedia(DESKTOP_TOC_MQ).matches
      : false,
  )
  const [tocCollapsedOverride, setTocCollapsedOverride] = useState<boolean | null>(null)
  const [mobileTocOpen, setMobileTocOpen] = useState(false)
  const [reloadSeq, setReloadSeq] = useState(0)

  const readerScrollRef = useRef<HTMLElement | null>(null)
  const articleContentRef = useRef<HTMLDivElement | null>(null)
  const copyTimersRef = useRef(new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>())
  const headingElsRef = useRef<Array<{ id: string; el: HTMLElement }>>([])
  const tocRafRef = useRef<number | null>(null)
  const initialHashHandledRef = useRef(false)

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem(THEME_KEY, theme)
    } catch {
      // ignore storage errors
    }
  }, [theme])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mobileMq = window.matchMedia(MOBILE_MQ)
    const desktopMq = window.matchMedia(DESKTOP_TOC_MQ)
    const onChange = () => {
      setIsMobile(mobileMq.matches)
      setDefaultTocCollapsed(!desktopMq.matches)
      if (!mobileMq.matches) setMobileTocOpen(false)
    }
    onChange()
    mobileMq.addEventListener('change', onChange)
    desktopMq.addEventListener('change', onChange)
    return () => {
      mobileMq.removeEventListener('change', onChange)
      desktopMq.removeEventListener('change', onChange)
    }
  }, [])

  useEffect(() => {
    if (!mobileTocOpen) return
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setMobileTocOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mobileTocOpen])

  useEffect(() => {
    if (!token) {
      setStatus('not-found')
      return
    }
    const ac = new AbortController()
    setStatus('loading')
    setErrorMessage('')
    fetch(`/share/${encodeURIComponent(token)}/note`, {
      cache: 'no-store',
      signal: ac.signal,
    })
      .then(async (res) => {
        if (ac.signal.aborted) return
        if (res.status === 404) {
          setNote(null)
          setStatus('not-found')
          return
        }
        if (!res.ok) {
          throw new Error(`加载失败 (${res.status})`)
        }
        const payload = (await res.json()) as SharedNotePayload
        if (ac.signal.aborted) return
        setNote(payload)
        setStatus('ready')
        document.title = payload.title || '分享笔记'
      })
      .catch((err) => {
        if (ac.signal.aborted) return
        setErrorMessage(err instanceof Error ? err.message : '加载笔记失败')
        setStatus('error')
      })
    return () => {
      ac.abort()
    }
  }, [token, reloadSeq])

  const rendered = useMemo(() => {
    if (!note || !token) return { html: '', headings: [] }
    return renderMarkdown(note.content ?? '', {
      notePaths: [],
      shareMode: { token },
    })
  }, [note, token])

  const minLevel = useMemo(
    () => (rendered.headings.length > 0 ? Math.min(...rendered.headings.map((h) => h.level)) : 1),
    [rendered.headings],
  )
  const hasToc = status === 'ready' && rendered.headings.length > 0
  const effectiveTocCollapsed = isMobile
    ? !mobileTocOpen
    : (tocCollapsedOverride ?? defaultTocCollapsed)

  useEffect(() => {
    const content = articleContentRef.current
    if (!content || status !== 'ready') {
      headingElsRef.current = []
      setActiveHeadingId(null)
      return
    }
    const els: Array<{ id: string; el: HTMLElement }> = []
    for (const h of rendered.headings) {
      const el = findElementById(content, h.id)
      if (el) els.push({ id: h.id, el })
    }
    headingElsRef.current = els
    if (!initialHashHandledRef.current && typeof window !== 'undefined') {
      initialHashHandledRef.current = true
      const rawHash = window.location.hash.replace(/^#/, '')
      if (rawHash) {
        const target =
          findElementById(content, rawHash) ??
          findElementById(content, slugifyHeading(safeDecodeFragment(rawHash)))
        if (target) {
          target.scrollIntoView({ behavior: preferredScrollBehavior(), block: 'start' })
          setActiveHeadingId(target.id || els[0]?.id || null)
          return
        }
      }
    }
    setActiveHeadingId(els[0]?.id ?? null)
  }, [rendered.html, rendered.headings, status])

  const handleReaderScroll = useCallback(() => {
    if (tocRafRef.current !== null) return
    tocRafRef.current = requestAnimationFrame(() => {
      tocRafRef.current = null
      const scrollEl = readerScrollRef.current
      const els = headingElsRef.current
      if (!scrollEl || els.length === 0) return
      const containerTop = scrollEl.getBoundingClientRect().top
      const visibleHeadings: Array<{ id: string; relTop: number }> = []
      for (const item of els) {
        if (!item.el.isConnected || item.el.getClientRects().length === 0) continue
        visibleHeadings.push({
          id: item.id,
          relTop: item.el.getBoundingClientRect().top - containerTop,
        })
      }
      if (visibleHeadings.length === 0) return

      const atBottom =
        scrollEl.scrollTop > 0 &&
        scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 8
      let current = atBottom
        ? visibleHeadings[visibleHeadings.length - 1].id
        : visibleHeadings[0].id
      if (!atBottom) {
        for (const item of visibleHeadings) {
          if (item.relTop <= 48) {
            current = item.id
          } else {
            break
          }
        }
      }
      setActiveHeadingId((prev) => (prev === current ? prev : current))
    })
  }, [])

  useEffect(
    () => () => {
      if (tocRafRef.current !== null) cancelAnimationFrame(tocRafRef.current)
    },
    [],
  )

  const handleJumpToHeading = useCallback((id: string) => {
    const content = articleContentRef.current
    if (!content) return
    const el = findElementById(content, id)
    if (el) {
      el.scrollIntoView({ behavior: preferredScrollBehavior(), block: 'start' })
      setActiveHeadingId(id)
    }
    setMobileTocOpen(false)
  }, [])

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

    const frag = target.closest<HTMLAnchorElement>('a[href^="#"]')
    if (frag) {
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
    <div
      className={`app-shell share-shell${isMobile && mobileTocOpen ? ' is-mobile-right-open' : ''}`}
    >
      {isMobile && mobileTocOpen ? (
        <div
          className="drawer-backdrop"
          aria-hidden="true"
          onClick={() => setMobileTocOpen(false)}
        />
      ) : null}

      <div className="main-column">
        <header className="topbar">
          <div className="topbar-left">
            <div className="breadcrumbs" aria-label="文章标题">
              <span className="crumb-current">
                {status === 'ready' && note ? note.title : '分享笔记'}
              </span>
            </div>
          </div>

          <div className="topbar-right">
            <button
              type="button"
              id="btn-theme"
              className="icon-btn"
              title="切换暗色/浅色主题"
              aria-label="切换主题"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            >
              ◐
            </button>
            {hasToc ? (
              <button
                type="button"
                id="btn-toggle-right"
                className="icon-btn"
                title="折叠/展开目录大纲"
                aria-label="折叠/展开目录大纲"
                aria-expanded={!effectiveTocCollapsed}
                onClick={() => {
                  if (isMobile) setMobileTocOpen((v) => !v)
                  else setTocCollapsedOverride((v) => !(v ?? defaultTocCollapsed))
                }}
              >
                ≣
              </button>
            ) : null}
          </div>
        </header>

        <main
          id="reader-scroll"
          ref={readerScrollRef}
          className="reader-scroll"
          onScroll={handleReaderScroll}
        >
          <div className="reader-inner">
            {status === 'loading' ? (
              <div className="share-state" role="status">
                <p className="muted-meta">正在加载内容…</p>
              </div>
            ) : status === 'not-found' ? (
              <div className="share-state" role="alert">
                <h2>链接不存在或已失效</h2>
                <p className="muted-meta">请确认分享链接是否完整，或联系作者重新获取。</p>
              </div>
            ) : status === 'error' ? (
              <div className="share-state" role="alert">
                <div className="load-error-banner">
                  <p>{errorMessage || '加载笔记失败'}</p>
                  <button
                    type="button"
                    className="text-btn"
                    onClick={() => setReloadSeq((n) => n + 1)}
                  >
                    重试
                  </button>
                </div>
              </div>
            ) : note ? (
              <article id="note-view" className="note-view">
                <header className="note-header">
                  <h1 id="note-title" className="note-title">
                    {note.title}
                  </h1>
                </header>
                <div
                  id="note-content"
                  ref={articleContentRef}
                  className="markdown-body"
                  onClick={handleContentClick}
                  dangerouslySetInnerHTML={{ __html: rendered.html }}
                />
              </article>
            ) : null}
          </div>
        </main>
      </div>

      {hasToc ? (
        <aside
          id="sidebar-right"
          className={`sidebar sidebar-right${effectiveTocCollapsed ? ' is-collapsed' : ''}`}
          aria-label="目录大纲"
          inert={effectiveTocCollapsed || undefined}
        >
          <div className="toc-header">目录</div>
          <nav className="toc-list" aria-label="文章大纲">
            {rendered.headings.map((h) => (
              <button
                key={h.id}
                type="button"
                className={`toc-item${activeHeadingId === h.id ? ' is-active' : ''}`}
                style={{ paddingLeft: `${8 + Math.max(0, h.level - minLevel) * 12}px` }}
                title={h.text}
                onClick={() => handleJumpToHeading(h.id)}
              >
                {h.text}
              </button>
            ))}
          </nav>
        </aside>
      ) : null}
    </div>
  )
}
