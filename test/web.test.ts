import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startHttpServer, type HttpOptions } from '../src/http.ts'
import { resetNoteIndexCache } from '../src/note-index.ts'
import { resetAssetNameCache } from '../src/web.ts'
import { makeSandbox, type Sandbox } from './helpers.ts'

afterEach(() => {
  resetAssetNameCache()
  resetNoteIndexCache()
})

type ExtraOpts = Pick<
  HttpOptions,
  | 'authToken'
  | 'webDir'
  | 'watchIntervalMs'
  | 'heartbeatIntervalMs'
  | 'maxSseClients'
  | 'archiveDir'
>

function makeWebFixture(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'obsidian-web-fixture-'))
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Obsidian Preview</title>', 'utf8')
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("ok")', 'utf8')
  writeFileSync(join(dir, 'assets', 'app.css'), 'body{margin:0}', 'utf8')
  writeFileSync(join(dir, 'assets', 'index-Ab12Cd34.js'), 'console.log("hashed")', 'utf8')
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
    audit: false,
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

test('/api/tags 返回全库标签倒排索引，支持展开父标签取笔记路径，并拒绝非 GET', async () => {
  await withWebServer(async ({ url, sb }) => {
    sb.write('a.md', '---\ntags:\n  - homelab\n  - ops\n---\n正文 #ops\n')
    sb.write('sub/b.md', '#homelab\n')
    sb.write('c.md', '#ops/nginx\n')
    sb.write('.obsidian/hidden.md', '#shouldnotappear\n')

    const res = await fetch(`${url}/api/tags`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const body = (await res.json()) as {
      tags: Array<{ tag: string; count: number; paths: string[] }>
      total: number
    }
    assert.equal(body.total, 3)
    const byTag = new Map(body.tags.map((t) => [t.tag, t]))
    assert.equal(byTag.get('homelab')?.count, 2)
    assert.deepEqual(byTag.get('homelab')?.paths, ['a.md', 'sub/b.md'])
    assert.equal(byTag.get('ops/nginx')?.count, 1)
    assert.equal(byTag.has('shouldnotappear'), false)
    assert.deepEqual(
      body.tags.map((t) => t.tag),
      ['homelab', 'ops', 'ops/nginx'],
    )

    // 按标签展开笔记路径（含子标签）
    const expanded = await fetch(`${url}/api/tags?tag=${encodeURIComponent('ops')}`)
    assert.equal(expanded.status, 200)
    const expandedBody = (await expanded.json()) as { tag: string; paths: string[] }
    assert.equal(expandedBody.tag, 'ops')
    assert.deepEqual(expandedBody.paths, ['a.md', 'c.md'])

    const missing = await fetch(`${url}/api/tags?tag=nope`)
    assert.deepEqual(((await missing.json()) as { paths: string[] }).paths, [])

    assert.equal((await fetch(`${url}/api/tags`, { method: 'POST' })).status, 405)
    assert.equal(
      (await fetch(`${url}/api/tags`, { method: 'HEAD' })).headers.get('content-type'),
      'application/json; charset=utf-8',
    )
  })
})

test('/api/tags?tag= 回显的 tag 去掉尾随斜杠与前导 #', async () => {
  await withWebServer(async ({ url, sb }) => {
    sb.write('a.md', '#ops/nginx\n')
    sb.write('b.md', '#ops\n')
    for (const q of ['ops/', '%23ops', 'ops']) {
      const res = await fetch(`${url}/api/tags?tag=${q}`)
      const body = (await res.json()) as { tag: string; paths: string[] }
      assert.equal(body.tag, 'ops', `tag=${q} 应规范化为 ops`)
      assert.deepEqual(body.paths, ['a.md', 'b.md'])
    }
  })
})

test('/api/tags?tag= 的查询词规范化：去 # 后也要去空白，且路径排序与索引一致', async () => {
  await withWebServer(async ({ url, sb }) => {
    sb.write('z.md', '#ops\n')
    sb.write('a.md', '#ops\n')
    sb.write('M.md', '#ops\n')

    const res = await fetch(`${url}/api/tags?tag=${encodeURIComponent('# ops')}`)
    const body = (await res.json()) as { tag: string; paths: string[] }
    assert.equal(body.tag, 'ops', '回显的 tag 不应带残留空白')
    // localeCompare 口径：小写/大写按语言规则排，而不是 UTF-16 码点
    assert.deepEqual(body.paths, ['a.md', 'M.md', 'z.md'])
  })
})

test('/api/asset 白名单放行图片附件，拒绝穿越、非白名单类型与参数缺失', async () => {
  await withWebServer(async ({ url, sb }) => {
    sb.write('images/a.png', 'PNGDATA')
    sb.write('assets/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    sb.write('docs/readme.txt', 'plain text')

    const ok = await fetch(`${url}/api/asset?path=${encodeURIComponent('images/a.png')}`)
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('content-type'), 'image/png')
    assert.equal(ok.headers.get('cache-control'), 'no-cache')
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(await ok.text(), 'PNGDATA')

    // etag 协商缓存
    const etag = ok.headers.get('etag') ?? ''
    assert.notEqual(etag, '')
    const cached = await fetch(`${url}/api/asset?path=${encodeURIComponent('images/a.png')}`, {
      headers: { 'If-None-Match': etag },
    })
    assert.equal(cached.status, 304)

    // SVG 带 CSP 沙箱：直接导航不会执行其中的脚本，且隔离到 opaque origin
    const svg = await fetch(`${url}/api/asset?path=${encodeURIComponent('assets/logo.svg')}`)
    assert.equal(svg.status, 200)
    assert.match(svg.headers.get('content-security-policy') ?? '', /default-src 'none'/)
    assert.match(svg.headers.get('content-security-policy') ?? '', /sandbox/)

    // HEAD /api/asset 返回 200 且无响应体
    const headAsset = await fetch(`${url}/api/asset?path=${encodeURIComponent('images/a.png')}`, {
      method: 'HEAD',
    })
    assert.equal(headAsset.status, 200)
    assert.equal(headAsset.headers.get('content-type'), 'image/png')
    assert.equal(await headAsset.text(), '')

    // 超大白名单图片返回 413
    const hugePng = join(sb.vault, 'images/huge.png')
    writeFileSync(hugePng, '')
    truncateSync(hugePng, 33 * 1024 * 1024)
    const tooLarge = await fetch(`${url}/api/asset?path=${encodeURIComponent('images/huge.png')}`)
    assert.equal(tooLarge.status, 413)

    // 目录软链逃出 vault 必须返回 400
    const outsideDir = mkdtempSync(join(tmpdir(), 'obsidian-outside-asset-'))
    try {
      writeFileSync(join(outsideDir, 'out.png'), 'OUT')
      symlinkSync(outsideDir, join(sb.vault, 'ext-link'))
      const dirEscape = await fetch(
        `${url}/api/asset?path=${encodeURIComponent('ext-link/out.png')}`,
      )
      assert.equal(dirEscape.status, 400)
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }

    // 非白名单扩展名按 404 处理，不暴露文件是否存在
    const txt = await fetch(`${url}/api/asset?path=${encodeURIComponent('docs/readme.txt')}`)
    assert.equal(txt.status, 404)

    // 超大非白名单文件仍返回 404（不先返回 413 泄露存在性）
    const hugeBin = join(sb.vault, 'docs/huge.bin')
    writeFileSync(hugeBin, '')
    truncateSync(hugeBin, 33 * 1024 * 1024)
    const hugeNonImage = await fetch(`${url}/api/asset?path=${encodeURIComponent('docs/huge.bin')}`)
    assert.equal(hugeNonImage.status, 404)

    // 仓内符号链接伪装图片后缀指向非图片文件必须被拒绝
    symlinkSync(join(sb.vault, 'docs/readme.txt'), join(sb.vault, 'images/leak.png'))
    const leak = await fetch(`${url}/api/asset?path=${encodeURIComponent('images/leak.png')}`)
    assert.equal(leak.status, 404)

    // ?name= 非白名单扩展名直接返回 404
    const badNameExt = await fetch(`${url}/api/asset?name=readme.txt`)
    assert.equal(badNameExt.status, 404)

    // 路径穿越与保留目录
    const escape = await fetch(`${url}/api/asset?path=${encodeURIComponent('../x.png')}`)
    assert.equal(escape.status, 400)
    const reserved = await fetch(`${url}/api/asset?path=${encodeURIComponent('.git/x.png')}`)
    assert.equal(reserved.status, 400)

    // path 与 name 必须二选一
    const both = await fetch(`${url}/api/asset?path=a.png&name=b.png`)
    assert.equal(both.status, 400)
    const neither = await fetch(`${url}/api/asset`)
    assert.equal(neither.status, 400)
  })
})

test('/api/asset?name= 按文件名全库搜索附件（大小写不敏感，跳过保留目录）', async () => {
  await withWebServer(async ({ url, sb }) => {
    sb.write('attachments/Photo.JPG', 'JPGDATA')
    sb.write('.obsidian/photo.JPG', 'hidden')

    const found = await fetch(`${url}/api/asset?name=photo.jpg`)
    assert.equal(found.status, 200)
    assert.equal(await found.text(), 'JPGDATA')

    const missing = await fetch(`${url}/api/asset?name=nope.png`)
    assert.equal(missing.status, 404)

    // name 不允许带路径分隔符或空字节
    const sneaky = await fetch(`${url}/api/asset?name=${encodeURIComponent('a/b.png')}`)
    assert.equal(sneaky.status, 400)
    const nulByte = await fetch(`${url}/api/asset?name=${encodeURIComponent('a\0.png')}`)
    assert.equal(nulByte.status, 400)

    // 缓存命中后原文件删除并挪到新目录，仍能自动失效缓存并找到新图
    unlinkSync(join(sb.vault, 'attachments/Photo.JPG'))
    sb.write('moved/Photo.JPG', 'MOVED_JPG')
    const moved = await fetch(`${url}/api/asset?name=photo.jpg`)
    assert.equal(moved.status, 200)
    assert.equal(await moved.text(), 'MOVED_JPG')
  })
})

test('/api/backlinks 返回指向该笔记的反链，path 归一化补 .md 并拒绝越界', async () => {
  await withWebServer(async ({ url, sb }) => {
    sb.write('target.md', 'x\n')
    sb.write('a.md', '[[target]]\n')

    const res = await fetch(`${url}/api/backlinks?path=target`)
    assert.equal(res.status, 200)
    const body = (await res.json()) as {
      path: string
      backlinks: Array<{ path: string; kind: string }>
    }
    assert.equal(body.path, 'target.md')
    assert.deepEqual(body.backlinks, [{ path: 'a.md', kind: 'wikilink' }])

    // HEAD /api/backlinks 返回 200 且响应体为空
    const headRes = await fetch(`${url}/api/backlinks?path=target`, { method: 'HEAD' })
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), '')

    const missing = await fetch(`${url}/api/backlinks`)
    assert.equal(missing.status, 400)
    const escape = await fetch(`${url}/api/backlinks?path=${encodeURIComponent('../x.md')}`)
    assert.equal(escape.status, 400)
  })
})

