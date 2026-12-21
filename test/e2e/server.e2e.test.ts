import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { AUDIT_SUBDIR, type AuditRecord } from '../../src/audit.ts'
import { makeSandbox } from '../helpers.ts'

const DIST_ENTRY = fileURLToPath(new URL('../../dist/index.js', import.meta.url))
const PKG_VERSION: string = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
).version

const SERVER_ENV_KEYS = [
  'VAULT_PATH',
  'SNAPSHOT_DIR',
  'ARCHIVE_DIR',
  'HOST',
  'PORT',
  'AUTH_TOKEN',
  'SHARE_SECRET',
  'AUDIT_RETENTION_DAYS',
] as const

function buildChildEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const k of SERVER_ENV_KEYS) delete env[k]
  return { ...env, ...overrides }
}

interface RunningProcess {
  child: ChildProcess
  baseUrl: string
  getStdout: () => string
  stop: () => Promise<number | null>
}

function startDistServer(env: Record<string, string>): Promise<RunningProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_ENTRY], {
      env: buildChildEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    let closed = false
    let closedCode: number | null = null

    child.once('close', (code) => {
      closed = true
      closedCode = code
    })

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      reject(new Error(`dist/index.js 启动超时\nstdout:\n${stdout}\nstderr:\n${stderr}`))
    }, 10_000)

    const onEarlyClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(
        new Error(
          `dist/index.js 提前退出 (code=${code}, signal=${signal})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      )
    }

    child.once('close', onEarlyClose)
    child.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (settled) return
      const m = /listening on (http:\/\/[^\s/]+:\d+)\/mcp/.exec(stdout)
      if (!m) return
      settled = true
      clearTimeout(timer)
      child.off('close', onEarlyClose)
      const baseUrl = m[1]
      let stopPromise: Promise<number | null> | null = null
      const stop = () => {
        if (stopPromise) return stopPromise
        if (closed) {
          stopPromise = Promise.resolve(closedCode)
          return stopPromise
        }
        stopPromise = new Promise<number | null>((resolveClose) => {
          const killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000)
          killTimer.unref()
          child.once('close', (code) => {
            clearTimeout(killTimer)
            resolveClose(code)
          })
          child.kill('SIGTERM')
        })
        return stopPromise
      }
      resolve({ child, baseUrl, getStdout: () => stdout, stop })
    })
  })
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const r = result as { content: Array<{ type: string; text: string }>; isError?: boolean }
  assert.notEqual(r.isError, true, `工具返回错误: ${r.content.map((c) => c.text).join('\n')}`)
  return JSON.parse(r.content.map((c) => c.text).join('\n')) as Record<string, unknown>
}

test('E2E: dist/index.js 完整工作流（鉴权、建读改搜、快照还原、回收站与 SIGTERM 优雅退出）', async () => {
  const sb = makeSandbox()
  const token = 'e2e-secret-token-2026'
  let proc: RunningProcess | undefined

  try {
    proc = await startDistServer({
      VAULT_PATH: sb.vault,
      SNAPSHOT_DIR: sb.snapshots,
      HOST: '127.0.0.1',
      PORT: '0',
      AUTH_TOKEN: token,
    })

    // 1. /healthz 免鉴权，版本号与 package.json 一致
    const healthRes = await fetch(`${proc.baseUrl}/healthz`)
    assert.equal(healthRes.status, 200)
    const health = (await healthRes.json()) as {
      status: string
      version: string
      tools: number
    }
    assert.equal(health.status, 'ok')
    assert.equal(health.version, PKG_VERSION)
    assert.equal(health.tools, 20)

    // 2. 无 token 访问 /mcp 被 401 拒绝
    const unauth = await fetch(`${proc.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(unauth.status, 401)

    // 3. 真实 MCP Client 连 /mcp/（带尾斜杠）走完整读写闭环
    const client = new Client({ name: 'e2e-client', version: '0.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(`${proc.baseUrl}/mcp/`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })
    await client.connect(transport)
    try {
      assert.equal(client.getServerVersion()?.version, PKG_VERSION)

      const notePath = '技术/运维/e2e 验证笔记.md'
      const initialContent = [
        '---',
        '# 保留注释',
        'date: 2026-12-05',
        'status: draft',
        'legacy: drop-me',
        '---',
        '# 总览',
        '',
        '## 配置段落',
        '服务监听端口 38472',
        '尾部行',
        '',
      ].join('\n')

      // create
      const created = parseToolJson(
        await client.callTool({
          name: 'notes_write',
          arguments: { path: notePath, content: initialContent, mode: 'create' },
        }),
      )
      assert.equal(created.path, notePath)

      // map -> 拿大纲行号与总行数
      const mapped = parseToolJson(
        await client.callTool({ name: 'notes_map', arguments: { path: notePath } }),
      )
      assert.equal(mapped.totalLines, 11)
      assert.equal('content' in mapped, false)

      // read (行区间分段读) -> 拿局部原文、frontmatter 与全文 etag
      const slice = parseToolJson(
        await client.callTool({
          name: 'notes_read',
          arguments: { path: notePath, startLine: 9, endLine: 10 },
        }),
      )
      assert.equal(slice.content, '## 配置段落\n服务监听端口 38472')
      assert.equal((slice.frontmatter as Record<string, unknown>).status, 'draft')

      // replace_lines -> 用分段读拿到的 etag 精确改第 10 行
      const replaced = parseToolJson(
        await client.callTool({
          name: 'notes_replace_lines',
          arguments: {
            path: notePath,
            startLine: 10,
            endLine: 10,
            newStr: '服务监听端口 38472 (Updated)',
            etag: slice.etag,
          },
        }),
      )
      const firstSnapshotId = replaced.snapshotId as string
      assert.ok(firstSnapshotId)

      // frontmatter_set -> 批量修改 + 删除，保留注释与日期，并断言落盘结果
      parseToolJson(
        await client.callTool({
          name: 'notes_frontmatter_set',
          arguments: {
            path: notePath,
            fields: { status: 'published', version: 'v1.3.0' },
            remove: ['legacy'],
            etag: replaced.etag,
          },
        }),
      )
      const afterFm = readFileSync(join(sb.vault, notePath), 'utf8')
      assert.match(afterFm, /# 保留注释/)
      assert.match(afterFm, /date: 2026-12-05/)
      assert.match(afterFm, /status: published/)
      assert.match(afterFm, /version: v1\.3\.0/)
      assert.doesNotMatch(afterFm, /legacy/)

      // search -> ignoreCase + contextLines 命中修改后的内容
      const searchRes = parseToolJson(
        await client.callTool({
          name: 'notes_search',
          arguments: { query: 'updated', ignoreCase: true, contextLines: 1 },
        }),
      )
      const hits = searchRes.hits as Array<{
        path: string
        line: number
        text: string
        before: string[]
        after: string[]
      }>
      assert.equal(hits.length, 1)
      assert.equal(hits[0].path, notePath)
      assert.deepEqual(hits[0].before, ['## 配置段落'])
      assert.deepEqual(hits[0].after, ['尾部行'])

      // snapshots + snapshot preview + restore -> 预览后回滚到最初创建的内容
      const snaps = parseToolJson(
        await client.callTool({ name: 'notes_snapshots', arguments: { path: notePath } }),
      ).snapshots as Array<{ id: string }>
      assert.equal(snaps.length, 2)

      const snapPreview = parseToolJson(
        await client.callTool({
          name: 'notes_snapshots',
          arguments: { snapshotId: firstSnapshotId },
        }),
      )
      assert.equal(snapPreview.content, initialContent)
      assert.equal(snapPreview.truncated, false)

      // notes_tags + notes_backlinks 端到端冒烟
      parseToolJson(
        await client.callTool({
          name: 'notes_write',
          arguments: {
            path: 'notes/linker.md',
            content: '# 引用页\n\n参见 [[e2e 验证笔记]] #e2e/ops\n',
            mode: 'create',
          },
        }),
      )
      const tagRes = parseToolJson(
        await client.callTool({ name: 'notes_tags', arguments: { tag: 'e2e' } }),
      )
      assert.deepEqual(tagRes.paths, ['notes/linker.md'])
      const blRes = parseToolJson(
        await client.callTool({ name: 'notes_backlinks', arguments: { path: notePath } }),
      )
      assert.deepEqual(blRes.backlinks, [{ path: 'notes/linker.md', kind: 'wikilink' }])

      parseToolJson(
        await client.callTool({
          name: 'notes_restore',
          arguments: { snapshotId: firstSnapshotId },
        }),
      )
      assert.equal(readFileSync(join(sb.vault, notePath), 'utf8'), initialContent)

      // delete -> trash list / preview / restore
      parseToolJson(await client.callTool({ name: 'notes_delete', arguments: { path: notePath } }))
      const trashList = parseToolJson(await client.callTool({ name: 'notes_trash', arguments: {} }))
      assert.deepEqual(trashList.entries, [notePath])

      const preview = parseToolJson(
        await client.callTool({
          name: 'notes_trash',
          arguments: { path: notePath, action: 'preview' },
        }),
      )
      assert.match(preview.preview as string, /服务监听端口 38472/)

      const restored = parseToolJson(
        await client.callTool({
          name: 'notes_trash',
          arguments: { path: notePath, action: 'restore' },
        }),
      )
      assert.equal(restored.restored, true)
      assert.equal(readFileSync(join(sb.vault, notePath), 'utf8'), initialContent)
    } finally {
      await client.close()
    }

    // 4. SIGTERM 优雅退出，退出码为 0
    const exitCode = await proc.stop()
    assert.equal(exitCode, 0)

    // 5. 验证审计日志已同步落盘到 SNAPSHOT_DIR/audit/ 并输出到 stdout，且不泄露正文和 token
    const auditDir = join(sb.snapshots, AUDIT_SUBDIR)
    const auditFiles = readdirSync(auditDir)
    assert.equal(auditFiles.length, 1)
    assert.match(auditFiles[0], /^\d{4}-\d{2}-\d{2}\.jsonl$/)

    const auditRaw = readFileSync(join(auditDir, auditFiles[0]), 'utf8')
    assert.equal(auditRaw.includes(token), false)
    assert.equal(auditRaw.includes('服务监听端口 38472'), false)
    assert.equal(auditRaw.includes('# 保留注释'), false)

    const auditRecords = auditRaw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as AuditRecord)
    assert.ok(auditRecords.some((r) => r.event === 'auth_failed' && r.status === 401))
    assert.ok(auditRecords.some((r) => r.event === 'tool_call' && r.tool === 'notes_write' && r.ok))
    assert.ok(
      auditRecords.some(
        (r) =>
          r.event === 'tool_call' &&
          r.tool === 'notes_replace_lines' &&
          typeof r.result?.snapshotId === 'string',
      ),
    )
    assert.ok(
      auditRecords.some((r) => r.event === 'tool_call' && r.tool === 'notes_delete' && r.ok),
    )

    // stdout 同样包含单行 JSON 审计记录且不泄露 token 与正文
    const stdoutText = proc.getStdout()
    assert.match(stdoutText, /"type":"mcp_audit"/)
    assert.equal(stdoutText.includes(token), false)
    assert.equal(stdoutText.includes('服务监听端口 38472'), false)
  } finally {
    await proc?.stop()
    sb.cleanup()
  }
})

test('E2E: dist/index.js 在 SNAPSHOT_DIR 与 VAULT_PATH 重叠时拒绝启动', async () => {
  const sb = makeSandbox()
  let child: ChildProcess | undefined
  try {
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      child = spawn(process.execPath, [DIST_ENTRY], {
        env: buildChildEnv({
          VAULT_PATH: sb.vault,
          SNAPSHOT_DIR: join(sb.vault, '.snapshots'),
          HOST: '127.0.0.1',
          PORT: '0',
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child?.kill('SIGKILL')
        reject(new Error(`期望进程立即拒绝启动，但超时未退出\nstderr:\n${stderr}`))
      }, 5_000)

      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (c: string) => {
        stderr += c
      })
      child.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      })
      child.once('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ code, stderr })
      })
    })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /SNAPSHOT_DIR 必须在 VAULT_PATH 之外/)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
    sb.cleanup()
  }
})

