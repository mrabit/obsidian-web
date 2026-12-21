import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  AssetError,
  RANDOM_ASSET_NAME_RE,
  UploadTicketStore,
  allocateRandomAssetTarget,
  decodeBase64Strict,
  resolveAssetWriteTarget,
  writeAssetBytes,
} from '../src/assets.ts'
import { AUDIT_SUBDIR, type AuditRecord } from '../src/audit.ts'
import { startHttpServer, type HttpOptions } from '../src/http.ts'
import { resetAssetNameCache } from '../src/web.ts'
import { makeSandbox, type Sandbox } from './helpers.ts'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const TINY_JPG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')

async function withServer(
  fn: (ctx: { url: string; sb: Sandbox }) => Promise<void>,
  extra: Pick<HttpOptions, 'authToken' | 'audit' | 'archiveDir'> = {},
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
    await fn({ url: `http://127.0.0.1:${port}`, sb })
  } finally {
    resetAssetNameCache()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
    sb.cleanup()
  }
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const r = result as { content: Array<{ type: string; text: string }>; isError?: boolean }
  assert.notEqual(r.isError, true, `工具返回错误: ${r.content.map((c) => c.text).join('\n')}`)
  return JSON.parse(r.content.map((c) => c.text).join('\n')) as Record<string, unknown>
}

test('resolveAssetWriteTarget 校验扩展名、保留目录、软链与覆盖守卫', () => {
  const sb = makeSandbox()
  try {
    const target = resolveAssetWriteTarget(sb.vault, '附件/截图.png')
    assert.equal(target.rel, '附件/截图.png')
    assert.equal(target.contentType, 'image/png')
    assert.equal(target.exists, false)

    // 严禁 .md、非白名单后缀、越界、绝对路径、保留目录
    for (const bad of [
      'note.md',
      '附件/script.js',
      '附件/page.html',
      '附件/archive.zip',
      '../outside.png',
      '/etc/test.png',
      '.obsidian/icon.png',
      '.git/a.png',
      '.trash/a.png',
      '附件/',
    ]) {
      assert.throws(() => resolveAssetWriteTarget(sb.vault, bad), AssetError, `应拒绝 ${bad}`)
    }

    // 默认拒绝覆盖已有文件
    sb.write('附件/exists.png', 'old')
    assert.throws(
      () => resolveAssetWriteTarget(sb.vault, '附件/exists.png'),
      (err: unknown) => err instanceof AssetError && err.status === 409,
    )
    const allowed = resolveAssetWriteTarget(sb.vault, '附件/exists.png', true)
    assert.equal(allowed.exists, true)

    // 拒绝符号链接目标与经软链逃逸目录
    const outsidePng = join(dirname(sb.vault), 'outside.png')
    writeFileSync(outsidePng, TINY_PNG)
    symlinkSync(outsidePng, join(sb.vault, '附件/link.png'))
    assert.throws(() => resolveAssetWriteTarget(sb.vault, '附件/link.png', true), AssetError)
    mkdirSync(join(dirname(sb.vault), 'outside-dir'), { recursive: true })
    symlinkSync(join(dirname(sb.vault), 'outside-dir'), join(sb.vault, 'escape-dir'))
    assert.throws(() => resolveAssetWriteTarget(sb.vault, 'escape-dir/a.png'), AssetError)
  } finally {
    sb.cleanup()
  }
})

test('decodeBase64Strict 严格校验格式、空串与体积上限', () => {
  const b64 = TINY_PNG.toString('base64')
  const withSpaces = b64.slice(0, 12) + '\n  ' + b64.slice(12)
  assert.deepEqual(decodeBase64Strict(withSpaces), TINY_PNG)

  assert.throws(() => decodeBase64Strict('   '), AssetError)
  assert.throws(() => decodeBase64Strict('not-valid-base64!!!'), AssetError)
  assert.throws(() => decodeBase64Strict('abc'), AssetError)
  assert.throws(
    () => decodeBase64Strict(b64, TINY_PNG.length - 1),
    (err: unknown) => err instanceof AssetError && err.status === 413,
  )
})

