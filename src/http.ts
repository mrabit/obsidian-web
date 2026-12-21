import { createHash, timingSafeEqual } from 'node:crypto'
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { basename, extname, join } from 'node:path'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { AssetError, UPLOAD_ROUTE_PREFIX, UploadTicketStore, writeAssetStream } from './assets.ts'
import {
  AUDIT_SUBDIR,
  AuditLogger,
  DEFAULT_AUDIT_RETENTION_DAYS,
  type AuditBodyKind,
  type AuditClientInfo,
  type AuditHttpErrorDetail,
} from './audit.ts'
import { VaultChangeHub } from './events.ts'
import { TOOL_COUNT, createServer, toolKindOf } from './mcp.ts'
import { VERSION, uptimeSeconds } from './version.ts'
import { archiveDirOf, type VaultCtx } from './vault.ts'
import { handleWebRequest, invalidateAssetNameCache } from './web.ts'

/** 默认单次 POST 请求体上限（10 MiB），防止超大包耗尽内存 */
export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024

export interface HttpOptions extends VaultCtx {
  port: number
  host?: string
  /** 设置后所有 /mcp 请求必须带 `Authorization: Bearer <token>`；/healthz 与只读 Web 路由免鉴权 */
  authToken?: string
  /** 设置后启用 /share/<token> 访客单篇分享与 /api/share-link；未设置则分享路由统一 404 */
  shareSecret?: string
  /** 单次请求体最大字节数，默认 10 MiB */
  maxBodyBytes?: number
  /** Web 静态产物目录，默认指向 dist/web */
  webDir?: string
  /** 有活跃 SSE 客户端时的外部变更轮询周期（ms），默认 1500 */
  watchIntervalMs?: number
  /** SSE 保活心跳周期（ms），默认 25000 */
  heartbeatIntervalMs?: number
  /** 最大并发 SSE 连接数，默认 50 */
  maxSseClients?: number
  /** MCP 审计日志实例；传 false 禁用；缺省时自动写入 stdout 并落盘到 SNAPSHOT_DIR/audit/ */
  audit?: AuditLogger | false
  /** 审计日志保留天数（未传 audit 实例时生效），默认 30；0 表示仅输出 stdout */
  auditRetentionDays?: number
}

interface PendingToolCall {
  requestId: string | number
  name: string
  args?: Record<string, unknown>
}

function isJsonRpcId(v: unknown): v is string | number {
  return typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))
}

function httpErrorReason(status: number): string {
  switch (status) {
    case 400:
      return 'invalid MCP request'
    case 405:
      return 'method not allowed'
    case 406:
      return 'not acceptable'
    case 415:
      return 'unsupported media type'
    default:
      return `HTTP ${status}`
  }
}

function firstHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  return (Array.isArray(raw) ? raw[0] : raw)?.trim() || undefined
}

function extractClientContext(req: IncomingMessage): AuditClientInfo {
  const ip = req.socket.remoteAddress || undefined
  const forwardedFor = firstHeader(req, 'x-forwarded-for')
  const userAgent = firstHeader(req, 'user-agent')
  return {
    ...(ip ? { ip } : {}),
    ...(forwardedFor ? { forwardedFor } : {}),
    ...(userAgent ? { userAgent } : {}),
  }
}

const MAX_SINGLE_RPC_METHOD_LEN = 48

/**
 * 提取 JSON-RPC 请求里的 method 名称（仅用于 4xx 协议拒绝诊断，绝不碰 params 内容）。
 * 支持单条对象与 batch 数组（单条先截断防超长 method 掩盖同批后续 method，去重后最多保留前 10 个）。
 */
function extractRpcMethodSummary(body: unknown): string | undefined {
  const items = Array.isArray(body) ? body.slice(0, 50) : [body]
  const methods: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const method = (item as Record<string, unknown>).method
    if (typeof method !== 'string') continue
    const trimmed = method.trim()
    if (!trimmed) continue
    const bounded =
      trimmed.length > MAX_SINGLE_RPC_METHOD_LEN
        ? `${trimmed.slice(0, MAX_SINGLE_RPC_METHOD_LEN)}…`
        : trimmed
    if (seen.has(bounded)) continue
    seen.add(bounded)
    methods.push(bounded)
    if (methods.length >= 10) break
  }
  return methods.length > 0 ? methods.join(', ') : undefined
}

function classifyBodyKind(raw: string, parsed: unknown): AuditBodyKind {
  if (raw === '') return 'empty'
  if (Array.isArray(parsed)) return 'array'
  if (parsed !== null && typeof parsed === 'object') return 'object'
  return 'primitive'
}

