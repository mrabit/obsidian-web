import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  statSync,
  type Dirent,
  type Stats,
} from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isArchivedPath } from './archive-paths.ts'
import { findBacklinks } from './backlinks.ts'
import type { VaultChangeHub } from './events.ts'
import { buildVaultGraphSerialized } from './graph.ts'
import { etagOf, etagOfBytes } from './hash.ts'
import { resolveVaultAssetPath, resolveWikiAssetPath } from './note-links.ts'
import { isExcluded, resolveNotePath, resolveWithin, VaultPathError } from './paths.ts'
import { SearchAbortedError, searchNotes } from './search.ts'
import {
  findCanonicalNotePath,
  getAllowedShareAssets,
  resolveShareToken,
  shareTokenOf,
} from './share.ts'
import { buildTagIndex, expandTagPaths } from './tags.ts'
import { normalizeTagQuery } from './tag-syntax.ts'
import {
  VaultError,
  archiveDirOf,
  extractFrontmatter,
  listNotes,
  readNote,
  type VaultCtx,
} from './vault.ts'

export interface WebHandlerOptions {
  ctx: VaultCtx
  hub: VaultChangeHub
  webDir?: string
  shareSecret?: string
}

const SHARE_ROUTE_RE = /^\/share\/([a-f0-9]{32})(?:\/(note|asset)|\/)?$/
const SHARE_HEADERS: Record<string, string> = {
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'no-referrer',
}

const SAFE_ASSET_NAME_RE = /^[a-zA-Z0-9._-]+$/
const HASHED_ASSET_RE = /-[A-Za-z0-9_-]{8,}\.(?:js|css)$/
const MAX_SSE_BACKPRESSURE_BYTES = 64 * 1024

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

/** 定位默认静态前端产物目录：生产位于 dist/web，开发（tsx src/）回退到 ../dist/web */
export function resolveDefaultWebDir(): string {
  const sibling = fileURLToPath(new URL('./web', import.meta.url))
  if (existsSync(sibling)) return sibling
  return fileURLToPath(new URL('../dist/web', import.meta.url))
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headOnly: boolean,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  if (headOnly) {
    res.end()
    return
  }
  res.end(JSON.stringify(body))
}

function sendMethodNotAllowed(
  res: ServerResponse,
  allow: string,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow, ...extraHeaders })
  res.end('method not allowed')
}

function etagMatchesHeader(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false
  for (const part of ifNoneMatch.split(',')) {
    const token = part.trim()
    if (token === '*') return true
    const cleaned = token.replace(/^W\//i, '').replace(/^"(.*)"$/, '$1')
    if (cleaned === etag) return true
  }
  return false
}

function serveStaticFile(
  req: IncomingMessage,
  res: ServerResponse,
  absPath: string,
  cacheControl: string,
  headOnly: boolean,
  missingStatus = 404,
  extraHeaders: Record<string, string> = {},
): void {
  let st: Stats
  try {
    st = statSync(absPath)
  } catch {
    res.writeHead(missingStatus, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders })
    res.end(missingStatus === 503 ? 'web assets not built (run npm run build)' : 'not found')
    return
  }
  if (!st.isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders })
    res.end('not found')
    return
  }
  const etag = etagOf(`${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`)
  const etagHeader = `"${etag}"`
  const inm = req.headers['if-none-match']
  if (etagMatchesHeader(typeof inm === 'string' ? inm : undefined, etag)) {
    res.writeHead(304, {
      etag: etagHeader,
      'cache-control': cacheControl,
      ...extraHeaders,
    })
    res.end()
    return
  }
  const ext = extname(absPath).toLowerCase()
  const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream'
  if (headOnly) {
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': String(st.size),
      'cache-control': cacheControl,
      etag: etagHeader,
      ...extraHeaders,
    })
    res.end()
    return
  }
  let buf: Buffer
  try {
    buf = readFileSync(absPath)
  } catch {
    res.writeHead(missingStatus, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders })
    res.end(missingStatus === 503 ? 'web assets unavailable' : 'not found')
    return
  }
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': String(buf.length),
    'cache-control': cacheControl,
    etag: etagHeader,
    ...extraHeaders,
  })
  res.end(buf)
}

