import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startHttpServer, type HttpOptions } from '../src/http.ts'
import { makeSandbox, type Sandbox } from './helpers.ts'

type ExtraOpts = Pick<
  HttpOptions,
  'authToken' | 'webDir' | 'watchIntervalMs' | 'heartbeatIntervalMs' | 'maxSseClients'
>

function makeWebFixture(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'obsidian-web-fixture-'))
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Obsidian Preview</title>', 'utf8')
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("ok")', 'utf8')
  writeFileSync(join(dir, 'assets', 'app.css'), 'body{margin:0}', 'utf8')
  writeFileSync(join(dir, 'secret.txt'), 'TOP_SECRET', 'utf8')
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

async function withWebServer(
  fn: (ctx: { url: string; srv: Server; sb: Sandbox }) => Promise<void>,
  extra: ExtraOpts = {},
): Promise<void> {
  const sb = makeSandbox()
  const web = extra.webDir === undefined ? makeWebFixture() : null
  const srv = await startHttpServer({
    root: sb.vault,
    snapshots: sb.snapshots,
    port: 0,
    webDir: web ? web.dir : extra.webDir,
    ...extra,
  })
  const { port } = srv.address() as AddressInfo
  try {
    await fn({ url: `http://127.0.0.1:${port}`, srv, sb })
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()))
    web?.cleanup()
    sb.cleanup()
  }
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (buf: string) => boolean,
  timeoutMs = 3000,
): Promise<string> {
  const decoder = new TextDecoder()
  let buf = ''
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now())
    const result = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining),
      ),
    ])
    if (result.value) {
      buf += decoder.decode(result.value, { stream: true })
      if (predicate(buf)) return buf
    }
    if (result.done) break
  }
  return buf
}

test('Web 静态资源服务支持 /、/index.html、/assets/* 并拦截路径穿越与缺失目录', async () => {
  await withWebServer(async ({ url }) => {
    const rootRes = await fetch(`${url}/`)
    assert.equal(rootRes.status, 200)
    assert.match(rootRes.headers.get('content-type') ?? '', /text\/html/)
    assert.equal(rootRes.headers.get('cache-control'), 'no-cache')
    assert.match(await rootRes.text(), /Obsidian Preview/)

    const headRes = await fetch(`${url}/`, { method: 'HEAD' })
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), '')

    const indexRes = await fetch(`${url}/index.html`)
    assert.equal(indexRes.status, 200)

    const jsRes = await fetch(`${url}/assets/app.js`)
    assert.equal(jsRes.status, 200)
    assert.match(jsRes.headers.get('content-type') ?? '', /javascript/)
    assert.equal(await jsRes.text(), 'console.log("ok")')

    const cssRes = await fetch(`${url}/assets/app.css`)
    assert.equal(cssRes.status, 200)
    assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/)

    // 路径逃逸与未知路由
    const escape1 = await fetch(`${url}/assets/%2e%2e/secret.txt`)
    assert.ok(escape1.status === 400 || escape1.status === 404)
    assert.doesNotMatch(await escape1.text(), /TOP_SECRET/)

    const escape2 = await fetch(`${url}/assets/sub/app.js`)
    assert.equal(escape2.status, 404)

    const postRoot = await fetch(`${url}/`, { method: 'POST' })
    assert.equal(postRoot.status, 405)

    const nope = await fetch(`${url}/nope`)
    assert.equal(nope.status, 404)
  })

  // 缺失 webDir 时返回 503 而不是崩溃
  await withWebServer(
    async ({ url }) => {
      const res = await fetch(`${url}/`)
      assert.equal(res.status, 503)
    },
    { webDir: '/non-existent-web-dir-for-test' },
  )
})

test('/api/notes 与 /api/note 支持只读、特殊字符路径、If-None-Match 304 与安全守卫', async () => {
  await withWebServer(async ({ url, sb }) => {
    const specialPath = '目录/笔记 + 100%.md'
    sb.write(specialPath, '---\ntitle: 测试\n---\n# 标题\n\n正文内容\n')
    sb.write('.obsidian/config.md', 'hidden\n')

    const listRes = await fetch(`${url}/api/notes`)
    assert.equal(listRes.status, 200)
    assert.equal(listRes.headers.get('cache-control'), 'no-store')
    const listBody = (await listRes.json()) as {
      notes: Array<{ path: string; bytes: number; mtime: string }>
      total: number
    }
    assert.equal(listBody.total, 1)
    assert.equal(listBody.notes[0].path, specialPath)

    // 非 GET/HEAD 拒绝
    const postList = await fetch(`${url}/api/notes`, { method: 'POST' })
    assert.equal(postList.status, 405)
    assert.equal(postList.headers.get('allow'), 'GET, HEAD')

    // 读取含中文、空格、+、% 的笔记路径
    const noteUrl = `${url}/api/note?path=${encodeURIComponent(specialPath)}`
    const noteRes = await fetch(noteUrl)
    assert.equal(noteRes.status, 200)
    const etagHeader = noteRes.headers.get('etag')
    assert.ok(etagHeader)
    const noteBody = (await noteRes.json()) as {
      path: string
      etag: string
      content: string
      frontmatter: Record<string, unknown>
    }
    assert.equal(noteBody.path, specialPath)
    assert.equal(etagHeader, `"${noteBody.etag}"`)
    assert.equal(noteBody.frontmatter.title, '测试')

    // If-None-Match 带引号和裸 etag 均返回 304
    const notMod1 = await fetch(noteUrl, { headers: { 'if-none-match': `"${noteBody.etag}"` } })
    assert.equal(notMod1.status, 304)
    assert.equal(await notMod1.text(), '')

    const notMod2 = await fetch(noteUrl, { headers: { 'if-none-match': noteBody.etag } })
    assert.equal(notMod2.status, 304)

    // 错误边界
    assert.equal((await fetch(`${url}/api/note`)).status, 400)
    assert.equal((await fetch(`${url}/api/note?path=../etc/passwd`)).status, 400)
    assert.equal((await fetch(`${url}/api/note?path=.obsidian/config.md`)).status, 400)
    assert.equal((await fetch(`${url}/api/note?path=missing.md`)).status, 404)
    assert.equal((await fetch(noteUrl, { method: 'DELETE' })).status, 405)
  })
})