function buildHttpErrorDetail(
  req: IncomingMessage,
  opts: {
    rpcMethod?: string
    bodyBytes?: number
    bodyKind?: AuditBodyKind
    includeContentType?: boolean
    includeAccept?: boolean
  } = {},
): AuditHttpErrorDetail | undefined {
  const detail: AuditHttpErrorDetail = {}
  if (opts.rpcMethod) detail.rpcMethod = opts.rpcMethod
  if (opts.bodyBytes !== undefined) detail.bodyBytes = opts.bodyBytes
  if (opts.bodyKind) detail.bodyKind = opts.bodyKind
  const protocolVersion = firstHeader(req, 'mcp-protocol-version')
  if (protocolVersion) detail.protocolVersion = protocolVersion
  if (firstHeader(req, 'mcp-session-id')) detail.hasSessionId = true
  if (opts.includeContentType) {
    const contentType = firstHeader(req, 'content-type')
    if (contentType) detail.contentType = contentType
  }
  if (opts.includeAccept) {
    const accept = firstHeader(req, 'accept')
    if (accept) detail.accept = accept
  }
  return Object.keys(detail).length > 0 ? detail : undefined
}

/**
 * 提取有效 JSON-RPC 2.0 Request（含 jsonrpc="2.0" 与非空 id）里的 tools/call 列表，
 * 用于兜底审计被 SDK 在进入 handler 前拦截（Zod 校验失败或未知工具）的调用。
 */
function extractPendingToolCalls(body: unknown): PendingToolCall[] {
  const items = Array.isArray(body) ? body : [body]
  const out: PendingToolCall[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const rpc = item as Record<string, unknown>
    if (rpc.jsonrpc !== '2.0' || !isJsonRpcId(rpc.id) || rpc.method !== 'tools/call') continue
    const params =
      rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
        ? (rpc.params as Record<string, unknown>)
        : undefined
    const name =
      typeof params?.name === 'string' && params.name.length > 0 ? params.name : '<invalid>'
    const args =
      params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : undefined
    out.push({ requestId: rpc.id, name, args })
  }
  return out
}

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`请求体超过上限（${limit} 字节）`)
    this.name = 'PayloadTooLargeError'
  }
}

/**
 * 固定长度摘要后做定长比较，既不泄漏 token 前缀，也不因长度不同提前返回。
 */
function tokenMatches(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given, 'utf8').digest()
  const b = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(a, b)
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PayloadTooLargeError(maxBytes)
  }

  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    total += buf.length
    if (total > maxBytes) {
      throw new PayloadTooLargeError(maxBytes)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total)
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return (await readRawBody(req, maxBytes)).toString('utf8')
}

const REDACTED_UPLOAD_PATH = `${UPLOAD_ROUTE_PREFIX}<redacted>`

function parseHostCandidate(proto: 'http' | 'https', raw: string | undefined): string | undefined {
  const candidate = raw?.trim()
  if (!candidate) return undefined
  try {
    const parsed = new URL(`${proto}://${candidate}`)
    if (
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname !== '/'
    ) {
      return undefined
    }
    return parsed.origin
  } catch {
    return undefined
  }
}

function resolveUploadBaseUrl(req: IncomingMessage): string | undefined {
  const rawProto = firstHeader(req, 'x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : 'http'
  const fwdHost = firstHeader(req, 'x-forwarded-host')?.split(',')[0]
  return parseHostCandidate(proto, fwdHost) ?? parseHostCandidate(proto, firstHeader(req, 'host'))
}

/** 早退拒绝上传请求时显式关闭连接并销毁未读请求流，防 curl -T / 反代遇到 Broken pipe 或 502 */
function sendUploadErrorAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
): void {
  req.on('error', () => {})
  if (!res.headersSent && !res.destroyed) {
    const headers: Record<string, string> = {
      'content-type': contentType,
      connection: 'close',
    }
    if (status === 405) headers.allow = 'PUT'
    res.writeHead(status, headers)
    res.end(body, () => {
      if (!req.destroyed) req.destroy()
    })
  } else if (!req.destroyed) {
    req.destroy()
  }
}

/**
 * 无状态 Streamable HTTP：每个请求一套 server+transport，不为会话保留内存。
 * 本服务只做文件读写，没有跨请求状态，无状态最简单也最不容易泄漏。
 */