test('writeAssetBytes 原子落盘、自动建父目录并触发 onChange', () => {
  const sb = makeSandbox()
  try {
    const events: Array<{ paths: string[]; structural: boolean }> = []
    const res = writeAssetBytes(
      { root: sb.vault, snapshots: sb.snapshots, onChange: (ev) => events.push(ev) },
      '附件/深层/demo.png',
      TINY_PNG,
    )
    assert.equal(res.path, '附件/深层/demo.png')
    assert.equal(res.embed, '![[demo.png]]')
    assert.equal(res.size, TINY_PNG.length)
    assert.equal(res.overwritten, false)
    assert.deepEqual(readFileSync(join(sb.vault, '附件/深层/demo.png')), TINY_PNG)
    assert.deepEqual(events, [{ paths: ['附件/深层/demo.png'], structural: true }])

    assert.throws(
      () =>
        writeAssetBytes(
          { root: sb.vault, snapshots: sb.snapshots },
          '附件/empty.png',
          Buffer.alloc(0),
        ),
      AssetError,
    )
  } finally {
    sb.cleanup()
  }
})

test('allocateRandomAssetTarget 保留目录与扩展名并替换为 16 位随机 hex（支持根目录与已有同名输入）', () => {
  const sb = makeSandbox()
  try {
    sb.write('附件/image.png', 'existing')
    const taken = new Set<string>()
    const t1 = allocateRandomAssetTarget(sb.vault, '附件/image.png', taken)
    const t2 = allocateRandomAssetTarget(sb.vault, '附件/image.png', taken)
    assert.ok(t1.rel.startsWith('附件/'))
    assert.match(t1.fileName, /^[a-f0-9]{16}\.png$/)
    assert.match(t2.fileName, /^[a-f0-9]{16}\.png$/)
    assert.notEqual(t1.rel, t2.rel)
    assert.equal(t1.rel.includes('image'), false)

    const rootTarget = allocateRandomAssetTarget(sb.vault, '飞书截图.JPG')
    assert.match(rootTarget.rel, /^[a-f0-9]{16}\.jpg$/)
    assert.equal(rootTarget.fileName, rootTarget.rel)

    // 原文件名超过 255 字节或与已有目录/软链同名时，不应误拒（会被丢弃换成随机 16 位 hex）
    const longHint = `附件/${'长'.repeat(120)}.png`
    const longTarget = allocateRandomAssetTarget(sb.vault, longHint)
    assert.match(longTarget.rel, /^附件\/[a-f0-9]{16}\.png$/)

    mkdirSync(join(sb.vault, '附件/same-name.png'), { recursive: true })
    const dirCollisionTarget = allocateRandomAssetTarget(sb.vault, '附件/same-name.png')
    assert.match(dirCollisionTarget.rel, /^附件\/[a-f0-9]{16}\.png$/)

    const outsidePng = join(dirname(sb.vault), 'outside-hint.png')
    writeFileSync(outsidePng, TINY_PNG)
    symlinkSync(outsidePng, join(sb.vault, '附件/link-hint.png'))
    const linkCollisionTarget = allocateRandomAssetTarget(sb.vault, '附件/link-hint.png')
    assert.match(linkCollisionTarget.rel, /^附件\/[a-f0-9]{16}\.png$/)

    // 父目录非法（文件作父目录、超长目录名、保留目录、越界、软链逃逸）仍必须拒绝
    sb.write('file-parent.md', 'x')
    assert.throws(
      () => allocateRandomAssetTarget(sb.vault, 'file-parent.md/shot.png'),
      (err: unknown) => err instanceof AssetError && err.status === 409,
    )
    assert.throws(
      () => allocateRandomAssetTarget(sb.vault, `${'d'.repeat(260)}/shot.png`),
      (err: unknown) => err instanceof AssetError && err.status === 400,
    )
    mkdirSync(join(dirname(sb.vault), 'outside-hint-dir'), { recursive: true })
    symlinkSync(join(dirname(sb.vault), 'outside-hint-dir'), join(sb.vault, 'escape-hint-dir'))
    assert.throws(() => allocateRandomAssetTarget(sb.vault, 'escape-hint-dir/shot.png'), AssetError)

    // 仍拦截非法扩展名与越界目录
    assert.throws(() => allocateRandomAssetTarget(sb.vault, '附件/note.md'), AssetError)
    assert.throws(() => allocateRandomAssetTarget(sb.vault, '../outside.png'), AssetError)
  } finally {
    sb.cleanup()
  }
})