test('E2E: dist/index.js 同时提供 Web 只读预览、实时 SSE 推送，并在存在活跃 SSE 时优雅退出', async () => {
  const sb = makeSandbox()
  const authToken = 'e2e-web-secret'
  let proc: RunningProcess | undefined
  try {
    sb.write('notes/guide.md', '---\ntitle: 指南\n---\n# 欢迎\n\n初始正文\n')
    sb.write('notes/ref.md', '指向 [[guide]]\n')
    sb.write('images/pic.png', 'PNG_E2E')

    proc = await startDistServer({
      VAULT_PATH: sb.vault,
      SNAPSHOT_DIR: sb.snapshots,
      HOST: '127.0.0.1',
      PORT: '0',
      AUTH_TOKEN: authToken,
    })

    // 1. 静态前端构建产物正常可访问（带内容哈希 + immutable 强缓存 + 304），免 AUTH_TOKEN
    const htmlRes = await fetch(`${proc.baseUrl}/`)
    assert.equal(htmlRes.status, 200)
    assert.match(htmlRes.headers.get('content-type') ?? '', /text\/html/)
    const html = await htmlRes.text()
    const jsMatch = /src="(\/assets\/[^"]+\.js)"/.exec(html)
    const cssMatch = /href="(\/assets\/[^"]+\.css)"/.exec(html)
    assert.ok(jsMatch, `index.html 应引用带哈希 JS 资源: ${html}`)
    assert.ok(cssMatch, `index.html 应引用带哈希 CSS 资源: ${html}`)

    const jsRes = await fetch(`${proc.baseUrl}${jsMatch[1]}`)
    assert.equal(jsRes.status, 200)
    assert.match(jsRes.headers.get('cache-control') ?? '', /immutable/)
    const jsEtag = jsRes.headers.get('etag')
    assert.ok(jsEtag, '静态资源应返回 ETag')
    assert.ok((await jsRes.text()).length > 1000)

    const js304 = await fetch(`${proc.baseUrl}${jsMatch[1]}`, {
      headers: { 'if-none-match': jsEtag },
    })
    assert.equal(js304.status, 304)

    const cssRes = await fetch(`${proc.baseUrl}${cssMatch[1]}`)
    assert.equal(cssRes.status, 200)
    assert.match(cssRes.headers.get('cache-control') ?? '', /immutable/)
    assert.ok((await cssRes.text()).length > 500)

    // 2. 只读 API 可用，且 /mcp 无 token 仍返回 401
    const unauthMcp = await fetch(`${proc.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(unauthMcp.status, 401)

    const listRes = await fetch(`${proc.baseUrl}/api/notes`)
    assert.equal(listRes.status, 200)
    const listBody = (await listRes.json()) as { total: number; notes: Array<{ path: string }> }
    assert.equal(listBody.total, 2)
    assert.ok(listBody.notes.some((n) => n.path === 'notes/guide.md'))

    const assetByPath = await fetch(
      `${proc.baseUrl}/api/asset?path=${encodeURIComponent('images/pic.png')}`,
    )
    assert.equal(assetByPath.status, 200)
    assert.equal(await assetByPath.text(), 'PNG_E2E')
    const assetByName = await fetch(`${proc.baseUrl}/api/asset?name=pic.png`)
    assert.equal(assetByName.status, 200)
    assert.equal(await assetByName.text(), 'PNG_E2E')

    const blApiRes = await fetch(
      `${proc.baseUrl}/api/backlinks?path=${encodeURIComponent('notes/guide.md')}`,
    )
    assert.equal(blApiRes.status, 200)
    const blApiBody = (await blApiRes.json()) as {
      backlinks: Array<{ path: string; kind: string }>
    }
    assert.deepEqual(blApiBody.backlinks, [{ path: 'notes/ref.md', kind: 'wikilink' }])

    const graphApiRes = await fetch(`${proc.baseUrl}/api/graph`)
    assert.equal(graphApiRes.status, 200)
    const graphEtag = graphApiRes.headers.get('etag')
    assert.ok(graphEtag)
    const graphBody = (await graphApiRes.json()) as {
      nodes: Array<{ id: string; kind: string }>
      edges: Array<{ source: string; target: string; kind: string }>
    }
    assert.ok(graphBody.nodes.some((n) => n.id === 'notes/guide.md'))
    assert.ok(
      graphBody.edges.some(
        (e) =>
          e.source === 'notes/ref.md' && e.target === 'notes/guide.md' && e.kind === 'wikilink',
      ),
    )
    const graphNotMod = await fetch(`${proc.baseUrl}/api/graph`, {
      headers: { 'if-none-match': graphEtag },
    })
    assert.equal(graphNotMod.status, 304)

    const noteUrl = `${proc.baseUrl}/api/note?path=${encodeURIComponent('notes/guide.md')}`
    const noteRes = await fetch(noteUrl)
    assert.equal(noteRes.status, 200)
    const noteBody = (await noteRes.json()) as { etag: string; content: string }
    const notMod = await fetch(noteUrl, { headers: { 'if-none-match': `"${noteBody.etag}"` } })
    assert.equal(notMod.status, 304)

    const searchRes = await fetch(`${proc.baseUrl}/api/search?q=${encodeURIComponent('初始正文')}`)
    assert.equal(searchRes.status, 200)
    const searchBody = (await searchRes.json()) as { hits: Array<{ path: string }> }
    assert.equal(searchBody.hits.length, 1)

    // 3. 建立 SSE 长连接后通过 MCP 写入新笔记，实时收到 change 事件
    const sseAbort = new AbortController()
    const sseRes = await fetch(`${proc.baseUrl}/api/events`, { signal: sseAbort.signal })
    assert.equal(sseRes.status, 200)
    assert.ok(sseRes.body)
    const reader = sseRes.body.getReader()
    const decoder = new TextDecoder()

    const readUntil = async (needle: string, timeoutMs = 2000): Promise<string> => {
      let buf = ''
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const remaining = Math.max(10, deadline - Date.now())
        let timer: ReturnType<typeof setTimeout> | undefined
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) => {
            timer = setTimeout(() => resolve({ done: true, value: undefined }), remaining)
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer)
        })
        if (chunk.value) {
          buf += decoder.decode(chunk.value, { stream: true })
          if (buf.includes(needle)) return buf
        }
        if (chunk.done) break
      }
      return buf
    }

    assert.match(await readUntil('event: ready'), /event: ready/)

    const client = new Client({ name: 'e2e-web-sse', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${proc.baseUrl}/mcp/`), {
        requestInit: { headers: { Authorization: `Bearer ${authToken}` } },
      }),
    )
    try {
      await client.callTool({
        name: 'notes_write',
        arguments: { path: 'notes/from-agent.md', content: '# Live\n', mode: 'create' },
      })
      const pushed = await readUntil('notes/from-agent.md')
      assert.match(pushed, /event: change/)
      assert.match(pushed, /notes\/from-agent\.md/)
    } finally {
      await client.close()
    }

    // 4. 在 SSE 连接保持打开的情况下发送 SIGTERM，子进程必须干净退出（退出码 0）
    const exitCode = await proc.stop()
    assert.equal(exitCode, 0)
    sseAbort.abort()
  } finally {
    await proc?.stop()
    sb.cleanup()
  }
})