test('/api/graph 返回全库节点与边，支持 ETag 304 与 HEAD，拒绝非 GET/HEAD', async () => {
  await withWebServer(async ({ url, sb }) => {
    sb.write('tech/a.md', '连到 [[b]] 与 [[待写]] #ops\n')
    sb.write('tech/b.md', '正文\n')

    const res = await fetch(`${url}/api/graph`)
    assert.equal(res.status, 200)
    const etag = res.headers.get('etag')
    assert.ok(etag && etag.startsWith('"'))
    const body = (await res.json()) as {
      nodes: Array<{ id: string; kind: string }>
      edges: Array<{ source: string; target: string; kind: string }>
    }
    assert.ok(body.nodes.some((n) => n.id === 'tech/a.md' && n.kind === 'note'))
    assert.ok(body.nodes.some((n) => n.id === 'unresolved:待写' && n.kind === 'unresolved'))
    assert.ok(body.nodes.some((n) => n.id === 'tag:ops' && n.kind === 'tag'))
    assert.ok(
      body.edges.some(
        (e) => e.source === 'tech/a.md' && e.target === 'tech/b.md' && e.kind === 'wikilink',
      ),
    )

    // 带 If-None-Match 命中 304
    const notMod = await fetch(`${url}/api/graph`, { headers: { 'if-none-match': etag } })
    assert.equal(notMod.status, 304)

    // HEAD 返回 200 空体与相同 etag
    const headRes = await fetch(`${url}/api/graph`, { method: 'HEAD' })
    assert.equal(headRes.status, 200)
    assert.equal(headRes.headers.get('etag'), etag)
    assert.equal(await headRes.text(), '')

    // POST 返回 405
    const postRes = await fetch(`${url}/api/graph`, { method: 'POST' })
    assert.equal(postRes.status, 405)

    // 新增笔记后 etag 变化，返回 200 新图
    sb.write('tech/c.md', '引用 [[a]]\n')
    const updated = await fetch(`${url}/api/graph`, { headers: { 'if-none-match': etag } })
    assert.equal(updated.status, 200)
    assert.notEqual(updated.headers.get('etag'), etag)
  })
})