function serveStaticAssetFromDir(
  req: IncomingMessage,
  res: ServerResponse,
  rawName: string,
  assetsDir: string,
  headOnly: boolean,
  extraHeaders: Record<string, string> = {},
): void {
  if (!rawName || rawName.includes('/')) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders })
    res.end('not found')
    return
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(rawName)
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders })
    res.end('bad request')
    return
  }
  if (
    !SAFE_ASSET_NAME_RE.test(decoded) ||
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('..')
  ) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders })
    res.end('bad request')
    return
  }
  const cacheControl = HASHED_ASSET_RE.test(decoded)
    ? 'public, max-age=31536000, immutable'
    : 'no-cache'
  serveStaticFile(req, res, join(assetsDir, decoded), cacheControl, headOnly, 404, extraHeaders)
}

function formatSseMessage(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** 附件按图片类扩展名白名单放行：预览器只嵌入图片，其他文件类型一律按不存在处理 */
const ASSET_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
}

/** 单个附件大小上限：防止把超大文件整体读进内存 */
const MAX_ASSET_BYTES = 32 * 1024 * 1024

/** 按 vault 缓存 `文件名(小写) -> 相对路径`（LRU），避免多图笔记每次 304 协商都重复同步扫全库 */
const ASSET_NAME_CACHE_LIMIT = 2000
const assetNameCache = new Map<string, Map<string, string>>()

interface CachedAssetEtag {
  ino: number
  size: number
  mtimeMs: number
  ctimeMs: number
  etag: string
}

/** 按绝对路径缓存附件元数据 ETag（LRU），让 304 与 HEAD 协商零读盘、零哈希 */
const ASSET_ETAG_CACHE_LIMIT = 2000
const assetEtagCache = new Map<string, CachedAssetEtag>()

function assetNameCacheOf(root: string, archiveDir: string): Map<string, string> {
  const key = `${root}\0${archiveDir.toLowerCase()}`
  let cache = assetNameCache.get(key)
  if (!cache) {
    cache = new Map()
    assetNameCache.set(key, cache)
  }
  return cache
}

/** 仅供测试：清空附件名查找与 ETag 缓存 */
export function resetAssetNameCache(): void {
  assetNameCache.clear()
  assetEtagCache.clear()
}

function getCachedAssetEtag(abs: string, st: Stats): string | null {
  const entry = assetEtagCache.get(abs)
  if (
    !entry ||
    entry.ino !== st.ino ||
    entry.size !== st.size ||
    entry.mtimeMs !== st.mtimeMs ||
    entry.ctimeMs !== st.ctimeMs
  ) {
    return null
  }
  // 刷新 LRU 顺序
  assetEtagCache.delete(abs)
  assetEtagCache.set(abs, entry)
  return entry.etag
}

function setCachedAssetEtag(abs: string, st: Stats, etag: string): void {
  if (assetEtagCache.has(abs)) assetEtagCache.delete(abs)
  else if (assetEtagCache.size >= ASSET_ETAG_CACHE_LIMIT) {
    const oldest = assetEtagCache.keys().next().value
    if (oldest !== undefined) assetEtagCache.delete(oldest)
  }
  assetEtagCache.set(abs, {
    ino: st.ino,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    etag,
  })
}

/**
 * 附件名全库搜索：Obsidian 的 `![[a.png]]` 嵌入通常不带路径，按文件名大小写不敏感、
 * 活跃目录优先、归档目录兜底（同桶内按字典序取第一个命中）。不跟随符号链接、跳过保留目录，异常目录容错跳过。
 */
function isBetterAssetCandidate(
  candidate: string,
  current: string | null,
  archiveDir: string,
): boolean {
  if (current === null) return true
  const candArchived = isArchivedPath(candidate, archiveDir)
  const currArchived = isArchivedPath(current, archiveDir)
  if (candArchived !== currArchived) return !candArchived
  return candidate.localeCompare(current) < 0
}

