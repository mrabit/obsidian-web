import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startHttpServer, type HttpOptions } from '../src/http.ts'
import { makeSandbox, type Sandbox } from './helpers.ts'

type ExtraServerOpts = Pick<HttpOptions, 'authToken' | 'maxBodyBytes'>

/**
 * 断言失败时也要关掉监听，否则 node:test 会等不到进程退出。
 * 每个用例都必须走这个包装，不要在用例里直接 await srv.close()。
 */
async function withServer(
  fn: (ctx: { url: string; srv: Server; sb: Sandbox }) => Promise<void>,
  extra: ExtraServerOpts = {},
): Promise<void> {
  const sb = makeSandbox()
  const srv = await startHttpServer({ root: sb.vault, snapshots: sb.snapshots, port: 0, ...extra })
  const { port } = srv.address() as AddressInfo
  try {
    await fn({ url: `http://127.0.0.1:${port}`, srv, sb })
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()))
    sb.cleanup()
  }
}

test('HTTP 入口响应 /healthz，并拒绝非 GET/HEAD 方法', async () => {
  await withServer(async ({ url }) => {
    const getRes = await fetch(`${url}/healthz`)
    assert.equal(getRes.status, 200)

    const headRes = await fetch(`${url}/healthz`, { method: 'HEAD' })
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), '')

    const postRes = await fetch(`${url}/healthz`, { method: 'POST' })
    assert.equal(postRes.status, 405)
    assert.equal(postRes.headers.get('allow'), 'GET, HEAD')
  })
})

test('HTTP 入口在 /mcp 上完成 MCP 握手并调用工具', async () => {
  await withServer(async ({ url, sb }) => {
    sb.write('a.md', '# 标题\n\n正文\n')
    const client = new Client({ name: 'http-test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)))
    try {
      const r = await client.callTool({ name: 'notes_read', arguments: { path: 'a.md' } })
      const payload = JSON.parse((r as { content: Array<{ text: string }> }).content[0].text)
      assert.equal(payload.path, 'a.md')
    } finally {
      await client.close()
    }
  })
})

test('HTTP 入口拒绝未知路由、GET /mcp 返回 405、非法 JSON 返回 400', async () => {
  await withServer(async ({ url }) => {
    const notFound = await fetch(`${url}/nope`)
    assert.equal(notFound.status, 404)

    const methodNotAllowed = await fetch(`${url}/mcp`, { method: 'GET' })
    assert.equal(methodNotAllowed.status, 405)
    assert.equal(methodNotAllowed.headers.get('allow'), 'POST')

    const badJson = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json',
    })
    assert.equal(badJson.status, 400)
    const errBody = (await badJson.json()) as { error: { code: number } }
    assert.equal(errBody.error.code, -32700)
  })
})

test('非法请求行不让进程崩溃', async () => {
  await withServer(async ({ url }) => {
    const { connect } = await import('node:net')
    const { port } = new URL(url)
    const raw = await new Promise<string>((resolve) => {
      const sock = connect(Number(port), '127.0.0.1', () => {
        sock.write('POST // HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n')
      })
      let out = ''
      sock.on('data', (d) => (out += d.toString()))
      sock.on('close', () => resolve(out))
      sock.on('error', () => resolve(out))
      setTimeout(() => sock.destroy(), 500)
    })
    assert.match(raw, /400|bad request/)
    // 进程还活着：健康检查仍可用
    const res = await fetch(`${url}/healthz`)
    assert.equal(res.status, 200)
  })
})

test('/healthz 返回 JSON，含状态、版本、工具数与运行时长', async () => {
  await withServer(async ({ url }) => {
    const res = await fetch(`${url}/healthz`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /application\/json/)
    const body = (await res.json()) as Record<string, unknown>
    assert.equal(body.status, 'ok')
    assert.equal(typeof body.version, 'string')
    assert.equal(body.tools, 17)
    assert.equal(typeof body.uptimeSeconds, 'number')
    // 免鉴权接口不回传 vault 绝对路径，避免泄漏宿主目录结构
    assert.ok(!('vault' in body))
  })
})

