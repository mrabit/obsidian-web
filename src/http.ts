import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { VaultChangeHub } from './events.ts'
import { TOOL_COUNT, createServer } from './mcp.ts'
import { VERSION, uptimeSeconds } from './version.ts'
import type { VaultCtx } from './vault.ts'
import { handleWebRequest } from './web.ts'

/** 默认单次 POST 请求体上限（10 MiB），防止超大包耗尽内存 */
export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024

export interface HttpOptions extends VaultCtx {
  port: number
  host?: string
  /** 设置后所有 /mcp 请求必须带 `Authorization: Bearer <token>`；/healthz 与只读 Web 路由免鉴权 */
  authToken?: string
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

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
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
  return Buffer.concat(chunks, total).toString('utf8')
}

/**
 * 无状态 Streamable HTTP：每个请求一套 server+transport，不为会话保留内存。
 * 本服务只做文件读写，没有跨请求状态，无状态最简单也最不容易泄漏。
 */
export async function startHttpServer(opts: HttpOptions): Promise<Server> {
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const hub = new VaultChangeHub({
    root: opts.root,
    snapshots: opts.snapshots,
    watchIntervalMs: opts.watchIntervalMs,
    heartbeatIntervalMs: opts.heartbeatIntervalMs,
    maxClients: opts.maxSseClients,
  })
  const vaultCtx: VaultCtx = {
    root: opts.root,
    snapshots: opts.snapshots,
    onChange: (ev) => {
      hub.notify(ev)
      opts.onChange?.(ev)
    },
  }

  const server = createHttpServer((req, res) => {
    void (async () => {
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

        // 客户端配置里常写 /mcp/；尾斜杠不能变成 404（旧代理实现不区分，升级后曾因此断连）
        if (pathname !== '/mcp' && pathname !== '/mcp/') {
          const handled = await handleWebRequest(req, res, url, {
            ctx: vaultCtx,
            hub,
            webDir: opts.webDir,
          })
          if (!handled) {
            res.writeHead(404, { 'content-type': 'text/plain' })
            res.end('not found')
          }
          return
        }

        if (opts.authToken) {
          // auth-scheme 按 RFC 7235 不区分大小写；对 token 摘要做定长比较
          const header = req.headers.authorization ?? ''
          const given = /^bearer\s+(.+)$/i.exec(header.trim())?.[1] ?? ''
          if (!tokenMatches(given, opts.authToken)) {
            res.writeHead(401, {
              'content-type': 'application/json',
              'www-authenticate': 'Bearer realm="obsidian-web"',
            })
            res.end(JSON.stringify({ error: 'unauthorized' }))
            return
          }
        }

        if (req.method !== 'POST') {
          res.writeHead(405, { 'content-type': 'text/plain', allow: 'POST' })
          res.end('method not allowed')
          return
        }

        let raw: string
        try {
          raw = await readBody(req, maxBodyBytes)
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            if (!res.headersSent && !res.destroyed) {
              res.writeHead(413, {
                'content-type': 'application/json',
                connection: 'close',
              })
              res.end(JSON.stringify({ error: 'payload too large' }))
            }
            // 排空请求体前先挂 error 监听，防止客户端 RST 触发未捕获的流错误
            req.on('error', () => {})
            req.resume()
            return
          }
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

        // 只把 VaultCtx 传给 MCP 层，避免把 authToken 等 HTTP 凭证透传进工具上下文
        const mcp = createServer(vaultCtx)
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
        res.on('close', () => {
          void transport.close()
          void mcp.close()
        })

        await mcp.connect(transport)
        await transport.handleRequest(req, res, body)
      } catch (err) {
        console.error('[obsidian-web] unhandled error:', err)
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32603, message: 'Internal error' },
              id: null,
            }),
          )
        }
      }
    })()
  })

  // 包装 close()：先停止接收新连接，再立即释放活跃 SSE 连接与定时器及空闲 keep-alive，避免 srv.close() 挂起
  const origClose = server.close.bind(server)
  server.close = ((cb?: (err?: Error) => void) => {
    const result = origClose(cb)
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
