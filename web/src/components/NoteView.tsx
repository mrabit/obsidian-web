import { Fragment, useEffect, useMemo, useRef, type MouseEvent, type RefObject } from 'react'
import type { NoteListItem, NotePayload } from '../api.ts'
import type { FrontmatterHighlight } from '../searchHighlight.ts'
import type { SyncStatus } from '../sync.ts'
import { normalizeFrontmatterTag, splitFrontmatterTagValue } from '../../../src/tag-syntax.ts'

export interface NoteViewProps {
  notes: NoteListItem[]
  viewMode: 'home' | 'note' | 'deleted'
  currentPath: string | null
  note: NotePayload | null
  renderedHtml: string
  frontmatterHighlight: FrontmatterHighlight | null
  syncStatus: SyncStatus
  syncTime: string
  readerScrollRef: RefObject<HTMLElement | null>
  articleContentRef: RefObject<HTMLDivElement | null>
  onScroll: () => void
  onToggleLeft: () => void
  onToggleRight: () => void
  onToggleTheme: () => void
  onGoHome: () => void
  onOpenNote: (path: string, headingId?: string) => void
  onOpenTag: (tag: string) => void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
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

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 非 HTTPS 局域网走 textarea 兜底
    }
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    textarea.remove()
  }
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
  viewMode,
  currentPath,
  note,
  renderedHtml,
  frontmatterHighlight,
  syncStatus,
  syncTime,
  readerScrollRef,
  articleContentRef,
  onScroll,
  onToggleLeft,
  onToggleRight,
  onToggleTheme,
  onGoHome,
  onOpenNote,
  onOpenTag,
}: NoteViewProps) {
  const copyTimersRef = useRef(new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>())

  const recentNotes = useMemo(() => {
    if (viewMode !== 'home') return []
    return [...notes].sort((a, b) => b.mtime.localeCompare(a.mtime)).slice(0, 10)
  }, [notes, viewMode])

  const syncLabel =
    syncStatus === 'live' ? '实时同步' : syncStatus === 'polling' ? '轮询同步' : '重连中'
  const syncTitle = syncTime ? `${syncLabel} · ${syncTime}` : syncLabel

  const breadcrumbParts = currentPath ? currentPath.split('/') : []
  const fileName = note ? note.path.slice(note.path.lastIndexOf('/') + 1).replace(/\.md$/i, '') : ''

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
            onClick={onToggleLeft}
          >
            ☰
          </button>
          <nav id="breadcrumbs" className="breadcrumbs" aria-label="当前路径">
            {breadcrumbParts.length === 0 ? (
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
          <button
            type="button"
            id="btn-toggle-right"
            className="icon-btn"
            title="折叠/展开右侧大纲"
            aria-label="折叠/展开右侧大纲"
            onClick={onToggleRight}
          >
            ≣
          </button>
        </div>
      </header>

      <main id="reader-scroll" ref={readerScrollRef} className="reader-scroll" onScroll={onScroll}>
        <div id="reader-inner" className="reader-inner">
          <div id="empty-state" className={`empty-state${viewMode === 'home' ? '' : ' is-hidden'}`}>
            <h2>Obsidian Vault 只读预览</h2>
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
            <div className="shortcuts-hint">
              <span>
                <kbd>⌘K</kbd> / <kbd>Ctrl+K</kbd> 快速切换笔记
              </span>
              <span>
                <kbd>⌘⇧F</kbd> / <kbd>Ctrl+Shift+F</kbd> 全文搜索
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
                    {note.totalLines} 行 · {formatBytes(note.size)}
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