test('UploadTicketStore 支持批量原子签发、同名输入分配不同随机名、并发互斥、失败重试、消费防重放与过期失效', () => {
  const sb = makeSandbox()
  try {
    let nowMs = 1_000_000
    const store = new UploadTicketStore({ now: () => nowMs })

    // 任一路径非法时整批不签发
    assert.throws(
      () => store.issue(sb.vault, [{ path: '附件/ok.png' }, { path: '附件/bad.md' }]),
      AssetError,
    )
    assert.equal(store.size(), 0)

    // 同批重复输入路径允许签发不同随机文件名
    const dupIssued = store.issue(sb.vault, [{ path: '附件/dup.png' }, { path: '附件/DUP.png' }])
    assert.equal(dupIssued.tickets.length, 2)
    assert.notEqual(dupIssued.tickets[0].path, dupIssued.tickets[1].path)
    assert.match(dupIssued.tickets[0].fileName, RANDOM_ASSET_NAME_RE)
    assert.match(dupIssued.tickets[1].fileName, RANDOM_ASSET_NAME_RE)
    store.clear()

    const issued = store.issue(
      sb.vault,
      [{ path: '附件/a.png', maxBytes: 1024 }, { path: '附件/b.jpg' }],
      { ttlSeconds: 60 },
    )
    assert.equal(issued.tickets.length, 2)
    assert.equal(store.size(), 2)

    const [t1, t2] = issued.tickets
    const claimed = store.claim(t1.ticket)
    assert.ok(claimed.path.startsWith('附件/'))
    assert.match(claimed.fileName, /^[a-f0-9]{16}\.png$/)
    assert.match(t2.fileName, /^[a-f0-9]{16}\.jpg$/)

    // 并发复用拒绝 409
    assert.throws(
      () => store.claim(t1.ticket),
      (err: unknown) => err instanceof AssetError && err.status === 409,
    )

    // 失败释放后可重试
    store.release(t1.ticket)
    store.claim(t1.ticket)
    store.complete(t1.ticket)

    // 成功后防重放 404
    assert.throws(
      () => store.claim(t1.ticket),
      (err: unknown) => err instanceof AssetError && err.status === 404,
    )

    // 过期后返回 410
    nowMs += 60_000
    assert.throws(
      () => store.claim(t2.ticket),
      (err: unknown) => err instanceof AssetError && err.status === 410,
    )
  } finally {
    sb.cleanup()
  }
})