test('/api/search 支持正文与路径字面量搜索（含正则元字符）及大小写开关', async () => {
  await withWebServer(async ({ url, sb }) => {
    sb.write('ops/nginx.md', 'line1\nproxy_pass [a+b] Upstream\nline3\n')
    sb.write('ops/docker.md', 'compose up\n')

    assert.equal((await fetch(`${url}/api/search`)).status, 400)
    assert.equal((await fetch(`${url}/api/search?q=`)).status, 400)

    // 含正则元字符且默认忽略大小写
    const res1 = await fetch(`${url}/api/search?q=${encodeURIComponent('[a+b] upstream')}`)
    assert.equal(res1.status, 200)
    const body1 = (await res1.json()) as {
      hits: Array<{
        path: string
        line?: number
        text?: string
        before?: string[]
        after?: string[]
      }>
    }
    assert.equal(body1.hits.length, 1)
    assert.equal(body1.hits[0].path, 'ops/nginx.md')
    assert.equal(body1.hits[0].line, 2)
    assert.deepEqual(body1.hits[0].before, ['line1'])
    assert.deepEqual(body1.hits[0].after, ['line3'])

    // ignoreCase=0 区分大小写
    const res2 = await fetch(
      `${url}/api/search?q=${encodeURIComponent('[a+b] upstream')}&ignoreCase=0`,
    )
    const body2 = (await res2.json()) as { hits: unknown[] }
    assert.equal(body2.hits.length, 0)

    // mode=path
    const res3 = await fetch(`${url}/api/search?q=docker&mode=path`)
    const body3 = (await res3.json()) as { hits: Array<{ path: string }> }
    assert.deepEqual(body3.hits, [{ path: 'ops/docker.md' }])

    // 空 limit 参数应回退默认 100 而不是被当成 0 钳位为 1
    const res4 = await fetch(`${url}/api/search?q=ops&mode=path&limit=`)
    const body4 = (await res4.json()) as { hits: Array<{ path: string }> }
    assert.equal(body4.hits.length, 2)
  })
})

test('/api/events 实时推送 MCP 写入与外部改盘，AUTH_TOKEN 不影响 Web，且关闭 server 不挂死', async () => {
  await withWebServer(
    async ({ url, sb, srv }) => {
      // AUTH_TOKEN 下 /mcp 无 token 仍 401，而 Web 免鉴权
      const unauthMcp = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(unauthMcp.status, 401)
      assert.equal((await fetch(`${url}/api/notes`)).status, 200)

      // 建立 SSE 连接
      const sseController = new AbortController()
      const sseRes = await fetch(`${url}/api/events`, { signal: sseController.signal })
      assert.equal(sseRes.status, 200)
      assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/)
      assert.equal(sseRes.headers.get('x-accel-buffering'), 'no')
      assert.ok(sseRes.body)
      const reader = sseRes.body.getReader()

      const readyChunk = await readSseUntil(reader, (b) => b.includes('event: ready'))
      assert.match(readyChunk, /event: ready/)

      // 通过 MCP 写新笔记，SSE 立刻收到 change
      const client = new Client({ name: 'web-sse-test', version: '0.0.0' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
          requestInit: { headers: { Authorization: 'Bearer secret-token' } },
        }),
      )
      try {
        await client.callTool({
          name: 'notes_write',
          arguments: { path: 'live/agent.md', content: '# Agent Wrote\n', mode: 'create' },
        })
        const mcpChunk = await readSseUntil(reader, (b) => b.includes('live/agent.md'), 1500)
        assert.match(mcpChunk, /event: change/)
        assert.match(mcpChunk, /"live\/agent\.md"/)
        assert.match(mcpChunk, /"structural":true/)
      } finally {
        await client.close()
      }

      // 外部直接改盘，轮询兜底推送
      sb.write('live/external.md', '# Outside\n')
      const extChunk = await readSseUntil(reader, (b) => b.includes('live/external.md'), 1500)
      assert.match(extChunk, /event: change/)
      assert.match(extChunk, /"live\/external\.md"/)

      // 超出 maxSseClients 时返回 503
      const overflowRes = await fetch(`${url}/api/events`)
      assert.equal(overflowRes.status, 503)

      // 刻意不主动关闭 SSE 连接，直接验证 srv.close() 能瞬间完成（不死锁）
      const t0 = Date.now()
      await new Promise<void>((resolve) => srv.close(() => resolve()))
      assert.ok(Date.now() - t0 < 1000, '有活跃 SSE 连接时 server.close() 不应挂起')
      sseController.abort()
    },
    {
      authToken: 'secret-token',
      watchIntervalMs: 40,
      heartbeatIntervalMs: 10_000,
      maxSseClients: 1,
    },
  )
})
