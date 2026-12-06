import { existsSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { VaultChangeHub } from './events.ts'
import { VaultPathError } from './paths.ts'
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