function findAssetByName(root: string, name: string, archiveDir: string): string | null {
  const wanted = name.trim().replace(/\\/g, '/').toLowerCase()
  if (!wanted || wanted.includes('/') || wanted.includes('\0')) return null
  if (!existsSync(root)) return null
  try {
    if (!statSync(root).isDirectory()) return null
  } catch {
    return null
  }

  // 快路径：命中缓存且整条祖先路径仍安全落在 root 内（防祖先目录被替换为软链）、目标非软链且仍为文件
  const cache = assetNameCacheOf(root, archiveDir)
  const cachedRel = cache.get(wanted)
  if (cachedRel !== undefined) {
    try {
      const cachedAbs = resolveWithin(root, cachedRel, { checkExcluded: true })
      const st = lstatSync(cachedAbs)
      if (!st.isSymbolicLink() && st.isFile()) {
        // 刷新 LRU 顺序
        cache.delete(wanted)
        cache.set(wanted, cachedRel)
        return cachedAbs
      }
    } catch {
      // 文件已被删、移走或路径经软链越界，下面清缓存并回退全库扫描
    }
    cache.delete(wanted)
  }

  let found: string | null = null
  const walk = (absDir: string, relDir: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      // 并发删目录或无读取权限时跳过该分支，不让单目录异常拖垮整个查找
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      if (entry.isDirectory()) {
        if (isExcluded(rel)) continue
        walk(join(absDir, entry.name), rel)
        continue
      }
      const isKnownFile = entry.isFile()
      const isUnknownType =
        !isKnownFile &&
        !entry.isBlockDevice() &&
        !entry.isCharacterDevice() &&
        !entry.isFIFO() &&
        !entry.isSocket()
      if (isKnownFile) {
        if (entry.name.toLowerCase() === wanted) {
          if (isBetterAssetCandidate(rel, found, archiveDir)) found = rel
        }
      } else if (isUnknownType) {
        // 兼容返回 DT_UNKNOWN 的文件系统（部分 XFS / NFS / SMB / FUSE 挂载卷）
        let st: Stats | null = null
        try {
          st = lstatSync(join(absDir, entry.name))
        } catch {
          // 并发删除或无权限读取，跳过该条目
        }
        if (!st || st.isSymbolicLink()) continue
        if (st.isDirectory()) {
          if (isExcluded(rel)) continue
          walk(join(absDir, entry.name), rel)
        } else if (st.isFile() && entry.name.toLowerCase() === wanted) {
          if (isBetterAssetCandidate(rel, found, archiveDir)) found = rel
        }
      }
    }
  }
  walk(root, '')
  if (found !== null) {
    if (cache.size >= ASSET_NAME_CACHE_LIMIT) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(wanted, found)
    return join(root, found)
  }
  return null
}

/** 读取并回送单个 vault 附件（白名单 + 拒软链 + 大小上限 + etag 协商）；缺失/越界统一按 404 处理 */
function serveVaultAsset(
  req: IncomingMessage,
  res: ServerResponse,
  abs: string | null,
  headOnly: boolean,
  extraHeaders: Record<string, string> = {},
): void {
  const notFound = (): void => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders })
    res.end('not found')
  }
  if (!abs) {
    notFound()
    return
  }
  // 先校验扩展名白名单再触盘：避免对大体积非图片文件返回 413 泄露存在性
  const ext = extname(abs).toLowerCase()
  const contentType = ASSET_CONTENT_TYPES[ext]
  if (!contentType) {
    notFound()
    return
  }
  let st: Stats | null = null
  try {
    // 使用 lstatSync 拒绝符号链接，防止仓内软链把非图片文件伪装成图片后缀绕过白名单
    st = lstatSync(abs)
  } catch {
    // stat 与读取之间文件可能被外部删掉，按不存在处理
  }
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    notFound()
    return
  }
  if (st.size > MAX_ASSET_BYTES) {
    res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders })
    res.end('asset too large')
    return
  }
  let buf: Buffer | null = null
  let etag = getCachedAssetEtag(abs, st)
  if (etag === null) {
    try {
      buf = readFileSync(abs)
    } catch {
      notFound()
      return
    }
    etag = etagOfBytes(buf)
    setCachedAssetEtag(abs, st, etag)
  }
  const inm = req.headers['if-none-match']
  if (etagMatchesHeader(typeof inm === 'string' ? inm : undefined, etag)) {
    res.writeHead(304, { etag: `"${etag}"`, 'cache-control': 'no-cache', ...extraHeaders })
    res.end()
    return
  }
  if (!headOnly && buf === null) {
    try {
      buf = readFileSync(abs)
    } catch {
      notFound()
      return
    }
  }
  const contentLength = buf !== null ? buf.length : st.size
  const headers: Record<string, string> = {
    'content-type': contentType,
    'content-length': String(contentLength),
    // 图片允许协商缓存（切笔记回来走 304），但不能长缓存：外部改盘后要能刷出新图
    'cache-control': 'no-cache',
    etag: `"${etag}"`,
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  }
  if (ext === '.svg') {
    // 直接导航到 SVG 时其中的脚本会在同源执行；CSP + sandbox 隔离为 opaque origin 且只允许作为图片渲染
    headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
  }
  res.writeHead(200, headers)
  if (headOnly) {
    res.end()
    return
  }
  res.end(buf)
}

