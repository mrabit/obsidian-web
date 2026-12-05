export interface NoteListItem {
  path: string
  bytes: number
  mtime: string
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
  content: string
  frontmatter: Record<string, unknown>
  outline: NoteHeading[]
}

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

export async function fetchNotes(): Promise<NoteListItem[]> {
  const res = await fetch('/api/notes', { cache: 'no-store' })
  if (!res.ok) throw new Error(`加载笔记列表失败 (${res.status})`)
  const data = (await res.json()) as { notes: NoteListItem[] }
  return data.notes
}

export async function fetchNote(path: string, etag?: string): Promise<FetchNoteResult> {
  const headers: Record<string, string> = {}
  if (etag) headers['If-None-Match'] = `"${etag}"`
  const res = await fetch(`/api/note?path=${encodeURIComponent(path)}`, {
    headers,
    cache: 'no-store',
  })
  if (res.status === 304) return { status: 'not-modified' }
  if (res.status === 404) return { status: 'not-found' }
  if (!res.ok) {
    let msg = `读取笔记失败 (${res.status})`
    try {
      const err = (await res.json()) as { error?: string }
      if (err.error) msg = err.error
    } catch {
      // ignore non-json error
    }
    throw new Error(msg)
  }
  const note = (await res.json()) as NotePayload
  return { status: 'ok', note }
}

export async function searchVault(opts: {
  query: string
  mode: 'content' | 'path'
  ignoreCase: boolean
  limit?: number
}): Promise<SearchHitItem[]> {
  const params = new URLSearchParams({
    q: opts.query,
    mode: opts.mode,
    ignoreCase: opts.ignoreCase ? '1' : '0',
    limit: String(opts.limit ?? 100),
  })
  const res = await fetch(`/api/search?${params.toString()}`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`搜索失败 (${res.status})`)
  const data = (await res.json()) as { hits: SearchHitItem[] }
  return data.hits
}
