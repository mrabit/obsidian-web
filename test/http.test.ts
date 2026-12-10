import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { AUDIT_SUBDIR, type AuditRecord } from '../src/audit.ts'
import { startHttpServer, type HttpOptions } from '../src/http.ts'
import { makeSandbox, type Sandbox } from './helpers.ts'

type ExtraServerOpts = Pick<HttpOptions, 'authToken' | 'maxBodyBytes' | 'audit' | 'archiveDir'>

/**
 * 断言失败时也要关掉监听，否则 node:test 会等不到进程退出。
 * 每个用例都必须走这个包装，不要在用例里直接 await srv.close()。
 */
async function withServer(
  fn: (ctx: { url: string; srv: Server; sb: Sandbox }) => Promise<void>,
  extra: ExtraServerOpts = {},
): Promise<void> {
  const sb = makeSandbox()
  const srv = await startHttpServer({
    root: sb.vault,
    snapshots: sb.snapshots,
    port: 0,
    audit: false,
    ...extra,
  })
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
    assert.equal(body.tools, 18)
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
        assert.equal(r.tools.length, 18)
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

test('HTTP 审计日志落盘记录工具调用、参数校验失败、未知工具与 401/405/400/413 且绝不泄漏 token 与正文', async () => {
  await withServer(
    async ({ url, sb }) => {
      sb.write('secret.md', 'TOP_SECRET_NOTE_BODY\n')

      // 1. 401 鉴权失败（带错误 token 与 X-Forwarded-For / User-Agent）
      const unauth = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer WRONG-SECRET-TOKEN',
          'x-forwarded-for': '198.51.100.42',
          'user-agent': 'AuditProbe/1.0',
        },
        body: '{}',
      })
      assert.equal(unauth.status, 401)

      // 2. 405 方法不允许
      const getMcp = await fetch(`${url}/mcp`, {
        method: 'GET',
        headers: { authorization: 'Bearer audit-token-xyz' },
      })
      assert.equal(getMcp.status, 405)

      // 3. 400 非法 JSON
      const badJson = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer audit-token-xyz',
        },
        body: '{broken',
      })
      assert.equal(badJson.status, 400)

      // 4. 413 超大包
      const tooLarge = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer audit-token-xyz',
        },
        body: JSON.stringify({ data: 'x'.repeat(600) }),
      })
      assert.equal(tooLarge.status, 413)

      // 5. 合法工具调用 + Zod 校验失败 + 未知工具名
      const client = new Client({ name: 'http-audit-client', version: '0.1.0' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${url}/mcp/`), {
          requestInit: { headers: { Authorization: 'Bearer audit-token-xyz' } },
        }),
      )
      try {
        await client.callTool({ name: 'notes_read', arguments: { path: 'secret.md' } })
        const invalidArgs = await client.callTool({
          name: 'notes_write',
          arguments: { path: 'secret.md', content: 'SECRET_WRITE_CONTENT' }, // 缺必填 mode
        })
        assert.equal(invalidArgs.isError, true)
        const unknownTool = await client.callTool({
          name: 'notes_nonexistent',
          arguments: { secret: 'SECRET_UNKNOWN_ARG' },
        })
        assert.equal(unknownTool.isError, true)
      } finally {
        await client.close()
      }

      const auditDir = join(sb.snapshots, AUDIT_SUBDIR)
      const files = readdirSync(auditDir)
      assert.equal(files.length, 1)
      assert.match(files[0], /^\d{4}-\d{2}-\d{2}\.jsonl$/)

      const raw = readFileSync(join(auditDir, files[0]), 'utf8')
      // 绝不泄露任何 token 或笔记正文
      assert.equal(raw.includes('audit-token-xyz'), false)
      assert.equal(raw.includes('WRONG-SECRET-TOKEN'), false)
      assert.equal(raw.includes('TOP_SECRET_NOTE_BODY'), false)
      assert.equal(raw.includes('SECRET_WRITE_CONTENT'), false)
      assert.equal(raw.includes('SECRET_UNKNOWN_ARG'), false)

      const records = raw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as AuditRecord)

      const authFail = records.find((r) => r.event === 'auth_failed')
      assert.ok(authFail)
      assert.equal(authFail.status, 401)
      assert.equal(authFail.client?.forwardedFor, '198.51.100.42')
      assert.equal(authFail.client?.userAgent, 'AuditProbe/1.0')

      assert.ok(records.some((r) => r.event === 'method_not_allowed' && r.status === 405))
      assert.ok(records.some((r) => r.event === 'bad_request' && r.status === 400))
      const rec413 = records.find((r) => r.event === 'payload_too_large' && r.status === 413)
      assert.ok(rec413)
      assert.equal(rec413.detail?.contentType, 'application/json')

      const readRec = records.find((r) => r.event === 'tool_call' && r.tool === 'notes_read')
      assert.ok(readRec)
      assert.equal(readRec.ok, true)
      assert.equal(readRec.args?.path, 'secret.md')

      const badWrite = records.find((r) => r.event === 'tool_call' && r.tool === 'notes_write')
      assert.ok(badWrite)
      assert.equal(badWrite.ok, false)
      assert.equal(badWrite.kind, 'destructive')
      assert.equal(badWrite.args?.contentLen, 'SECRET_WRITE_CONTENT'.length)
      assert.match(badWrite.error ?? '', /参数校验失败/)

      const unknownRec = records.find(
        (r) => r.event === 'tool_call' && r.tool === 'notes_nonexistent',
      )
      assert.ok(unknownRec)
      assert.equal(unknownRec.ok, false)
      assert.deepEqual(unknownRec.args, { argKeys: ['secret'] })
      assert.match(unknownRec.error ?? '', /未知工具/)
    },
    { authToken: 'audit-token-xyz', maxBodyBytes: 512, audit: undefined },
  )
})

test('HTTP 审计正确分流 406/415/空包 400/非法 JSON-RPC，且 batch 同名工具混合成功失败不错配', async () => {
  await withServer(
    async ({ url, sb }) => {
      // 1. 残缺 Accept 头（406）但 body 是 tools/call -> 应记 http_error 406 与 accept 头，绝不误报 tool_call 参数校验失败
      const notAcceptable = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'notes_read', arguments: { path: 'a.md' } },
        }),
      })
      assert.equal(notAcceptable.status, 406)

      // 2. 错误 Content-Type（415）
      const unsupportedMedia = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'notes_read', arguments: { path: 'a.md' } },
        }),
      })
      assert.equal(unsupportedMedia.status, 415)

      // 3. 空请求体（400）、非法 JSON-RPC 对象 {}（400）、损坏 JSON（400）与不支持的协议版本（400）
      const emptyBody = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: '',
      })
      assert.equal(emptyBody.status, 400)

      const invalidRpc = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: '{}',
      })
      assert.equal(invalidRpc.status, 400)

      const brokenJson = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: '{BROKEN_SECRET_BODY',
      })
      assert.equal(brokenJson.status, 400)

      // 3.1 非法 batch（400）：验证 array 形态、非对象/空白跳过、超长 method 单条截断不掩盖后续 method 与去重
      const longMethod = 'custom/' + 'x'.repeat(80) + '_TAIL'
      const invalidBatch = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify([
          null,
          'not-an-object',
          { method: '   ' },
          { method: longMethod },
          { method: 'tools/list' },
          { method: 'tools/list' },
        ]),
      })
      assert.equal(invalidBatch.status, 400)

      // 3.2 primitive JSON（400）：验证 bodyKind='primitive' 与 bodyBytes
      const primitiveBody = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: 'null',
      })
      assert.equal(primitiveBody.status, 400)

      const unsupportedProto = await fetch(`${url}/mcp/`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2099-01-01',
          'mcp-session-id': 'SENSITIVE_SESSION_ID_VALUE',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'notes_read', arguments: { path: 'SECRET_PARAM_PATH.md' } },
        }),
      })
      assert.equal(unsupportedProto.status, 400)

      // 3.5 GET /mcp/（405）带 Accept 与 Mcp-Session-Id：记录探测头但不泄露 session id 原值
      const getSseProbe = await fetch(`${url}/mcp/`, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'mcp-session-id': 'SENSITIVE_GET_SESSION_ID',
        },
      })
      assert.equal(getSseProbe.status, 405)

      // 4. JSON-RPC batch：同为 notes_write，第 1 条缺 mode 被 SDK 拒绝，第 2 条合法创建成功；
      //    外加缺 params.name 的畸形 tools/call 应归类为参数校验失败而非未知工具
      const batchRes = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify([
          {
            jsonrpc: '2.0',
            id: 101,
            method: 'tools/call',
            params: { name: 'notes_write', arguments: { path: 'bad.md', content: 'x' } },
          },
          {
            jsonrpc: '2.0',
            id: 102,
            method: 'tools/call',
            params: {
              name: 'notes_write',
              arguments: { path: 'good.md', content: '# ok\n', mode: 'create' },
            },
          },
          {
            jsonrpc: '2.0',
            id: 103,
            method: 'tools/call',
            params: { arguments: { path: 'x.md' } },
          },
        ]),
      })
      assert.equal(batchRes.status, 200)
      await batchRes.text()

      const auditDir = join(sb.snapshots, AUDIT_SUBDIR)
      const [file] = readdirSync(auditDir)
      const rawLog = readFileSync(join(auditDir, file), 'utf8')
      const records = rawLog
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as AuditRecord)

      // 绝不泄露畸形正文、params 值或 session id 原值
      assert.equal(rawLog.includes('BROKEN_SECRET_BODY'), false)
      assert.equal(rawLog.includes('SECRET_PARAM_PATH'), false)
      assert.equal(rawLog.includes('SENSITIVE_SESSION_ID_VALUE'), false)
      assert.equal(rawLog.includes('SENSITIVE_GET_SESSION_ID'), false)

      // 406 / 415 / 四个 400 均记 HTTP 错误，不产生任何误报的 notes_read tool_call
      assert.equal(
        records.some((r) => r.event === 'tool_call' && r.tool === 'notes_read'),
        false,
      )
      const rec406 = records.find((r) => r.event === 'http_error' && r.status === 406)
      assert.ok(rec406)
      assert.match(rec406.error ?? '', /Not Acceptable/i)
      assert.equal(rec406.detail?.rpcMethod, 'tools/call')
      assert.equal(rec406.detail?.accept, 'application/json')

      const rec415 = records.find((r) => r.event === 'http_error' && r.status === 415)
      assert.ok(rec415)
      assert.match(rec415.error ?? '', /Unsupported Media Type/i)
      assert.equal(rec415.detail?.rpcMethod, 'tools/call')
      assert.equal(rec415.detail?.contentType, 'text/plain')

      const badRequests = records.filter((r) => r.event === 'bad_request' && r.status === 400)
      assert.equal(badRequests.length, 6)

      const emptyRec = badRequests.find((r) => r.detail?.bodyKind === 'empty')
      assert.ok(emptyRec)
      assert.equal(emptyRec.detail?.bodyBytes, 0)
      assert.match(emptyRec.error ?? '', /Parse error: Invalid JSON/i)

      const emptyObjRec = badRequests.find(
        (r) => r.detail?.bodyKind === 'object' && !r.detail?.protocolVersion,
      )
      assert.ok(emptyObjRec)
      assert.equal(emptyObjRec.detail?.bodyBytes, 2)
      assert.match(emptyObjRec.error ?? '', /Invalid JSON-RPC message/i)

      const brokenRec = badRequests.find((r) => r.detail?.bodyKind === 'invalid_json')
      assert.ok(brokenRec)
      assert.equal(brokenRec.error, 'JSON parse error')
      assert.equal(brokenRec.detail?.bodyBytes, '{BROKEN_SECRET_BODY'.length)
      assert.equal(brokenRec.detail?.contentType, 'application/json')

      const batchBadRec = badRequests.find((r) => r.detail?.bodyKind === 'array')
      assert.ok(batchBadRec)
      assert.match(batchBadRec.error ?? '', /Invalid JSON-RPC message/i)
      assert.equal(batchBadRec.detail?.rpcMethod, `${longMethod.slice(0, 48)}…, tools/list`)

      const primitiveRec = badRequests.find((r) => r.detail?.bodyKind === 'primitive')
      assert.ok(primitiveRec)
      assert.equal(primitiveRec.detail?.bodyBytes, 4)
      assert.match(primitiveRec.error ?? '', /Invalid JSON-RPC message/i)

      const protoRec = badRequests.find((r) => r.detail?.protocolVersion === '2099-01-01')
      assert.ok(protoRec)
      assert.match(protoRec.error ?? '', /Unsupported protocol version/i)
      assert.equal(protoRec.detail?.rpcMethod, 'tools/call')
      assert.equal(protoRec.detail?.hasSessionId, true)
      assert.equal(protoRec.detail?.bodyKind, 'object')

      const rec405 = records.find((r) => r.event === 'method_not_allowed' && r.status === 405)
      assert.ok(rec405)
      assert.equal(rec405.detail?.accept, 'text/event-stream')
      assert.equal(rec405.detail?.hasSessionId, true)

      // batch 两条 notes_write 各自归因准确：bad.md 失败、good.md 成功，且总共只有 2 条
      const writes = records.filter((r) => r.event === 'tool_call' && r.tool === 'notes_write')
      assert.equal(writes.length, 2)
      const badRec = writes.find((r) => r.args?.path === 'bad.md')
      const goodRec = writes.find((r) => r.args?.path === 'good.md')
      assert.ok(badRec)
      assert.equal(badRec.ok, false)
      assert.match(badRec.error ?? '', /参数校验失败/)
      assert.ok(goodRec)
      assert.equal(goodRec.ok, true)
      assert.equal(goodRec.result?.path, 'good.md')

      // 缺 params.name 归类为参数校验失败
      const invalidNameRec = records.find((r) => r.event === 'tool_call' && r.tool === '<invalid>')
      assert.ok(invalidNameRec)
      assert.equal(invalidNameRec.ok, false)
      assert.match(invalidNameRec.error ?? '', /参数校验失败/)
    },
    { audit: undefined },
  )
})

test('startHttpServer 透传自定义 archiveDir 到 MCP 工具', async () => {
  await withServer(
    async ({ url, sb }) => {
      sb.write('技术/旧.md', 'old\n')
      const client = new Client({ name: 'http-archive-test', version: '0.0.0' })
      const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`))
      await client.connect(transport)
      try {
        const res = await client.callTool({
          name: 'notes_archive',
          arguments: { path: '技术/旧.md', action: 'archive' },
        })
        const payload = JSON.parse(
          (res.content as Array<{ text: string }>).map((c) => c.text).join(''),
        ) as { to: string }
        assert.equal(payload.to, '归档/技术/旧.md')
      } finally {
        await client.close()
      }
    },
    { archiveDir: '归档' },
  )
})