function parseIncludeArchived(url: URL): boolean {
  const raw = url.searchParams.get('includeArchived')
  return raw === '1' || raw === 'true'
}

/**
 * 处理只读 Web 前端与 /api/* 路由。
 * 命中并完成响应返回 true；未命中返回 false，由上层继续返回 404。
 */
export async function handleWebRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  opts: WebHandlerOptions,
): Promise<boolean> {
  const { pathname } = url
  const method = req.method ?? 'GET'
  const webDir = opts.webDir ?? resolveDefaultWebDir()

  if (pathname === '/' || pathname === '/index.html') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    serveStaticFile(req, res, join(webDir, 'index.html'), 'no-cache', method === 'HEAD', 503)
    return true
  }

  if (pathname.startsWith('/assets/')) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    serveStaticAssetFromDir(
      req,
      res,
      pathname.slice('/assets/'.length),
      join(webDir, 'assets'),
      method === 'HEAD',
    )
    return true
  }

  if (pathname === '/share' || pathname.startsWith('/share/')) {
    if (!opts.shareSecret) return false
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD', SHARE_HEADERS)
      return true
    }
    const headOnly = method === 'HEAD'
    if (pathname.startsWith('/share/assets/')) {
      serveStaticAssetFromDir(
        req,
        res,
        pathname.slice('/share/assets/'.length),
        join(webDir, 'share', 'assets'),
        headOnly,
        SHARE_HEADERS,
      )
      return true
    }
    const match = SHARE_ROUTE_RE.exec(pathname)
    if (!match) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SHARE_HEADERS })
      res.end('not found')
      return true
    }
    const token = match[1]
    const subroute = match[2]
    const notePath = resolveShareToken(opts.ctx, opts.shareSecret, token)
    if (!notePath) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SHARE_HEADERS })
      res.end('not found')
      return true
    }
    if (!subroute) {
      serveStaticFile(
        req,
        res,
        join(webDir, 'share', 'share.html'),
        'no-cache',
        headOnly,
        503,
        SHARE_HEADERS,
      )
      return true
    }
    if (subroute === 'note') {
      let note
      try {
        note = readNote(opts.ctx, notePath)
      } catch (err) {
        if (err instanceof VaultPathError || err instanceof VaultError) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SHARE_HEADERS })
          res.end('not found')
          return true
        }
        throw err
      }
      // 剥离 frontmatter，仅下发去目录的文件名标题与正文，不泄露 vault 相对路径及元数据
      const body = extractFrontmatter(note.content ?? '').rest
      const etag = etagOf(body)
      const etagHeader = `"${etag}"`
      const inm = req.headers['if-none-match']
      if (etagMatchesHeader(typeof inm === 'string' ? inm : undefined, etag)) {
        res.writeHead(304, { etag: etagHeader, 'cache-control': 'no-store', ...SHARE_HEADERS })
        res.end()
        return true
      }
      const title = basename(note.path).replace(/\.md$/i, '')
      sendJson(res, 200, { title, content: body, etag }, headOnly, {
        etag: etagHeader,
        ...SHARE_HEADERS,
      })
      return true
    }
    // subroute === 'asset'：仅放行当前正文实际引用的图片（白名单按 note-index revision 懒缓存）
    const pathParam = url.searchParams.get('path')
    const nameParam = url.searchParams.get('name')
    if ((pathParam === null) === (nameParam === null)) {
      sendJson(res, 400, { error: 'path 与 name 必须二选一' }, headOnly, SHARE_HEADERS)
      return true
    }
    const allowed = getAllowedShareAssets(opts.ctx, notePath)
    if (!allowed) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SHARE_HEADERS })
      res.end('not found')
      return true
    }
    if (nameParam !== null) {
      const rawName = nameParam.trim().replace(/\\/g, '/')
      if (!rawName || rawName.includes('/') || rawName.includes('\0')) {
        sendJson(res, 400, { error: 'name 只能是文件名，不含路径' }, headOnly, SHARE_HEADERS)
        return true
      }
      if (
        !allowed.names.has(rawName.toLowerCase()) ||
        !ASSET_CONTENT_TYPES[extname(rawName).toLowerCase()]
      ) {
        serveVaultAsset(req, res, null, headOnly, SHARE_HEADERS)
        return true
      }
      serveVaultAsset(
        req,
        res,
        findAssetByName(opts.ctx.root, rawName, archiveDirOf(opts.ctx)),
        headOnly,
        SHARE_HEADERS,
      )
      return true
    }
    const kindParam = url.searchParams.get('kind')
    const resolved =
      kindParam === 'wiki'
        ? resolveWikiAssetPath(pathParam as string, notePath)
        : resolveVaultAssetPath(pathParam as string, notePath)
    if (
      !resolved ||
      !allowed.paths.has(resolved) ||
      !ASSET_CONTENT_TYPES[extname(resolved).toLowerCase()]
    ) {
      serveVaultAsset(req, res, null, headOnly, SHARE_HEADERS)
      return true
    }
    let abs: string
    try {
      abs = resolveWithin(opts.ctx.root, resolved, { checkExcluded: true })
    } catch {
      serveVaultAsset(req, res, null, headOnly, SHARE_HEADERS)
      return true
    }
    serveVaultAsset(req, res, abs, headOnly, SHARE_HEADERS)
    return true
  }

  if (pathname === '/api/share-link') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    if (!opts.shareSecret) {
      sendJson(res, 404, { error: '未启用分享功能' }, method === 'HEAD')
      return true
    }
    const relPath = url.searchParams.get('path')
    if (!relPath || !relPath.trim()) {
      sendJson(res, 400, { error: '缺少 path 参数' }, method === 'HEAD')
      return true
    }
    try {
      const { rel, abs } = resolveNotePath(opts.ctx.root, relPath)
      let st: Stats | null = null
      try {
        st = lstatSync(abs)
      } catch {
        // missing file handled below
      }
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        sendJson(res, 404, { error: `笔记不存在: ${rel}` }, method === 'HEAD')
        return true
      }
      const canonicalRel = findCanonicalNotePath(opts.ctx, rel)
      if (!canonicalRel) {
        sendJson(res, 404, { error: `笔记不存在: ${rel}` }, method === 'HEAD')
        return true
      }
      const token = shareTokenOf(canonicalRel, opts.shareSecret)
      sendJson(res, 200, { token, urlPath: `/share/${token}` }, method === 'HEAD')
    } catch (err) {
      if (err instanceof VaultPathError || err instanceof VaultError) {
        sendJson(res, 400, { error: err.message }, method === 'HEAD')
        return true
      }
      throw err
    }
    return true
  }

  if (pathname === '/api/notes') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    try {
      const includeArchived = parseIncludeArchived(url)
      const archiveDir = archiveDirOf(opts.ctx)
      const allNotes = listNotes(opts.ctx, { includeArchived: true, limit: Infinity })
      let archivedCount = 0
      const activeNotes = includeArchived ? allNotes : []
      for (const note of allNotes) {
        if (isArchivedPath(note.path, archiveDir)) {
          archivedCount += 1
        } else if (!includeArchived) {
          activeNotes.push(note)
        }
      }
      const notes = includeArchived ? allNotes : activeNotes
      sendJson(
        res,
        200,
        {
          notes,
          total: notes.length,
          archivedCount,
          archiveDir,
          shareEnabled: Boolean(opts.shareSecret),
        },
        method === 'HEAD',
      )
    } catch (err) {
      if (err instanceof VaultPathError || err instanceof VaultError) {
        sendJson(res, 400, { error: err.message }, method === 'HEAD')
        return true
      }
      throw err
    }
    return true
  }

  if (pathname === '/api/note') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    const relPath = url.searchParams.get('path')
    if (!relPath || !relPath.trim()) {
      sendJson(res, 400, { error: '缺少 path 参数' }, method === 'HEAD')
      return true
    }
    try {
      const note = readNote(opts.ctx, relPath)
      const etagHeader = `"${note.etag}"`
      const inm = req.headers['if-none-match']
      if (etagMatchesHeader(typeof inm === 'string' ? inm : undefined, note.etag)) {
        res.writeHead(304, { etag: etagHeader, 'cache-control': 'no-store' })
        res.end()
        return true
      }
      sendJson(res, 200, note, method === 'HEAD', { etag: etagHeader })
    } catch (err) {
      if (err instanceof VaultPathError) {
        sendJson(res, 400, { error: err.message }, method === 'HEAD')
        return true
      }
      if (err instanceof VaultError) {
        const status = err.code === 'NOT_FOUND' ? 404 : 400
        sendJson(res, status, { error: err.message }, method === 'HEAD')
        return true
      }
      throw err
    }
    return true
  }

  if (pathname === '/api/search') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    const query = url.searchParams.get('q') ?? ''
    if (query === '') {
      sendJson(res, 400, { error: '缺少查询词 q' }, method === 'HEAD')
      return true
    }
    const modeParam = url.searchParams.get('mode')
    const mode = modeParam === 'path' ? 'path' : 'content'
    const ignoreCaseRaw = url.searchParams.get('ignoreCase')
    const ignoreCase = ignoreCaseRaw !== '0' && ignoreCaseRaw !== 'false'
    const limitParam = url.searchParams.get('limit')?.trim()
    const limitRaw = limitParam ? Number(limitParam) : 100
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.trunc(limitRaw))) : 100
    const includeArchived = parseIncludeArchived(url)

    const ac = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) ac.abort()
    }
    req.on('close', onClose)
    try {
      const hits = await searchNotes(opts.ctx, {
        query,
        regex: false,
        pathOnly: mode === 'path',
        ignoreCase,
        contextLines: mode === 'path' ? 0 : 1,
        limit,
        includeArchived,
        signal: ac.signal,
      })
      if (!res.destroyed && !res.writableEnded) {
        sendJson(res, 200, { query, mode, hits }, method === 'HEAD')
      }
    } catch (err) {
      if (err instanceof SearchAbortedError) {
        return true
      }
      if (err instanceof VaultPathError || err instanceof VaultError) {
        sendJson(res, 400, { error: err.message }, method === 'HEAD')
        return true
      }
      throw err
    } finally {
      req.off('close', onClose)
    }
    return true
  }

  if (pathname === '/api/tags') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    try {
      const includeArchived = parseIncludeArchived(url)
      const tags = buildTagIndex(opts.ctx, { includeArchived })
      const tagParam = url.searchParams.get('tag')
      if (tagParam !== null) {
        const tag = normalizeTagQuery(tagParam)
        sendJson(res, 200, { tag, paths: expandTagPaths(tags, tag) }, method === 'HEAD')
        return true
      }
      sendJson(res, 200, { tags, total: tags.length }, method === 'HEAD')
    } catch (err) {
      if (err instanceof VaultPathError || err instanceof VaultError) {
        sendJson(res, 400, { error: err.message }, method === 'HEAD')
        return true
      }
      throw err
    }
    return true
  }

  if (pathname === '/api/asset') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    const pathParam = url.searchParams.get('path')
    const nameParam = url.searchParams.get('name')
    if ((pathParam === null) === (nameParam === null)) {
      sendJson(res, 400, { error: 'path 与 name 必须二选一' }, method === 'HEAD')
      return true
    }
    try {
      // path：按 vault 相对路径直取（含 ../ 越界与保留目录校验）；
      // name：Obsidian `![[a.png]]` 嵌入式的全库文件名搜索，带路径分隔符属于非法输入
      if (pathParam !== null) {
        const abs = resolveWithin(opts.ctx.root, pathParam, { checkExcluded: true })
        serveVaultAsset(req, res, abs, method === 'HEAD')
        return true
      }
      const rawName = (nameParam as string).trim().replace(/\\/g, '/')
      if (!rawName || rawName.includes('/') || rawName.includes('\0')) {
        sendJson(res, 400, { error: 'name 只能是文件名，不含路径' }, method === 'HEAD')
        return true
      }
      // 非白名单扩展名直接拒绝，避免触发全库同步扫盘
      if (!ASSET_CONTENT_TYPES[extname(rawName).toLowerCase()]) {
        serveVaultAsset(req, res, null, method === 'HEAD')
        return true
      }
      serveVaultAsset(
        req,
        res,
        findAssetByName(opts.ctx.root, rawName, archiveDirOf(opts.ctx)),
        method === 'HEAD',
      )
    } catch (err) {
      if (err instanceof VaultPathError || err instanceof VaultError) {
        sendJson(res, 400, { error: err.message }, method === 'HEAD')
        return true
      }
      throw err
    }
    return true
  }

  if (pathname === '/api/backlinks') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    const relPath = url.searchParams.get('path')
    if (!relPath || !relPath.trim()) {
      sendJson(res, 400, { error: '缺少 path 参数' }, method === 'HEAD')
      return true
    }
    try {
      const includeArchived = parseIncludeArchived(url)
      const { rel } = resolveNotePath(opts.ctx.root, relPath)
      sendJson(
        res,
        200,
        { path: rel, backlinks: findBacklinks(opts.ctx, rel, { includeArchived }) },
        method === 'HEAD',
      )
    } catch (err) {
      if (err instanceof VaultPathError || err instanceof VaultError) {
        sendJson(res, 400, { error: err.message }, method === 'HEAD')
        return true
      }
      throw err
    }
    return true
  }

  if (pathname === '/api/graph') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    try {
      const includeArchived = parseIncludeArchived(url)
      const { body, etag } = buildVaultGraphSerialized(opts.ctx, { includeArchived })
      const etagHeader = `"${etag}"`
      const inm = req.headers['if-none-match']
      if (etagMatchesHeader(typeof inm === 'string' ? inm : undefined, etag)) {
        res.writeHead(304, { etag: etagHeader, 'cache-control': 'no-store' })
        res.end()
        return true
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        etag: etagHeader,
      })
      if (method === 'HEAD') {
        res.end()
        return true
      }
      res.end(body)
    } catch (err) {
      if (err instanceof VaultPathError || err instanceof VaultError) {
        sendJson(res, 400, { error: err.message }, method === 'HEAD')
        return true
      }
      throw err
    }
    return true
  }

  if (pathname === '/api/events') {
    if (method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return true
    }

    let closed = false
    let headersWritten = false
    const unsubscribe = opts.hub.subscribe({
      send(event: string, data: unknown) {
        if (closed || res.destroyed || res.writableEnded) {
          throw new Error('SSE client closed')
        }
        if (res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
          closed = true
          res.destroy()
          throw new Error('SSE client backpressure exceeded')
        }
        if (!headersWritten) {
          headersWritten = true
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          })
          res.flushHeaders()
        }
        res.write(formatSseMessage(event, data))
      },
      close() {
        if (closed) return
        closed = true
        if (!res.destroyed && !res.writableEnded) {
          res.end()
        }
      },
    })

    if (!unsubscribe) {
      if (!res.headersSent && !res.destroyed && !res.writableEnded) {
        sendJson(res, 503, { error: 'SSE 并发连接数已达上限' }, false)
      }
      return true
    }

    const cleanup = () => {
      if (closed) return
      closed = true
      unsubscribe()
    }
    req.on('close', cleanup)
    res.on('close', cleanup)
    return true
  }

  return false
}