test('/healthz 的版本与 package.json 一致', async () => {
  await withServer(async ({ url }) => {
    const body = (await (await fetch(`${url}/healthz`)).json()) as { version: string }
    const { readFileSync } = await import('node:fs')
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(body.version, pkg.version)
  })
})

test('/mcp/ 带尾斜杠与 /mcp 等价', async () => {
  await withServer(async ({ url }) => {
    const res = await fetch(`${url}/mcp/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 't', version: '0' },
        },
      }),
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /obsidian-web/)
  })
})

test('配置了 AUTH_TOKEN 时，无 token 的请求被拒', async () => {
  await withServer(
    async ({ url }) => {
      const res = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(res.status, 401)
    },
    { authToken: 'secret-token' },
  )
})

test('配置了 AUTH_TOKEN 时，错误的 token 被拒', async () => {
  await withServer(
    async ({ url }) => {
      const res = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer wrong',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(res.status, 401)
    },
    { authToken: 'secret-token' },
  )
})

test('Authorization scheme 大小写不敏感（RFC 7235）', async () => {
  await withServer(
    async ({ url }) => {
      const res = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'bearer secret-token',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 't', version: '0' },
          },
        }),
      })
      assert.equal(res.status, 200)
    },
    { authToken: 'secret-token' },
  )
})

test('配置了 AUTH_TOKEN 时，正确 token 可正常握手', async () => {
  await withServer(
    async ({ url }) => {
      const client = new Client({ name: 'auth-test', version: '0' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
          requestInit: { headers: { Authorization: 'Bearer secret-token' } },
        }),
      )
      try {
        const r = await client.listTools()
        assert.equal(r.tools.length, 17)
      } finally {
        await client.close()
      }
    },
    { authToken: 'secret-token' },
  )
})

test('/healthz 不需要 token（供容器 HEALTHCHECK 用）', async () => {
  await withServer(
    async ({ url }) => {
      const res = await fetch(`${url}/healthz`)
      assert.equal(res.status, 200)
    },
    { authToken: 'secret-token' },
  )
})

test('客户端发送请求体中途断连不会触发 unhandledRejection 杀掉进程', async () => {
  await withServer(async ({ url }) => {
    const { connect } = await import('node:net')
    const { port } = new URL(url)
    await new Promise<void>((resolve) => {
      const sock = connect(Number(port), '127.0.0.1', () => {
        // 声明 Content-Length 为 1000，但只写一小段就强制销毁连接（RST）
        sock.write(
          'POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"partial":',
        )
        setTimeout(() => {
          sock.destroy()
          resolve()
        }, 20)
      })
      sock.on('error', () => resolve())
    })
    // 等一个 tick 确认没有未捕获异常，并且服务依旧健康
    await new Promise((r) => setTimeout(r, 50))
    const res = await fetch(`${url}/healthz`)
    assert.equal(res.status, 200)
  })
})

test('超大请求体（含 Content-Length 与分块 chunked）均返回 413 Payload Too Large', async () => {
  await withServer(
    async ({ url }) => {
      const res = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ data: 'x'.repeat(500) }),
      })
      assert.equal(res.status, 413)

      const { connect } = await import('node:net')
      const { port } = new URL(url)
      const chunk = 'a'.repeat(300)
      const chunkedRaw = await new Promise<string>((resolve) => {
        const sock = connect(Number(port), '127.0.0.1', () => {
          sock.write(
            'POST /mcp HTTP/1.1\r\n' +
              'Host: localhost\r\n' +
              'Content-Type: application/json\r\n' +
              'Transfer-Encoding: chunked\r\n\r\n' +
              `${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`,
          )
        })
        let out = ''
        sock.on('data', (d) => (out += d.toString()))
        sock.on('close', () => resolve(out))
        sock.on('error', () => resolve(out))
        setTimeout(() => sock.destroy(), 500)
      })
      assert.match(chunkedRaw, /HTTP\/1\.1 413/)
    },
    { maxBodyBytes: 256 },
  )
})
