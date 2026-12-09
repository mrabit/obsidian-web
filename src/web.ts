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
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findBacklinks } from './backlinks.ts'
import type { VaultChangeHub } from './events.ts'
import { buildVaultGraph } from './graph.ts'
import { etagOf, etagOfBytes } from './hash.ts'
import { isExcluded, resolveNotePath, resolveWithin, VaultPathError } from './paths.ts'
import { searchNotes } from './search.ts'
import { buildTagIndex, expandTagPaths } from './tags.ts'
import { normalizeTagQuery } from './tag-syntax.ts'
import { VaultError, listNotes, readNote, type VaultCtx } from './vault.ts'

export interface WebHandlerOptions {
  ctx: VaultCtx
  hub: VaultChangeHub
  webDir?: string
}

const SAFE_ASSET_NAME_RE = /^[a-zA-Z0-9._-]+$/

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

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow })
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
  res: ServerResponse,
  absPath: string,
  cacheControl: string,
  headOnly: boolean,
  missingStatus = 404,
): void {
  if (!existsSync(absPath)) {
    res.writeHead(missingStatus, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(missingStatus === 503 ? 'web assets not built (run npm run build)' : 'not found')
    return
  }
  let st
  try {
    st = statSync(absPath)
  } catch {
    res.writeHead(missingStatus, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(missingStatus === 503 ? 'web assets unavailable' : 'not found')
    return
  }
  if (!st.isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
    return
  }
  const ext = extname(absPath).toLowerCase()
  const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream'
  const buf = readFileSync(absPath)
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': String(buf.length),
    'cache-control': cacheControl,
  })
  if (headOnly) {
    res.end()
    return
  }
  res.end(buf)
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

/** 按 vault 缓存 `文件名(小写) -> 相对路径`，避免多图笔记每次 304 协商都重复同步扫全库 */
const ASSET_NAME_CACHE_LIMIT = 2000
const assetNameCache = new Map<string, Map<string, string>>()

function assetNameCacheOf(root: string): Map<string, string> {
  let cache = assetNameCache.get(root)
  if (!cache) {
    cache = new Map()
    assetNameCache.set(root, cache)
  }
  return cache
}

/** 仅供测试：清空附件名查找缓存 */
export function resetAssetNameCache(): void {
  assetNameCache.clear()
}

/**
 * 附件名全库搜索：Obsidian 的 `![[a.png]]` 嵌入通常不带路径，按文件名大小写不敏感、
 * 字典序取第一个命中。不跟随符号链接、跳过保留目录，异常目录容错跳过。
 */
function findAssetByName(root: string, name: string): string | null {
  const wanted = name.trim().replace(/\\/g, '/').toLowerCase()
  if (!wanted || wanted.includes('/') || wanted.includes('\0')) return null
  if (!existsSync(root)) return null
  try {
    if (!statSync(root).isDirectory()) return null
  } catch {
    return null
  }

  // 快路径：命中缓存且目标文件仍在、非软链、不在保留目录，直接复用免全库扫盘
  const cache = assetNameCacheOf(root)
  const cachedRel = cache.get(wanted)
  if (cachedRel !== undefined) {
    if (!isExcluded(cachedRel)) {
      const cachedAbs = join(root, cachedRel)
      try {
        const st = lstatSync(cachedAbs)
        if (!st.isSymbolicLink() && st.isFile()) return cachedAbs
      } catch {
        // 文件已被删或移走，下面清缓存并回退全库扫描
      }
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
      } else if (entry.isFile() && entry.name.toLowerCase() === wanted) {
        if (found === null || rel.localeCompare(found) < 0) found = rel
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
): void {
  const notFound = (): void => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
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
    res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('asset too large')
    return
  }
  let buf: Buffer
  try {
    buf = readFileSync(abs)
  } catch {
    notFound()
    return
  }
  const etag = etagOfBytes(buf)
  const inm = req.headers['if-none-match']
  if (etagMatchesHeader(typeof inm === 'string' ? inm : undefined, etag)) {
    res.writeHead(304, { etag: `"${etag}"`, 'cache-control': 'no-cache' })
    res.end()
    return
  }
  const headers: Record<string, string> = {
    'content-type': contentType,
    'content-length': String(buf.length),
    // 图片允许协商缓存（切笔记回来走 304），但不能长缓存：外部改盘后要能刷出新图
    'cache-control': 'no-cache',
    etag: `"${etag}"`,
    'x-content-type-options': 'nosniff',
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
    serveStaticFile(res, join(webDir, 'index.html'), 'no-cache', method === 'HEAD', 503)
    return true
  }

  if (pathname.startsWith('/assets/')) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    const rawName = pathname.slice('/assets/'.length)
    if (!rawName || rawName.includes('/')) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return true
    }
    let decoded: string
    try {
      decoded = decodeURIComponent(rawName)
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('bad request')
      return true
    }
    if (
      !SAFE_ASSET_NAME_RE.test(decoded) ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('..')
    ) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('bad request')
      return true
    }
    serveStaticFile(res, join(webDir, 'assets', decoded), 'no-cache', method === 'HEAD', 404)
    return true
  }

  if (pathname === '/api/notes') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    const notes = listNotes(opts.ctx, { limit: 10_000 })
    sendJson(res, 200, { notes, total: notes.length }, method === 'HEAD')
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
        const status = err.message.startsWith('笔记不存在:') ? 404 : 400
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

    try {
      const hits = await searchNotes(opts.ctx, {
        query,
        regex: false,
        pathOnly: mode === 'path',
        ignoreCase,
        contextLines: mode === 'path' ? 0 : 1,
        limit,
      })
      sendJson(res, 200, { query, mode, hits }, method === 'HEAD')
    } catch (err) {
      if (err instanceof VaultPathError || err instanceof VaultError) {
        sendJson(res, 400, { error: err.message }, method === 'HEAD')
        return true
      }
      throw err
    }
    return true
  }

  if (pathname === '/api/tags') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD')
      return true
    }
    try {
      const tags = buildTagIndex(opts.ctx)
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
      serveVaultAsset(req, res, findAssetByName(opts.ctx.root, rawName), method === 'HEAD')
    } catch (err) {
      if (err instanceof VaultPathError) {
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
      const { rel } = resolveNotePath(opts.ctx.root, relPath)
      sendJson(res, 200, { path: rel, backlinks: findBacklinks(opts.ctx, rel) }, method === 'HEAD')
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
      const graph = buildVaultGraph(opts.ctx)
      const body = JSON.stringify(graph)
      const etag = etagOf(body)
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
        if (closed || res.destroyed || res.writableEnded) return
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
      sendJson(res, 503, { error: 'SSE 并发连接数已达上限' }, false)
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
