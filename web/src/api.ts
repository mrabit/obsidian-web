import { DEFAULT_ARCHIVE_DIR } from '../../src/archive-paths.ts'

export interface NoteListItem {
  path: string
  bytes: number
  mtime: string
}

export interface FetchNotesResult {
  notes: NoteListItem[]
  archivedCount: number
  archiveDir: string
  shareEnabled: boolean
}

export interface ShareLinkResult {
  token: string
  urlPath: string
}

export interface NoteHeading {
  level: number
  text: string
  line: number
}

export interface NotePayload {
  path: string
  etag: string
  size: number
  totalLines: number
  archived?: boolean
  content: string
  frontmatter: Record<string, unknown>
  outline: NoteHeading[]
}

export interface TagEntryItem {
  tag: string
  count: number
  paths: string[]
}

export type NoteLinkKind = 'wikilink' | 'embed' | 'md-link'

export interface BacklinkItem {
  path: string
  kind: NoteLinkKind
}

export type GraphNodeKind = 'note' | 'unresolved' | 'tag'

export type GraphEdgeKind = NoteLinkKind | 'tag'

export interface GraphNodeItem {
  id: string
  label: string
  kind: GraphNodeKind
  group: string
  degree: number
  archived?: boolean
}

export interface GraphEdgeItem {
  source: string
  target: string
  kind: GraphEdgeKind
}

export interface VaultGraphPayload {
  nodes: GraphNodeItem[]
  edges: GraphEdgeItem[]
}

export type FetchGraphResult =
  | { status: 'ok'; graph: VaultGraphPayload; etag: string | null }
  | { status: 'not-modified' }

export interface SearchHitItem {
  path: string
  line?: number
  text?: string
  before?: string[]
  after?: string[]
}

export type FetchNoteResult =
  | { status: 'ok'; note: NotePayload }
  | { status: 'not-modified' }
  | { status: 'not-found' }

export interface LatestRequestGuard {
  next(): number
  isCurrent(token: number): boolean
}

/** 防止快速切换笔记与实时刷新并发时，旧响应覆盖新视图 */
export function createLatestRequestGuard(): LatestRequestGuard {
  let seq = 0
  return {
    next() {
      seq += 1
      return seq
    },
    isCurrent(token: number) {
      return token === seq
    },
  }
}

export interface NavigationTicket {
  token: number
  bgToken?: number
  path: string | null
  source: 'user' | 'background'
}

export interface NoteNavigationGate {
  beginUserNavigation(path: string | null): NavigationTicket
  beginBackgroundRefresh(path: string): NavigationTicket | null
  markLoaded(path: string | null, ticket?: NavigationTicket): void
  rollbackUserNavigation(ticket: NavigationTicket): void
  canCommit(ticket: NavigationTicket): boolean
  getDesiredPath(): string | null
  getLoadedPath(): string | null
}

/**
 * 协调用户主动切页与后台刷新（SSE/轮询）：
 * - 用户切页推进 user seq 并置 pendingUserNav=true，期间拦截所有后台刷新（含同路径跳转）；
 * - 后台刷新各自推进独立 bgSeq（不碰 user seq），保证并发后台刷新也不会旧覆盖新；
 * - 用户切页遇网络异常可调用 rollbackUserNavigation 回退 desiredPath，避免后台同步卡死。
 */
export function createNoteNavigationGate(): NoteNavigationGate {
  let seq = 0
  let bgSeq = 0
  let pendingUserNav = false
  let desiredPath: string | null = null
  let loadedPath: string | null = null

  return {
    beginUserNavigation(path) {
      seq += 1
      desiredPath = path
      pendingUserNav = true
      return { token: seq, path, source: 'user' }
    },
    beginBackgroundRefresh(path) {
      if (pendingUserNav || desiredPath !== path || loadedPath !== path) return null
      bgSeq += 1
      return { token: seq, bgToken: bgSeq, path, source: 'background' }
    },
    markLoaded(path, ticket) {
      if (!ticket) {
        loadedPath = path
        desiredPath = path
        pendingUserNav = false
        return
      }
      if (ticket.source === 'user') {
        if (ticket.token !== seq) return
        loadedPath = path
        // 将非规范输入路径（如缺 .md）同步修正为服务端返回的规范路径，避免后续后台刷新失配
        desiredPath = path
        pendingUserNav = false
        return
      }
      // background ticket：仅在未过期且无进行中用户切页时提交，并同步规范化路径（覆盖 404 后恢复场景）
      if (ticket.token !== seq || ticket.bgToken !== bgSeq || pendingUserNav) return
      loadedPath = path
      desiredPath = path
    },
    rollbackUserNavigation(ticket) {
      if (ticket.source !== 'user' || ticket.token !== seq) return
      desiredPath = loadedPath
      pendingUserNav = false
    },
    canCommit(ticket) {
      if (ticket.token !== seq || desiredPath !== ticket.path) return false
      if (ticket.source === 'background') {
        return !pendingUserNav && ticket.bgToken === bgSeq
      }
      return true
    },
    getDesiredPath() {
      return desiredPath
    },
    getLoadedPath() {
      return loadedPath
    },
  }
}