test('HTTP + MCP: assets_write 与 assets_upload_url 完整闭环（含 16 图批量、缓存失效与审计脱敏）', async () => {
  await withServer(
    async ({ url, sb }) => {
      // 预先在归档目录放一个同名图并预热 assetNameCache
      sb.write('Archive/附件/shared.png', 'old-archived')
      const warmRes = await fetch(`${url}/api/asset?name=shared.png`)
      assert.equal(warmRes.status, 200)
      assert.equal(await warmRes.text(), 'old-archived')

      const client = new Client({ name: 'asset-http-test', version: '0.0.0' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${url}/mcp/`), {
          requestInit: { headers: { Authorization: 'Bearer asset-secret-token' } },
        }),
      )
      try {
        // 1. assets_write 自动生成 16 位随机 hex 文件名（不覆盖归档或已有同名文件）
        const base64Secret = TINY_PNG.toString('base64')
        const writeRes = parseToolJson(
          await client.callTool({
            name: 'assets_write',
            arguments: { path: '附件/shared.png', dataBase64: base64Secret },
          }),
        )
        const writtenName = writeRes.fileName as string
        assert.match(writtenName, /^[a-f0-9]{16}\.png$/)
        assert.equal(writeRes.embed, `![[${writtenName}]]`)
        assert.equal(writeRes.path, `附件/${writtenName}`)
        assert.equal(writeRes.size, TINY_PNG.length)

        const freshRes = await fetch(`${url}/api/asset?name=${encodeURIComponent(writtenName)}`)
        assert.equal(freshRes.status, 200)
        assert.deepEqual(Buffer.from(await freshRes.arrayBuffer()), TINY_PNG)

        // 再次传同名输入会生成另一份随机文件名（不冲突、不覆盖）
        const secondRes = parseToolJson(
          await client.callTool({
            name: 'assets_write',
            arguments: { path: '附件/shared.png', dataBase64: base64Secret },
          }),
        )
        assert.match(secondRes.fileName as string, /^[a-f0-9]{16}\.png$/)
        assert.notEqual(secondRes.fileName, writtenName)

        // 归档目录同名文件未被覆盖
        const archivedStillIntact = await fetch(`${url}/api/asset?name=shared.png`)
        assert.equal(archivedStillIntact.status, 200)
        assert.equal(await archivedStillIntact.text(), 'old-archived')

        // 2. assets_upload_url 一次批量申请 16 张图（14 PNG + 2 JPG）
        const batchFiles = Array.from({ length: 16 }, (_, i) => ({
          path: `附件/clash-${i + 1}.${i < 14 ? 'png' : 'jpg'}`,
          maxBytes: i === 0 ? 16 : undefined, // 第 1 张故意设小上限测 413 后仍可重试
        }))
        const issued = parseToolJson(
          await client.callTool({
            name: 'assets_upload_url',
            arguments: { files: batchFiles },
          }),
        )
        const uploads = issued.uploads as Array<{
          path: string
          embed: string
          uploadPath: string
          url: string
        }>
        assert.equal(uploads.length, 16)
        assert.ok(uploads[0].url.startsWith(`${url}/mcp/upload/`))

        const rawTickets = uploads.map((u) => u.uploadPath.replace('/mcp/upload/', ''))

        // 非 PUT 方法返回 405
        const badMethod = await fetch(`${url}${uploads[0].uploadPath}`, { method: 'POST' })
        assert.equal(badMethod.status, 405)
        assert.equal(badMethod.headers.get('allow'), 'PUT')

        // 第 1 张超 maxBytes 返 413，且票据未被永久锁死（放开后用合法大小重试应成功）
        const overRes = await fetch(`${url}${uploads[0].uploadPath}`, {
          method: 'PUT',
          body: TINY_PNG,
        })
        assert.equal(overRes.status, 413)
        // 流式 chunked 超 maxBytes（无 Content-Length）返 413 + Connection: close，不留 .tmp-* 且可重试
        const chunkedStatus = await new Promise<{ status: number; connection: string | undefined }>(
          (resolve, reject) => {
            const target = new URL(`${url}${uploads[0].uploadPath}`)
            const req = httpRequest(
              target,
              {
                method: 'PUT',
                headers: { 'transfer-encoding': 'chunked' },
              },
              (res) => {
                res.resume()
                res.on('end', () =>
                  resolve({ status: res.statusCode ?? 0, connection: res.headers.connection }),
                )
              },
            )
            req.on('error', reject)
            req.write(TINY_PNG.subarray(0, 10))
            req.write(TINY_PNG.subarray(10))
            req.end()
          },
        )
        assert.equal(chunkedStatus.status, 413)
        assert.equal(chunkedStatus.connection, 'close')
        const attachFiles = readdirSync(join(sb.vault, '附件'))
        assert.equal(
          attachFiles.some((name) => name.startsWith('.tmp-')),
          false,
          `不应残留临时文件: ${attachFiles.join(', ')}`,
        )

        const retryTiny = TINY_PNG.subarray(0, 12)
        const retryRes = await fetch(`${url}${uploads[0].uploadPath}`, {
          method: 'PUT',
          body: retryTiny,
        })
        assert.equal(retryRes.status, 200)

        // 第 1 张已消费，再次 PUT 应返 404（防重放）
        const replayRes = await fetch(`${url}${uploads[0].uploadPath}`, {
          method: 'PUT',
          body: retryTiny,
        })
        assert.equal(replayRes.status, 404)

        // 其余 15 张无需 Authorization 头，直接并发 PUT 上传成功
        await Promise.all(
          uploads.slice(1).map(async (u, idx) => {
            const payload = idx < 13 ? TINY_PNG : TINY_JPG
            const res = await fetch(`${url}${u.uploadPath}`, {
              method: 'PUT',
              body: payload,
            })
            assert.equal(res.status, 200, `${u.path} 上传失败`)
            const body = (await res.json()) as { embed: string; path: string }
            assert.equal(body.path, u.path)
            assert.equal(body.embed, u.embed)
          }),
        )

        // 通过 /api/asset 抽检 PNG 与 JPG（均为随机 16 位 hex 文件名）
        assert.match(uploads[15].path, /^附件\/[a-f0-9]{16}\.jpg$/)
        const checkJpg = await fetch(
          `${url}/api/asset?path=${encodeURIComponent(uploads[15].path)}`,
        )
        assert.equal(checkJpg.status, 200)
        assert.equal(checkJpg.headers.get('content-type'), 'image/jpeg')
        assert.deepEqual(Buffer.from(await checkJpg.arrayBuffer()), TINY_JPG)

        // 审计日志绝不泄露 base64、AUTH_TOKEN 或任何明文 ticket
        const auditDir = join(sb.snapshots, AUDIT_SUBDIR)
        const [auditFile] = readdirSync(auditDir)
        const rawLog = readFileSync(join(auditDir, auditFile), 'utf8')
        assert.equal(rawLog.includes(base64Secret), false)
        assert.equal(rawLog.includes('asset-secret-token'), false)
        for (const t of rawTickets) {
          assert.equal(rawLog.includes(t), false, '审计日志不得泄露明文 ticket')
        }
        const records = rawLog
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as AuditRecord)
        assert.ok(records.some((r) => r.tool === 'assets_write' && r.ok))
        assert.ok(records.some((r) => r.tool === 'assets_upload_url' && r.ok))
        assert.ok(records.some((r) => r.tool === 'assets_upload_put' && r.ok))
        assert.ok(records.some((r) => r.httpPath === '/mcp/upload/<redacted>' && r.status === 413))
      } finally {
        await client.close()
      }
    },
    {
      authToken: 'asset-secret-token',
      audit: undefined,
    },
  )
})

test('assets_upload_url 按 X-Forwarded-Proto/Host 拼装地址', async () => {
  await withServer(async ({ url }) => {
    const res = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'proxy.example.com, internal:3000',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'assets_upload_url',
          arguments: { files: [{ path: '附件/fwd.png' }] },
        },
      }),
    })
    assert.equal(res.status, 200)
    const body = await res.text()
    assert.match(body, /https:\/\/proxy\.example\.com\/mcp\/upload\/[a-f0-9]{64}/)
  })
})

test('resolveAssetWriteTarget 将 ENOTDIR 与 ENAMETOOLONG 映射为 AssetError 且不泄露绝对路径', () => {
  const sb = makeSandbox()
  try {
    sb.write('已有笔记.md', '# note')
    assert.throws(
      () => resolveAssetWriteTarget(sb.vault, '已有笔记.md/shot.png'),
      (err: unknown) =>
        err instanceof AssetError && err.status === 409 && !err.message.includes(sb.vault),
    )

    const tooLong = `附件/${'a'.repeat(300)}.png`
    assert.throws(
      () => resolveAssetWriteTarget(sb.vault, tooLong),
      (err: unknown) =>
        err instanceof AssetError && err.status === 400 && !err.message.includes(sb.vault),
    )
  } finally {
    sb.cleanup()
  }
})

test('UploadTicketStore 限制最大并发在途上传数并在释放/完成后恢复', () => {
  const sb = makeSandbox()
  try {
    const store = new UploadTicketStore({ maxInFlight: 2 })
    const issued = store.issue(sb.vault, [
      { path: '附件/1.png' },
      { path: '附件/2.png' },
      { path: '附件/3.png' },
    ])
    const [t1, t2, t3] = issued.tickets
    store.claim(t1.ticket)
    store.claim(t2.ticket)
    assert.throws(
      () => store.claim(t3.ticket),
      (err: unknown) => err instanceof AssetError && err.status === 503,
    )
    store.release(t1.ticket)
    store.claim(t3.ticket)
    store.complete(t2.ticket)
    store.complete(t3.ticket)
  } finally {
    sb.cleanup()
  }
})

test('HTTP 上传边界：早退 Connection: close、0 字节重试、并发 409 与 Host 回退', async () => {
  await withServer(async ({ url }) => {
    const client = new Client({ name: 'asset-edge-test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)))
    try {
      const issued = parseToolJson(
        await client.callTool({
          name: 'assets_upload_url',
          arguments: {
            files: [{ path: '附件/empty-retry.png' }, { path: '附件/race.png' }],
          },
        }),
      )
      const uploads = issued.uploads as Array<{ uploadPath: string; url: string }>
      assert.ok(uploads[0].url.startsWith(`${url}/mcp/upload/`))

      // 405 与 404 早退必须带 Connection: close
      const badMethod = await fetch(`${url}${uploads[0].uploadPath}`, { method: 'GET' })
      assert.equal(badMethod.status, 405)
      assert.equal(badMethod.headers.get('connection'), 'close')

      const missing = await fetch(`${url}/mcp/upload/${'a'.repeat(64)}`, {
        method: 'PUT',
        body: TINY_PNG,
      })
      assert.equal(missing.status, 404)
      assert.equal(missing.headers.get('connection'), 'close')

      // 0 字节 PUT 返 400 + Connection: close，且票据仍可重试
      const emptyRes = await fetch(`${url}${uploads[0].uploadPath}`, {
        method: 'PUT',
        body: Buffer.alloc(0),
      })
      assert.equal(emptyRes.status, 400)
      assert.equal(emptyRes.headers.get('connection'), 'close')

      const okRetry = await fetch(`${url}${uploads[0].uploadPath}`, {
        method: 'PUT',
        body: TINY_PNG,
      })
      assert.equal(okRetry.status, 200)

      // 同一票据真实并发 PUT：仅允许 1 个成功，另一个 409 或 404
      const [r1, r2] = await Promise.all([
        fetch(`${url}${uploads[1].uploadPath}`, { method: 'PUT', body: TINY_PNG }),
        fetch(`${url}${uploads[1].uploadPath}`, { method: 'PUT', body: TINY_PNG }),
      ])
      const statuses = [r1.status, r2.status].sort((a, b) => a - b)
      assert.equal(statuses[0], 200)
      assert.ok(statuses[1] === 404 || statuses[1] === 409, `预期 404 或 409，实际 ${statuses[1]}`)
    } finally {
      await client.close()
    }
  })

  // X-Forwarded-Host 首段为空时回退 Host；非法 Host（bad:notaport）不拼出损坏 URL
  await withServer(async ({ url }) => {
    const { port } = new URL(url)
    const fallbackRes = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': ', proxy.example.com',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'assets_upload_url', arguments: { files: [{ path: '附件/fb.png' }] } },
      }),
    })
    assert.equal(fallbackRes.status, 200)
    const fbBody = await fallbackRes.text()
    assert.match(fbBody, new RegExp(`https://127\\.0\\.0\\.1:${port}/mcp/upload/[a-f0-9]{64}`))

    const badHostRes = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-forwarded-host': 'bad:notaport',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'assets_upload_url', arguments: { files: [{ path: '附件/bh.png' }] } },
      }),
    })
    assert.equal(badHostRes.status, 200)
    const bhBody = await badHostRes.text()
    assert.match(bhBody, new RegExp(`http://127\\.0\\.0\\.1:${port}/mcp/upload/[a-f0-9]{64}`))
  })
})