test('静态资源支持带哈希 immutable 强缓存与 ETag 304 协商，/api/asset?name= 缓存命中时仍防祖先目录软链逃逸', async () => {
  await withWebServer(async ({ url, sb }) => {
    // 1. 带哈希静态资源返回 immutable 且支持 304
    const hashedRes = await fetch(`${url}/assets/index-Ab12Cd34.js`)
    assert.equal(hashedRes.status, 200)
    assert.match(hashedRes.headers.get('cache-control') ?? '', /immutable/)
    const etag = hashedRes.headers.get('etag')
    assert.ok(etag)
    const hashed304 = await fetch(`${url}/assets/index-Ab12Cd34.js`, {
      headers: { 'if-none-match': etag },
    })
    assert.equal(hashed304.status, 304)

    // 2. /api/asset?name= 缓存命中后，若祖先目录被换成指向 vault 外的软链，必须拦截返回 404
    sb.write('imgs/logo.png', 'SAFE_PNG')
    const first = await fetch(`${url}/api/asset?name=logo.png`)
    assert.equal(first.status, 200)
    assert.equal(await first.text(), 'SAFE_PNG')

    // 把 imgs/ 替换成指向 vault 外目录（内含同名 logo.png）的符号链接
    const outsideDir = mkdtempSync(join(tmpdir(), 'obsidian-outside-asset-'))
    try {
      writeFileSync(join(outsideDir, 'logo.png'), 'LEAKED_PNG', 'utf8')
      rmSync(join(sb.vault, 'imgs'), { recursive: true, force: true })
      symlinkSync(outsideDir, join(sb.vault, 'imgs'))

      const second = await fetch(`${url}/api/asset?name=logo.png`)
      assert.equal(second.status, 404, '祖先目录被换为外部软链后，缓存快路径不得越界读取')
      assert.doesNotMatch(await second.text(), /LEAKED_PNG/)
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })
})

test('Web 只读 API 默认排除归档，支持 includeArchived=1、直链读归档与双视图图谱 304 协商', async () => {
  await withWebServer(
    async ({ url, sb }) => {
      sb.write('技术/活跃.md', '# 活跃\n#active 关键词-web\n')
      sb.write('归档/技术/旧稿.md', '# 旧稿\n#archived 关键词-web\n引用 [[活跃]]\n')

      // 1. /api/notes 默认只回活跃，同时带 archivedCount 与 archiveDir
      const notesDefault = (await (await fetch(`${url}/api/notes`)).json()) as {
        notes: Array<{ path: string }>
        total: number
        archivedCount: number
        archiveDir: string
      }
      assert.deepEqual(
        notesDefault.notes.map((n) => n.path),
        ['技术/活跃.md'],
      )
      assert.equal(notesDefault.total, 1)
      assert.equal(notesDefault.archivedCount, 1)
      assert.equal(notesDefault.archiveDir, '归档')

      const notesAll = (await (await fetch(`${url}/api/notes?includeArchived=1`)).json()) as {
        notes: Array<{ path: string }>
        total: number
        archivedCount: number
        archiveDir: string
      }
      assert.deepEqual(
        notesAll.notes.map((n) => n.path),
        ['归档/技术/旧稿.md', '技术/活跃.md'],
      )
      assert.equal(notesAll.total, 2)
      assert.equal(notesAll.archivedCount, 1)

      // 2. /api/note 直链可读归档笔记并带 archived 标记
      const noteArchived = (await (
        await fetch(`${url}/api/note?path=${encodeURIComponent('归档/技术/旧稿.md')}`)
      ).json()) as { path: string; archived: boolean }
      assert.equal(noteArchived.path, '归档/技术/旧稿.md')
      assert.equal(noteArchived.archived, true)
      const noteActive = (await (
        await fetch(`${url}/api/note?path=${encodeURIComponent('技术/活跃.md')}`)
      ).json()) as { archived: boolean }
      assert.equal(noteActive.archived, false)

      // 3. /api/search、/api/tags、/api/backlinks 按 includeArchived 过滤
      const searchDef = (await (
        await fetch(`${url}/api/search?q=${encodeURIComponent('关键词-web')}`)
      ).json()) as { hits: Array<{ path: string }> }
      assert.deepEqual(
        searchDef.hits.map((h) => h.path),
        ['技术/活跃.md'],
      )
      const searchAll = (await (
        await fetch(`${url}/api/search?q=${encodeURIComponent('关键词-web')}&includeArchived=1`)
      ).json()) as { hits: Array<{ path: string }> }
      assert.deepEqual(
        searchAll.hits.map((h) => h.path),
        ['归档/技术/旧稿.md', '技术/活跃.md'],
      )

      const tagsDef = (await (await fetch(`${url}/api/tags`)).json()) as {
        tags: Array<{ tag: string }>
      }
      assert.deepEqual(
        tagsDef.tags.map((t) => t.tag),
        ['active'],
      )
      const tagsAll = (await (await fetch(`${url}/api/tags?includeArchived=1`)).json()) as {
        tags: Array<{ tag: string }>
      }
      assert.deepEqual(tagsAll.tags.map((t) => t.tag).sort(), ['active', 'archived'])
      const tagExpandDef = (await (await fetch(`${url}/api/tags?tag=archived`)).json()) as {
        paths: string[]
      }
      assert.deepEqual(tagExpandDef.paths, [])
      const tagExpandAll = (await (
        await fetch(`${url}/api/tags?tag=archived&includeArchived=1`)
      ).json()) as { paths: string[] }
      assert.deepEqual(tagExpandAll.paths, ['归档/技术/旧稿.md'])

      const blDef = (await (
        await fetch(`${url}/api/backlinks?path=${encodeURIComponent('技术/活跃.md')}`)
      ).json()) as { backlinks: Array<{ path: string }> }
      assert.deepEqual(blDef.backlinks, [])
      const blAll = (await (
        await fetch(
          `${url}/api/backlinks?path=${encodeURIComponent('技术/活跃.md')}&includeArchived=1`,
        )
      ).json()) as { backlinks: Array<{ path: string }> }
      assert.deepEqual(
        blAll.backlinks.map((b) => b.path),
        ['归档/技术/旧稿.md'],
      )

      // 4. /api/graph 双视图 ETag 独立 304 协商，交叉携带不误中 304
      const gDefRes = await fetch(`${url}/api/graph`)
      const gDefEtag = gDefRes.headers.get('etag')!
      const gDef = (await gDefRes.json()) as { nodes: Array<{ id: string; archived?: boolean }> }
      assert.equal(
        gDef.nodes.some((n) => n.id === '归档/技术/旧稿.md'),
        false,
      )

      const gAllRes = await fetch(`${url}/api/graph?includeArchived=1`)
      const gAllEtag = gAllRes.headers.get('etag')!
      const gAll = (await gAllRes.json()) as {
        nodes: Array<{ id: string; group: string; archived?: boolean }>
      }
      assert.notEqual(gDefEtag, gAllEtag)
      const archivedNode = gAll.nodes.find((n) => n.id === '归档/技术/旧稿.md')
      assert.ok(archivedNode)
      assert.equal(archivedNode.archived, true)
      assert.equal(archivedNode.group, '')

      assert.equal(
        (await fetch(`${url}/api/graph`, { headers: { 'if-none-match': gDefEtag } })).status,
        304,
      )
      assert.equal(
        (
          await fetch(`${url}/api/graph?includeArchived=1`, {
            headers: { 'if-none-match': gAllEtag },
          })
        ).status,
        304,
      )
      assert.equal(
        (
          await fetch(`${url}/api/graph?includeArchived=1`, {
            headers: { 'if-none-match': gDefEtag },
          })
        ).status,
        200,
      )
    },
    { archiveDir: '归档' },
  )
})

test('/api/asset?name= 同名附件优先命中活跃目录，仅在活跃库不存在时兜底归档目录', async () => {
  await withWebServer(async ({ url, sb }) => {
    sb.write('Archive/旧项目/cover.png', 'ARCHIVED_PNG')
    sb.write('技术/cover.png', 'ACTIVE_PNG')
    sb.write('Archive/仅归档/only.png', 'ONLY_ARCHIVED_PNG')

    const activeRes = await fetch(`${url}/api/asset?name=cover.png`)
    assert.equal(activeRes.status, 200)
    assert.equal(await activeRes.text(), 'ACTIVE_PNG')

    const fallbackRes = await fetch(`${url}/api/asset?name=only.png`)
    assert.equal(fallbackRes.status, 200)
    assert.equal(await fallbackRes.text(), 'ONLY_ARCHIVED_PNG')
  })
})