/** 安全解码 URL hash，避免非法百分号序列（如 #100%）抛出 URIError 中断启动 */
export function safeDecodeHash(rawHash: string): string | undefined {
  if (!rawHash || rawHash === '#') return undefined
  const body = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash
  if (!body) return undefined
  try {
    return decodeURIComponent(body)
  } catch {
    return body
  }
}

/**
 * 打开笔记时该把哪个 tag 写进 URL（以及回填 activeTag）：
 * 标签面板入口沿用当前 tag，其它入口一律清空。
 * `fromUrl` 表示这次导航来自 URL 同步（深链 / 前进后退），此时 URL 上的 tag 是用户意图，
 * 非标签面板入口也不能丢——否则带 tag 的深链会被规范化抹掉。
 */
export function urlTagForNoteNavigation(
  source: NoteNavigationSource,
  currentUrl: string,
  fromUrl = false,
): string | null {
  const current = new URL(currentUrl, 'http://localhost').searchParams.get('tag')
  if (!current) return null
  return source === 'tag-panel' || fromUrl ? current : null
}

export type NoteNavigationSource = 'tag-panel' | 'other'

/** 构造笔记地址：`/?note=xxx`，可保留当前标签筛选 `?tag=` 与标题锚点 */
export function buildNoteUrl(notePath: string, tag?: string | null, headingId?: string): string {
  const params = new URLSearchParams()
  params.set('note', notePath)
  if (tag) params.set('tag', tag)
  const hash = headingId ? `#${encodeURIComponent(headingId)}` : ''
  return `/?${params.toString()}${hash}`
}

/** 构造全局图谱地址：`/?view=graph`（保留已有 tag 查询参数由调用方决定） */
export function buildGraphUrl(tag?: string | null): string {
  const params = new URLSearchParams()
  params.set('view', 'graph')
  if (tag) params.set('tag', tag)
  return `/?${params.toString()}`
}

/** 构造携带标签筛选的地址：`/?tag=xxx`，可同时保留当前笔记的 `?note=` 与标题锚点 `#heading` 或 `?view=graph`。
 * 保留锚点是为了不让用户在笔记里读到一半、点了个标签就丢掉落点。
 */
export function buildTagUrl(
  tag: string | null,
  notePath?: string | null,
  headingId?: string | null,
  view?: 'graph' | null,
): string {
  const params = new URLSearchParams()
  if (view === 'graph') params.set('view', 'graph')
  else if (notePath) params.set('note', notePath)
  if (tag) params.set('tag', tag)
  const query = params.toString()
  const hash = view === 'graph' || !headingId ? '' : `#${encodeURIComponent(headingId)}`
  return `${query ? `/?${query}` : '/'}${hash}`
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' &&
      err instanceof DOMException &&
      err.name === 'AbortError')
  )
}

export async function fetchNotesOverview(opts?: {
  includeArchived?: boolean
  signal?: AbortSignal
}): Promise<FetchNotesResult> {
  const url = opts?.includeArchived ? '/api/notes?includeArchived=1' : '/api/notes'
  const res = await fetch(url, { cache: 'no-store', signal: opts?.signal })
  if (!res.ok) throw new Error(`加载笔记列表失败 (${res.status})`)
  const data = (await res.json()) as {
    notes: NoteListItem[]
    archivedCount?: unknown
    archiveDir?: unknown
    shareEnabled?: unknown
  }
  return {
    notes: data.notes,
    archivedCount: typeof data.archivedCount === 'number' ? data.archivedCount : 0,
    archiveDir:
      typeof data.archiveDir === 'string' && data.archiveDir
        ? data.archiveDir
        : DEFAULT_ARCHIVE_DIR,
    shareEnabled: data.shareEnabled === true,
  }
}