export async function startHttpServer(opts: HttpOptions): Promise<Server> {
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const audit =
    opts.audit === false
      ? undefined
      : (opts.audit ??
        new AuditLogger({
          dir: join(opts.snapshots, AUDIT_SUBDIR),
          retentionDays: opts.auditRetentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS,
          stdout: true,
        }))
  const hub = new VaultChangeHub({
    root: opts.root,
    watchIntervalMs: opts.watchIntervalMs,
    heartbeatIntervalMs: opts.heartbeatIntervalMs,
    maxClients: opts.maxSseClients,
  })
  const uploadTickets = new UploadTicketStore()
  const vaultCtx: VaultCtx = {
    root: opts.root,
    snapshots: opts.snapshots,
    ...(opts.archiveDir !== undefined ? { archiveDir: opts.archiveDir } : {}),
    onChange: (ev) => {
      const archiveDir = archiveDirOf(vaultCtx)
      for (const rel of ev.paths) {
        if (extname(rel).toLowerCase() !== '.md') {
          invalidateAssetNameCache(opts.root, archiveDir, basename(rel))
        }
      }
      hub.notify(ev)
      opts.onChange?.(ev)
    },
  }

  const server = createHttpServer((req, res) => {
    void (async () => {
      let mcpAuditPath: string | undefined
      let mcpAuditClient: AuditClientInfo | undefined
      let isJsonRpcRoute = false
      try {
        // 请求行可能是 `//` 这类非法 target，new URL 会抛错；不能让它变成 unhandledRejection
        let url: URL
        try {
          url = new URL(req.url ?? '/', 'http://localhost')
        } catch {
          res.writeHead(400, { 'content-type': 'text/plain' })
          res.end('bad request')
          return
        }
        const { pathname } = url

        if (pathname === '/healthz') {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { 'content-type': 'text/plain', allow: 'GET, HEAD' })
            res.end('method not allowed')
            return
          }
          // 免鉴权，只回状态；不回传 vault 绝对路径，避免泄漏宿主目录结构
          res.writeHead(200, { 'content-type': 'application/json' })
          if (req.method === 'HEAD') {
            res.end()
            return
          }
          res.end(
            JSON.stringify({
              status: 'ok',
              version: VERSION,
              tools: TOOL_COUNT,
              uptimeSeconds: uptimeSeconds(),
            }),
          )
          return
        }

        // 一次性附件上传端点（挂在 /mcp/ 前缀下，复用反代透传并保持 /api/* 纯只读）
        if (pathname.startsWith(UPLOAD_ROUTE_PREFIX)) {
          const client = extractClientContext(req)
          mcpAuditPath = REDACTED_UPLOAD_PATH
          mcpAuditClient = client

          if (req.method !== 'PUT') {
            audit?.logHttpError({
              event: 'method_not_allowed',
              status: 405,
              httpPath: REDACTED_UPLOAD_PATH,
              method: req.method,
              client,
              error: 'method not allowed',
            })
            sendUploadErrorAndClose(req, res, 405, 'text/plain', 'method not allowed')
            return
          }

          const ticket = pathname.slice(UPLOAD_ROUTE_PREFIX.length)
          let claimed
          try {
            claimed = uploadTickets.claim(ticket)
          } catch (err) {
            const status = err instanceof AssetError ? err.status : 400
            const message = err instanceof Error ? err.message : String(err)
            audit?.logHttpError({
              event: status === 400 ? 'bad_request' : 'http_error',
              status,
              httpPath: REDACTED_UPLOAD_PATH,
              method: req.method,
              client,
              error: message,
            })
            sendUploadErrorAndClose(
              req,
              res,
              status,
              'application/json; charset=utf-8',
              JSON.stringify({ error: message }),
            )
            return
          }

          const uploadStart = performance.now()
          let uploadCompleted = false
          try {
            const declared = Number(req.headers['content-length'])
            if (Number.isFinite(declared) && declared > claimed.maxBytes) {
              const msg = `附件超过上限（${claimed.maxBytes} 字节）`
              audit?.logHttpError({
                event: 'payload_too_large',
                status: 413,
                httpPath: REDACTED_UPLOAD_PATH,
                method: req.method,
                detail: buildHttpErrorDetail(req, { includeContentType: true }),
                client,
                error: msg,
              })
              sendUploadErrorAndClose(
                req,
                res,
                413,
                'application/json; charset=utf-8',
                JSON.stringify({ error: msg }),
              )
              return
            }

            const result = await writeAssetStream(vaultCtx, claimed.path, req, {
              overwrite: claimed.overwrite,
              maxBytes: claimed.maxBytes,
            })
            uploadTickets.complete(ticket)
            uploadCompleted = true
            audit?.logToolCall({
              tool: 'assets_upload_put',
              kind: 'write',
              args: {
                path: claimed.path,
                sizeBytes: result.size,
              },
              result,
              ok: true,
              durationMs: performance.now() - uploadStart,
              client,
            })
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(JSON.stringify(result))
          } catch (err) {
            const isKnown = err instanceof AssetError
            const status = isKnown ? err.status : 500
            const rawMessage = err instanceof Error ? err.message : String(err)
            if (isKnown && status === 413) {
              audit?.logHttpError({
                event: 'payload_too_large',
                status: 413,
                httpPath: REDACTED_UPLOAD_PATH,
                method: req.method,
                detail: buildHttpErrorDetail(req, { includeContentType: true }),
                client,
                error: rawMessage,
              })
            } else {
              if (!isKnown) {
                console.error('[obsidian-web] asset upload error:', err)
              }
              audit?.logToolCall({
                tool: 'assets_upload_put',
                kind: 'write',
                args: { path: claimed.path },
                ok: false,
                error: isKnown ? rawMessage : 'Internal server error',
                durationMs: performance.now() - uploadStart,
                client,
              })
            }
            const publicMessage = isKnown ? rawMessage : 'Internal server error'
            sendUploadErrorAndClose(
              req,
              res,
              status,
              'application/json; charset=utf-8',
              JSON.stringify({ error: publicMessage }),
            )
          } finally {
            if (!uploadCompleted) uploadTickets.release(ticket)
          }
          return
        }

        // 客户端配置里常写 /mcp/；尾斜杠不能变成 404（旧代理实现不区分，升级后曾因此断连）
        if (pathname !== '/mcp' && pathname !== '/mcp/') {
          const handled = await handleWebRequest(req, res, url, {
            ctx: vaultCtx,
            hub,
            webDir: opts.webDir,
            shareSecret: opts.shareSecret,
          })
          if (!handled) {
            res.writeHead(404, { 'content-type': 'text/plain' })
            res.end('not found')
          }
          return
        }

        isJsonRpcRoute = true

        const client = extractClientContext(req)
        mcpAuditPath = pathname
        mcpAuditClient = client

        if (opts.authToken) {
          // auth-scheme 按 RFC 7235 不区分大小写；对 token 摘要做定长比较
          const header = req.headers.authorization ?? ''
          const given = /^bearer\s+(.+)$/i.exec(header.trim())?.[1] ?? ''
          if (!tokenMatches(given, opts.authToken)) {
            audit?.logHttpError({
              event: 'auth_failed',
              status: 401,
              httpPath: pathname,
              method: req.method,
              client,
              error: 'unauthorized',
            })
            res.writeHead(401, {
              'content-type': 'application/json',
              'www-authenticate': 'Bearer realm="obsidian-web"',
            })
            res.end(JSON.stringify({ error: 'unauthorized' }))
            return
          }
        }

        if (req.method !== 'POST') {
          audit?.logHttpError({
            event: 'method_not_allowed',
            status: 405,
            httpPath: pathname,
            method: req.method,
            detail: buildHttpErrorDetail(req, { includeAccept: true }),
            client,
            error: 'method not allowed',
          })
          res.writeHead(405, { 'content-type': 'text/plain', allow: 'POST' })
          res.end('method not allowed')
          return
        }

        let raw: string
        try {
          raw = await readBody(req, maxBodyBytes)
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            audit?.logHttpError({
              event: 'payload_too_large',
              status: 413,
              httpPath: pathname,
              method: req.method,
              detail: buildHttpErrorDetail(req, { includeContentType: true }),
              client,
              error: err.message,
            })
            req.on('error', () => {})
            if (!res.headersSent && !res.destroyed) {
              res.writeHead(413, {
                'content-type': 'application/json',
                connection: 'close',
              })
              res.end(JSON.stringify({ error: 'payload too large' }), () => {
                if (!req.destroyed) req.destroy()
              })
            } else if (!req.destroyed) {
              req.destroy()
            }
            return
          }
          audit?.logHttpError({
            event: 'bad_request',
            status: 400,
            httpPath: pathname,
            method: req.method,
            detail: buildHttpErrorDetail(req, { includeContentType: true }),
            client,
            error: err instanceof Error ? err.message : 'request body read failed',
          })
          // 客户端中途断连（TCP RST / aborted）直接安静收尾，不变成 unhandledRejection
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(400, { 'content-type': 'text/plain' })
            res.end('bad request')
          }
          return
        }

        let body: unknown
        try {
          body = raw === '' ? undefined : JSON.parse(raw)
        } catch {
          audit?.logHttpError({
            event: 'bad_request',
            status: 400,
            httpPath: pathname,
            method: req.method,
            detail: buildHttpErrorDetail(req, {
              bodyBytes: Buffer.byteLength(raw, 'utf8'),
              bodyKind: 'invalid_json',
              includeContentType: true,
            }),
            client,
            error: 'JSON parse error',
          })
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32700, message: 'Parse error' },
              id: null,
            }),
          )
          return
        }

        const pendingCalls = audit ? extractPendingToolCalls(body) : []
        const callStart = performance.now()
        // 只把 VaultCtx 传给 MCP 层，避免把 authToken 等 HTTP 凭证透传进工具上下文
        const mcp = createServer(vaultCtx, {
          audit,
          client,
          uploadTickets,
          uploadBaseUrl: resolveUploadBaseUrl(req),
          onToolEntered: (toolName, requestId) => {
            const idx = pendingCalls.findIndex(
              (c) => c.requestId === requestId && c.name === toolName,
            )
            if (idx !== -1) pendingCalls.splice(idx, 1)
          },
        })
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
        // 必须在 mcp.connect(transport) 之前挂 onerror：Protocol.connect 会读取并串联既有 onerror，
        // 从而捕获 SDK 在 400/406/415 等路径上抛出的实际协议拒绝原因，同时保留上层错误链。
        let transportError: string | undefined
        if (audit) {
          transport.onerror = (err) => {
            if (transportError !== undefined) return
            const msg = (err instanceof Error ? err.message : String(err)).trim()
            if (msg) transportError = msg
          }
        }
        res.on('close', () => {
          void transport.close().catch(() => {})
          void mcp.close().catch(() => {})
        })

        await mcp.connect(transport)
        await transport.handleRequest(req, res, body)

        if (audit) {
          if (res.statusCode >= 400) {
            // 传输层拒绝（如 406 缺 Accept、415 错误 Content-Type、400 空包/非法 JSON-RPC/协议版本不支持）记 HTTP 审计
            audit.logHttpError({
              event:
                res.statusCode === 400
                  ? 'bad_request'
                  : res.statusCode === 405
                    ? 'method_not_allowed'
                    : 'http_error',
              status: res.statusCode,
              httpPath: pathname,
              method: req.method,
              detail: buildHttpErrorDetail(req, {
                rpcMethod: extractRpcMethodSummary(body),
                bodyBytes: Buffer.byteLength(raw, 'utf8'),
                bodyKind: classifyBodyKind(raw, body),
                includeContentType: res.statusCode === 400 || res.statusCode === 415,
                includeAccept: res.statusCode === 400 || res.statusCode === 406,
              }),
              client,
              error: transportError ?? httpErrorReason(res.statusCode),
            })
          } else if (res.statusCode === 200 && res.writableEnded && pendingCalls.length > 0) {
            // 仅当传输层完整返回 200 且调用未进入工具 handler 时，补记被 SDK 拦截的校验失败或未知工具
            const durationMs = performance.now() - callStart
            for (const missed of pendingCalls) {
              const kind = toolKindOf(missed.name)
              audit.logToolCall({
                tool: missed.name,
                kind,
                args: missed.args,
                ok: false,
                durationMs,
                client,
                error: missed.name === '<invalid>' || kind ? '参数校验失败' : '未知工具',
              })
            }
          }
        }
      } catch (err) {
        console.error('[obsidian-web] unhandled error:', err)
        if (audit && mcpAuditPath) {
          audit.logHttpError({
            event: 'http_error',
            status: 500,
            httpPath: mcpAuditPath,
            method: req.method,
            client: mcpAuditClient,
            error: err instanceof Error ? err.message : 'Internal error',
          })
        }
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(500, { 'content-type': 'application/json' })
          if (req.method === 'HEAD') {
            res.end()
          } else if (isJsonRpcRoute) {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                error: { code: -32603, message: 'Internal error' },
                id: null,
              }),
            )
          } else {
            res.end(JSON.stringify({ error: 'Internal server error' }))
          }
        }
      }
    })()
  })

  // 包装 close()：先停止接收新连接，再立即释放活跃 SSE 连接与定时器及空闲 keep-alive，避免 srv.close() 挂起
  const origClose = server.close.bind(server)
  server.close = ((cb?: (err?: Error) => void) => {
    const result = origClose(cb)
    uploadTickets.clear()
    hub.close()
    server.closeIdleConnections()
    return result
  }) as Server['close']

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host ?? '0.0.0.0', () => {
      server.off('error', reject)
      resolve()
    })
  })

  return server
}

export function portOf(server: Server): number {
  return (server.address() as AddressInfo).port
}