test('E2E：自定义 ARCHIVE_DIR 下 MCP 归档/取消归档与 Web 只读 API 完整联动', async () => {
  const sb = makeSandbox()
  let proc: RunningProcess | null = null
  try {
    sb.write('技术/旧方案.md', '# 旧方案\n#legacy 归档关键词\n')
    sb.write('技术/主文档.md', '# 主文档\n引用 [[旧方案]]\n')
    const authToken = 'e2e-archive-token'
    proc = await startDistServer({
      VAULT_PATH: sb.vault,
      SNAPSHOT_DIR: sb.snapshots,
      HOST: '127.0.0.1',
      PORT: '0',
      AUTH_TOKEN: authToken,
      ARCHIVE_DIR: '归档',
    })

    const client = new Client({ name: 'e2e-archive-client', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${proc.baseUrl}/mcp/`), {
        requestInit: { headers: { Authorization: `Bearer ${authToken}` } },
      }),
    )
    try {
      const archived = parseToolJson(
        await client.callTool({
          name: 'notes_archive',
          arguments: { path: '技术/旧方案.md', action: 'archive' },
        }),
      )
      assert.equal(archived.to, '归档/技术/旧方案.md')
      assert.deepEqual(archived.backlinks, [{ path: '技术/主文档.md', kind: 'wikilink' }])

      const notesDefault = (await (await fetch(`${proc.baseUrl}/api/notes`)).json()) as {
        notes: Array<{ path: string }>
        archivedCount: number
        archiveDir: string
      }
      assert.deepEqual(
        notesDefault.notes.map((n) => n.path),
        ['技术/主文档.md'],
      )
      assert.equal(notesDefault.archivedCount, 1)
      assert.equal(notesDefault.archiveDir, '归档')

      const notesAll = (await (
        await fetch(`${proc.baseUrl}/api/notes?includeArchived=1`)
      ).json()) as { notes: Array<{ path: string }> }
      assert.deepEqual(
        notesAll.notes.map((n) => n.path),
        ['归档/技术/旧方案.md', '技术/主文档.md'],
      )

      const noteDirect = (await (
        await fetch(`${proc.baseUrl}/api/note?path=${encodeURIComponent('归档/技术/旧方案.md')}`)
      ).json()) as { archived: boolean }
      assert.equal(noteDirect.archived, true)

      const restored = parseToolJson(
        await client.callTool({
          name: 'notes_archive',
          arguments: { path: '归档/技术/旧方案.md', action: 'unarchive' },
        }),
      )
      assert.equal(restored.to, '技术/旧方案.md')
      assert.equal(existsSync(join(sb.vault, '归档/技术')), false)
      assert.equal(existsSync(join(sb.vault, '归档')), true)

      const notesAfter = (await (await fetch(`${proc.baseUrl}/api/notes`)).json()) as {
        archivedCount: number
      }
      assert.equal(notesAfter.archivedCount, 0)
    } finally {
      await client.close()
    }
  } finally {
    await proc?.stop()
    sb.cleanup()
  }
})

test('E2E：SHARE_SECRET 启用单前缀 /share/ 访客分享页与静态资源隔离', async () => {
  const sb = makeSandbox()
  let proc: RunningProcess | undefined
  try {
    sb.write(
      'posts/public-demo.md',
      [
        '---',
        'secret: hidden-meta',
        '---',
        '# 公开示例',
        '',
        '包含 [[私有笔记]] 和 #私有标签',
      ].join('\n'),
    )
    sb.write('私有笔记.md', '# 不能被访客访问')

    proc = await startDistServer({
      VAULT_PATH: sb.vault,
      SNAPSHOT_DIR: sb.snapshots,
      HOST: '127.0.0.1',
      PORT: '0',
      AUTH_TOKEN: 'e2e-token',
      SHARE_SECRET: 'e2e-share-secret',
    })

    const notesRes = await fetch(`${proc.baseUrl}/api/notes`)
    const notesJson = (await notesRes.json()) as { shareEnabled: boolean }
    assert.equal(notesJson.shareEnabled, true)

    const linkRes = await fetch(`${proc.baseUrl}/api/share-link?path=posts/public-demo.md`)
    assert.equal(linkRes.status, 200)
    const { token, urlPath } = (await linkRes.json()) as { token: string; urlPath: string }
    assert.equal(urlPath, `/share/${token}`)

    // 访客页 HTML 及所有引用的静态资源全部位于 /share/assets/ 下
    const pageRes = await fetch(`${proc.baseUrl}${urlPath}`)
    assert.equal(pageRes.status, 200)
    assert.equal(pageRes.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(pageRes.headers.get('x-robots-tag'), 'noindex, nofollow')
    const html = await pageRes.text()
    const assetRefs = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1])
    assert.ok(assetRefs.length > 0, 'share HTML 应引用打包资源')
    const baseUrl = proc.baseUrl
    for (const ref of assetRefs) {
      assert.ok(ref.startsWith('/share/assets/'), `分享页资源必须位于 /share/assets/ 下: ${ref}`)
      const assetRes = await fetch(`${baseUrl}${ref}`)
      assert.equal(assetRes.status, 200, `资源应可加载: ${ref}`)
      assert.equal(assetRes.headers.get('referrer-policy'), 'no-referrer')
    }

    const noteRes = await fetch(`${proc.baseUrl}/share/${token}/note`)
    assert.equal(noteRes.status, 200)
    const noteBody = (await noteRes.json()) as Record<string, unknown>
    assert.deepEqual(Object.keys(noteBody).sort(), ['content', 'etag', 'title'])
    assert.equal(noteBody.title, 'public-demo')
    assert.ok(!String(noteBody.content).includes('hidden-meta'))
    assert.ok(String(noteBody.content).includes('# 公开示例'))
  } finally {
    await proc?.stop()
    sb.cleanup()
  }
})

test('E2E: dist/index.js 支持 assets_write 与 assets_upload_url 批量 PUT 上传并在 /api/asset 立即读取', async () => {
  const sb = makeSandbox()
  const token = 'e2e-asset-token'
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  )
  const jpg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')
  let proc: RunningProcess | undefined

  try {
    proc = await startDistServer({
      VAULT_PATH: sb.vault,
      SNAPSHOT_DIR: sb.snapshots,
      HOST: '127.0.0.1',
      PORT: '0',
      AUTH_TOKEN: token,
    })

    const client = new Client({ name: 'e2e-asset-client', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${proc.baseUrl}/mcp/`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    )
    try {
      const small = parseToolJson(
        await client.callTool({
          name: 'assets_write',
          arguments: { path: '附件/inline.png', dataBase64: png.toString('base64') },
        }),
      )
      assert.match(small.fileName as string, /^[a-f0-9]{16}\.png$/)
      assert.equal(small.embed, `![[${small.fileName as string}]]`)

      const batch = parseToolJson(
        await client.callTool({
          name: 'assets_upload_url',
          arguments: {
            files: [{ path: '附件/shot-1.png' }, { path: '附件/shot-2.jpg' }],
          },
        }),
      )
      const uploads = batch.uploads as Array<{ url: string; path: string; fileName: string }>
      assert.equal(uploads.length, 2)
      assert.ok(uploads[0].url.startsWith(`${proc.baseUrl}/mcp/upload/`))
      assert.match(uploads[0].fileName, /^[a-f0-9]{16}\.png$/)
      assert.match(uploads[1].fileName, /^[a-f0-9]{16}\.jpg$/)

      const put1 = await fetch(uploads[0].url, { method: 'PUT', body: png })
      assert.equal(put1.status, 200)
      const put2 = await fetch(uploads[1].url, { method: 'PUT', body: jpg })
      assert.equal(put2.status, 200)

      const get1 = await fetch(
        `${proc.baseUrl}/api/asset?name=${encodeURIComponent(uploads[0].fileName)}`,
      )
      assert.equal(get1.status, 200)
      assert.deepEqual(Buffer.from(await get1.arrayBuffer()), png)
      const get2 = await fetch(
        `${proc.baseUrl}/api/asset?name=${encodeURIComponent(uploads[1].fileName)}`,
      )
      assert.equal(get2.status, 200)
      assert.deepEqual(Buffer.from(await get2.arrayBuffer()), jpg)
    } finally {
      await client.close()
    }
  } finally {
    await proc?.stop()
    sb.cleanup()
  }
})