export async function fetchShareLink(path: string, signal?: AbortSignal): Promise<ShareLinkResult> {
  const res = await fetch(`/api/share-link?path=${encodeURIComponent(path)}`, {
    cache: 'no-store',
    signal,
  })
  if (!res.ok) {
    let msg = `生成分享链接失败 (${res.status})`
    try {
      const err = (await res.json()) as { error?: unknown }
      if (typeof err.error === 'string' && err.error) msg = err.error
    } catch {
      // ignore non-json error
    }
    throw new Error(msg)
  }
  return (await res.json()) as ShareLinkResult
}

export async function fetchNotes(signal?: AbortSignal): Promise<NoteListItem[]> {
  const { notes } = await fetchNotesOverview({ signal })
  return notes
}

export async function fetchNote(
  path: string,
  etag?: string,
  signal?: AbortSignal,
): Promise<FetchNoteResult> {
  const headers: Record<string, string> = {}
  if (etag) headers['If-None-Match'] = `"${etag}"`
  const res = await fetch(`/api/note?path=${encodeURIComponent(path)}`, {
    headers,
    cache: 'no-store',
    signal,
  })
  if (res.status === 304) return { status: 'not-modified' }
  if (res.status === 404) return { status: 'not-found' }
  if (!res.ok) {
    let msg = `读取笔记失败 (${res.status})`
    try {
      const err = (await res.json()) as { error?: unknown }
      if (typeof err.error === 'string' && err.error) msg = err.error
    } catch {
      // ignore non-json error
    }
    throw new Error(msg)
  }
  const note = (await res.json()) as NotePayload
  return { status: 'ok', note }
}

export async function fetchTags(
  signal?: AbortSignal,
  includeArchived = false,
): Promise<TagEntryItem[]> {
  const url = includeArchived ? '/api/tags?includeArchived=1' : '/api/tags'
  const res = await fetch(url, { cache: 'no-store', signal })
  if (!res.ok) throw new Error(`加载标签失败 (${res.status})`)
  const data = (await res.json()) as { tags: TagEntryItem[] }
  return data.tags
}

export async function fetchBacklinks(
  path: string,
  signal?: AbortSignal,
  includeArchived = false,
): Promise<BacklinkItem[]> {
  const suffix = includeArchived ? '&includeArchived=1' : ''
  const res = await fetch(`/api/backlinks?path=${encodeURIComponent(path)}${suffix}`, {
    cache: 'no-store',
    signal,
  })
  if (!res.ok) throw new Error(`加载反向链接失败 (${res.status})`)
  const data = (await res.json()) as { backlinks: BacklinkItem[] }
  return data.backlinks
}

export async function fetchGraph(
  etag?: string,
  signal?: AbortSignal,
  includeArchived = false,
): Promise<FetchGraphResult> {
  const headers: Record<string, string> = {}
  if (etag) headers['If-None-Match'] = `"${etag}"`
  const url = includeArchived ? '/api/graph?includeArchived=1' : '/api/graph'
  const res = await fetch(url, { headers, cache: 'no-store', signal })
  if (res.status === 304) return { status: 'not-modified' }
  if (!res.ok) throw new Error(`加载关系图谱失败 (${res.status})`)
  const graph = (await res.json()) as VaultGraphPayload
  const rawEtag = res.headers.get('etag')
  const cleanedEtag = rawEtag ? rawEtag.replace(/^W\//i, '').replace(/^"(.*)"$/, '$1') : null
  return { status: 'ok', graph, etag: cleanedEtag }
}

export async function searchVault(opts: {
  query: string
  mode: 'content' | 'path'
  ignoreCase: boolean
  limit?: number
  includeArchived?: boolean
  signal?: AbortSignal
}): Promise<SearchHitItem[]> {
  const params = new URLSearchParams({
    q: opts.query,
    mode: opts.mode,
    ignoreCase: opts.ignoreCase ? '1' : '0',
    limit: String(opts.limit ?? 100),
  })
  if (opts.includeArchived) params.set('includeArchived', '1')
  const res = await fetch(`/api/search?${params.toString()}`, {
    cache: 'no-store',
    signal: opts.signal,
  })
  if (!res.ok) throw new Error(`搜索失败 (${res.status})`)
  const data = (await res.json()) as { hits: SearchHitItem[] }
  return data.hits
}
