import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  AUDIT_SUBDIR,
  AuditLogger,
  formatShanghaiDate,
  formatShanghaiTimestamp,
  summarizeToolArgs,
  summarizeToolResult,
  type AuditRecord,
} from '../src/audit.ts'
import { createServer } from '../src/mcp.ts'
import { SnapshotStore } from '../src/snapshot.ts'
import { listTrash } from '../src/trash.ts'
import { makeSandbox } from './helpers.ts'

test('北京时间格式化在跨 UTC 零点时正确切到次日并附 +08:00 偏移', () => {
  // 2026-12-09T16:30:45.007Z -> 北京时间 2026-12-10T00:30:45.007+08:00
  const ms = Date.UTC(2026, 11, 9, 16, 30, 45, 7)
  assert.equal(formatShanghaiDate(ms), '2026-12-10')
  assert.equal(formatShanghaiTimestamp(ms), '2026-12-10T00:30:45.007+08:00')
})

test('summarizeToolArgs 与 summarizeToolResult 严格白名单脱敏，绝不泄露正文与字段值', () => {
  const secretBody = '绝密正文-SECRET-BODY-CONTENT'
  const secretVal = '绝密字段值-SECRET-FM-VAL'

  const writeArgs = summarizeToolArgs('notes_write', {
    path: 'a.md',
    content: secretBody,
    mode: 'overwrite',
    etag: 'abcdef1234567890',
    allowShrink: true,
  })
  assert.deepEqual(writeArgs, {
    path: 'a.md',
    mode: 'overwrite',
    contentLen: secretBody.length,
    allowShrink: true,
    hasEtag: true,
  })
  assert.equal(JSON.stringify(writeArgs).includes(secretBody), false)

  const replaceArgs = summarizeToolArgs('notes_replace', {
    path: 'a.md',
    oldStr: 'old-' + secretBody,
    newStr: 'new-' + secretBody,
    all: false,
  })
  assert.deepEqual(replaceArgs, {
    path: 'a.md',
    oldStrLen: ('old-' + secretBody).length,
    newStrLen: ('new-' + secretBody).length,
    all: false,
  })
  assert.equal(JSON.stringify(replaceArgs).includes(secretBody), false)

  const fmArgs = summarizeToolArgs('notes_frontmatter_set', {
    path: 'a.md',
    key: 'token',
    value: secretVal,
    fields: { owner: secretVal },
    remove: ['old'],
  })
  assert.deepEqual(fmArgs, {
    path: 'a.md',
    setKeys: ['owner', 'token'],
    removeKeys: ['old'],
  })
  assert.equal(JSON.stringify(fmArgs).includes(secretVal), false)

  const fakeBase64 = 'FAKE_BASE64_PAYLOAD_SECRET'
  const assetWriteArgs = summarizeToolArgs('assets_write', {
    path: '附件/shot.png',
    dataBase64: fakeBase64,
  })
  assert.deepEqual(assetWriteArgs, {
    path: '附件/shot.png',
    ext: '.png',
    base64Len: fakeBase64.length,
  })
  assert.equal(JSON.stringify(assetWriteArgs).includes(fakeBase64), false)

  const fakeTicket = 'deadbeef'.repeat(8)
  const uploadUrlArgs = summarizeToolArgs('assets_upload_url', {
    files: [{ path: '附件/a.png' }, { path: '附件/b.jpg' }],
    ttlSeconds: 300,
  })
  assert.deepEqual(uploadUrlArgs, {
    count: 2,
    paths: ['附件/a.png', '附件/b.jpg'],
    ttlSeconds: 300,
  })
  const uploadUrlResult = summarizeToolResult('assets_upload_url', {
    uploads: [{ uploadPath: `/mcp/upload/${fakeTicket}`, path: '附件/a.png' }],
    ttlSeconds: 300,
    expiresAt: '2026-12-21T02:00:00.000Z',
  })
  assert.deepEqual(uploadUrlResult, {
    count: 1,
    ttlSeconds: 300,
    expiresAt: '2026-12-21T02:00:00.000Z',
  })
  assert.equal(JSON.stringify(uploadUrlResult).includes(fakeTicket), false)

  // 未知工具只记录参数键名，绝不透出参数值
  const unknownArgs = summarizeToolArgs('notes_future_unknown', {
    path: 'a.md',
    secret: secretVal,
  })
  assert.deepEqual(unknownArgs, { argKeys: ['path', 'secret'] })
  assert.equal(JSON.stringify(unknownArgs).includes(secretVal), false)

  // 返回值摘要不包含 content / preview / removed / frontmatter
  const readRes = summarizeToolResult('notes_read', {
    path: 'a.md',
    etag: 'abc',
    size: 100,
    totalLines: 10,
    content: secretBody,
    frontmatter: { secret: secretVal },
  })
  assert.deepEqual(readRes, { path: 'a.md', size: 100, totalLines: 10 })
  assert.equal(JSON.stringify(readRes).includes(secretBody), false)

  // notes_archive 与查询工具 includeArchived/onlyArchived 白名单摘要
  assert.deepEqual(
    summarizeToolArgs('notes_archive', { path: '技术/a.md', action: 'archive', extra: secretVal }),
    { path: '技术/a.md', action: 'archive' },
  )
  assert.deepEqual(
    summarizeToolResult('notes_archive', {
      action: 'archive',
      from: '技术/a.md',
      to: 'Archive/技术/a.md',
      backlinks: [{ path: 'b.md', kind: 'wikilink' }],
      content: secretBody,
    }),
    { action: 'archive', from: '技术/a.md', to: 'Archive/技术/a.md', backlinksCount: 1 },
  )
  assert.deepEqual(
    summarizeToolArgs('notes_list', { includeArchived: true, onlyArchived: false }),
    { includeArchived: true, onlyArchived: false },
  )
  assert.deepEqual(summarizeToolArgs('notes_tags', { tag: 'ops', includeArchived: true }), {
    tag: 'ops',
    includeArchived: true,
  })
  assert.deepEqual(summarizeToolArgs('notes_backlinks', { path: 'a.md', includeArchived: true }), {
    path: 'a.md',
    includeArchived: true,
  })
  assert.deepEqual(summarizeToolArgs('notes_search', { query: 'hi', includeArchived: true }), {
    query: 'hi',
    includeArchived: true,
  })

  const snapPreviewRes = summarizeToolResult('notes_snapshots', {
    snapshot: { id: '20261209T010203-abcdef--a.md', path: 'a.md', bytes: 50, createdAt: 'x' },
    content: secretBody,
    truncated: false,
    totalChars: secretBody.length,
  })
  assert.deepEqual(snapPreviewRes, {
    snapshotId: '20261209T010203-abcdef--a.md',
    path: 'a.md',
    truncated: false,
    totalChars: secretBody.length,
  })
  assert.equal(JSON.stringify(snapPreviewRes).includes(secretBody), false)

  const replaceLinesRes = summarizeToolResult('notes_replace_lines', {
    path: 'a.md',
    etag: 'abc',
    size: 80,
    changedBytes: -20,
    snapshotId: '20261209T010203-abcdef--a.md',
    removed: secretBody,
  })
  assert.deepEqual(replaceLinesRes, {
    path: 'a.md',
    size: 80,
    changedBytes: -20,
    snapshotId: '20261209T010203-abcdef--a.md',
  })
  assert.equal(JSON.stringify(replaceLinesRes).includes(secretBody), false)

  const trashPreviewRes = summarizeToolResult('notes_trash', {
    path: 'a.md',
    preview: secretBody,
    truncated: false,
    totalChars: secretBody.length,
  })
  assert.deepEqual(trashPreviewRes, {
    path: 'a.md',
    truncated: false,
    totalChars: secretBody.length,
  })
  assert.equal(JSON.stringify(trashPreviewRes).includes(secretBody), false)
})

test('超长 tool 名、字符串参数与超量键名数组均按上限截断，防止单行日志膨胀', () => {
  const hugePath = 'a/'.repeat(300) + 'HIDDEN_TAIL_SECRET'
  const hugeMode = 'm'.repeat(100) + 'TAIL'
  const hugeTool = 't'.repeat(200) + 'TAIL'
  const manyFields: Record<string, string> = {}
  for (let i = 0; i < 80; i++) {
    manyFields[`k${i}_${'x'.repeat(120)}`] = 'val'
  }

  const writeArgs = summarizeToolArgs('notes_write', {
    path: hugePath,
    mode: hugeMode,
    content: 'body',
  })
  assert.ok(typeof writeArgs?.path === 'string')
  assert.ok(writeArgs.path.length <= 261)
  assert.equal(writeArgs.path.includes('HIDDEN_TAIL_SECRET'), false)
  assert.ok(typeof writeArgs?.mode === 'string')
  assert.ok(writeArgs.mode.length <= 41)

  const fmArgs = summarizeToolArgs('notes_frontmatter_set', {
    path: 'a.md',
    fields: manyFields,
  })
  const setKeys = fmArgs?.setKeys as string[]
  assert.equal(setKeys.length, 50)
  assert.ok(setKeys.every((k) => k.length <= 81))

  const out: string[] = []
  const logger = new AuditLogger({ stdout: true, writeStdout: (line) => out.push(line) })
  const rec = logger.logToolCall({
    tool: hugeTool,
    args: manyFields,
    ok: false,
    durationMs: 1,
    error: '未知工具',
  })
  assert.ok((rec.tool?.length ?? 0) <= 81)
  assert.equal((rec.args?.argKeys as string[]).length, 50)
  assert.equal(out[0].includes('HIDDEN_TAIL_SECRET'), false)

  // HTTP 4xx detail 白名单清洗与超长截断
  const httpRec = logger.logHttpError({
    event: 'bad_request',
    status: 400,
    httpPath: '/mcp/',
    method: 'POST',
    error: 'Parse error: Invalid JSON-RPC message',
    detail: {
      rpcMethod: 'm'.repeat(200) + 'TAIL_SECRET',
      bodyBytes: 42,
      bodyKind: 'object',
      protocolVersion: '2099-01-01-' + 'v'.repeat(80),
      hasSessionId: true,
      contentType: 'application/json; ' + 'c'.repeat(200),
      accept: 'text/event-stream, ' + 'a'.repeat(200),
    },
  })
  assert.ok((httpRec.detail?.rpcMethod?.length ?? 0) <= 121)
  assert.equal(httpRec.detail?.rpcMethod?.includes('TAIL_SECRET'), false)
  assert.equal(httpRec.detail?.bodyBytes, 42)
  assert.equal(httpRec.detail?.bodyKind, 'object')
  assert.ok((httpRec.detail?.protocolVersion?.length ?? 0) <= 41)
  assert.equal(httpRec.detail?.hasSessionId, true)
  assert.ok((httpRec.detail?.contentType?.length ?? 0) <= 121)
  assert.ok((httpRec.detail?.accept?.length ?? 0) <= 161)

  const emptyDetailRec = logger.logHttpError({
    event: 'method_not_allowed',
    status: 405,
    httpPath: '/mcp/',
    method: 'GET',
    error: 'method not allowed',
    detail: {
      hasSessionId: false,
      bodyBytes: -1,
    },
  })
  assert.equal(emptyDetailRec.detail, undefined)

  // 运行期非法 bodyKind / NaN / Infinity / 多余非白名单键一律剥离，绝不泄漏到日志
  const dirtyDetail = {
    bodyBytes: Number.NaN,
    bodyKind: 'malicious_kind',
    secretLeak: 'SHOULD_NOT_APPEAR_IN_AUDIT',
    authorization: 'Bearer SECRET_TOKEN',
  } as unknown as Parameters<typeof logger.logHttpError>[0]['detail']
  const dirtyRec = logger.logHttpError({
    event: 'bad_request',
    status: 400,
    httpPath: '/mcp/',
    method: 'POST',
    error: 'bad request',
    detail: dirtyDetail,
  })
  assert.equal(dirtyRec.detail, undefined)
  const infDetail = {
    bodyBytes: Number.POSITIVE_INFINITY,
    rpcMethod: 'ping',
    extraSecret: 'SHOULD_NOT_APPEAR_IN_AUDIT',
  } as unknown as Parameters<typeof logger.logHttpError>[0]['detail']
  const infRec = logger.logHttpError({
    event: 'bad_request',
    status: 400,
    httpPath: '/mcp/',
    method: 'POST',
    error: 'bad request',
    detail: infDetail,
  })
  assert.deepEqual(infRec.detail, { rpcMethod: 'ping' })
  assert.equal(
    out.some(
      (line) => line.includes('SHOULD_NOT_APPEAR_IN_AUDIT') || line.includes('SECRET_TOKEN'),
    ),
    false,
  )
})

test('AuditLogger 同时输出 stdout 与按天落盘 JSONL，并自动清理过期日志文件', () => {
  const sb = makeSandbox()
  try {
    const auditDir = join(sb.snapshots, AUDIT_SUBDIR)
    mkdirSync(auditDir, { recursive: true })

    // 预埋多天的历史文件、非日志文件、非法日期文件与指向外部的符号链接
    writeFileSync(join(auditDir, '2026-11-08.jsonl'), '{"old":1}\n', 'utf8') // 31 天前 -> 删
    writeFileSync(join(auditDir, '2026-11-09.jsonl'), '{"old":2}\n', 'utf8') // 30 天前 -> 删
    writeFileSync(join(auditDir, '2026-11-10.jsonl'), '{"keep":1}\n', 'utf8') // 29 天前 -> 留
    writeFileSync(join(auditDir, '2026-02-31.jsonl'), '{"invalid":1}\n', 'utf8') // 非法日期 -> 不回绕误删
    writeFileSync(join(auditDir, 'readme.txt'), 'not-audit', 'utf8') // 非日期文件 -> 留
    const targetOutside = join(sb.snapshots, 'outside.txt')
    writeFileSync(targetOutside, 'keep', 'utf8')
    symlinkSync(targetOutside, join(auditDir, '2026-01-01.jsonl')) // 符号链接 -> 不删

    let currentMs = Date.UTC(2026, 11, 9, 6, 0, 0) // 北京时间 2026-12-09 14:00:00
    const lines: string[] = []
    const logger = new AuditLogger({
      dir: auditDir,
      retentionDays: 30,
      stdout: true,
      now: () => currentMs,
      writeStdout: (line) => lines.push(line),
    })

    logger.logToolCall({
      tool: 'notes_read',
      kind: 'read',
      args: { path: 'a.md' },
      result: { path: 'a.md', size: 12, totalLines: 2 },
      ok: true,
      durationMs: 3.6,
      client: { ip: '127.0.0.1', userAgent: 'test-agent' },
    })

    assert.equal(lines.length, 1)
    const parsed = JSON.parse(lines[0]) as AuditRecord
    assert.equal(parsed.type, 'mcp_audit')
    assert.equal(parsed.event, 'tool_call')
    assert.equal(parsed.ts, '2026-12-09T14:00:00.000+08:00')
    assert.equal(parsed.durationMs, 4)
    assert.equal(parsed.ok, true)

    // 落盘文件与 stdout 一致，且过期日志被清理
    const todayFile = join(auditDir, '2026-12-09.jsonl')
    assert.equal(readFileSync(todayFile, 'utf8'), lines[0])
    assert.equal(existsSync(join(auditDir, '2026-11-08.jsonl')), false)
    assert.equal(existsSync(join(auditDir, '2026-11-09.jsonl')), false)
    assert.equal(existsSync(join(auditDir, '2026-11-10.jsonl')), true)
    assert.equal(existsSync(join(auditDir, '2026-02-31.jsonl')), true)
    assert.equal(existsSync(join(auditDir, 'readme.txt')), true)
    assert.equal(existsSync(join(auditDir, '2026-01-01.jsonl')), true)

    // 跨自然日到 2026-12-10 时，自动切新文件并清理掉满 30 天的 2026-11-10.jsonl
    currentMs = Date.UTC(2026, 11, 9, 16, 5, 0) // 北京时间 2026-12-10 00:05:00
    logger.logHttpError({
      event: 'auth_failed',
      status: 401,
      httpPath: '/mcp',
      method: 'POST',
      error: 'unauthorized',
    })
    assert.equal(existsSync(join(auditDir, '2026-12-10.jsonl')), true)
    assert.equal(existsSync(join(auditDir, '2026-11-10.jsonl')), false)
  } finally {
    sb.cleanup()
  }
})

test('retentionDays=0 时仅写 stdout 不落盘；落盘失败只打 stderr 不抛出异常', () => {
  const sb = makeSandbox()
  try {
    const disabledDir = join(sb.snapshots, 'audit-disabled')
    const out: string[] = []
    const disabledLogger = new AuditLogger({
      dir: disabledDir,
      retentionDays: 0,
      stdout: true,
      writeStdout: (line) => out.push(line),
    })
    disabledLogger.logToolCall({
      tool: 'notes_list',
      kind: 'read',
      ok: true,
      durationMs: 1,
    })
    assert.equal(out.length, 1)
    assert.equal(existsSync(disabledDir), false)

    // 把 audit 目录位置用普通文件占住，制造 mkdirSync/appendFileSync 失败
    const blockedPath = join(sb.snapshots, 'not-a-dir')
    writeFileSync(blockedPath, 'occupied', 'utf8')
    const stderr: string[] = []
    const failingLogger = new AuditLogger({
      dir: blockedPath,
      retentionDays: 7,
      stdout: false,
      writeStderr: (line) => stderr.push(line),
    })
    assert.doesNotThrow(() => {
      failingLogger.logToolCall({
        tool: 'notes_list',
        kind: 'read',
        ok: true,
        durationMs: 1,
      })
    })
    assert.equal(stderr.length, 1)
    assert.match(stderr[0], /audit file error/)

    // stdout 抛错时只记 stderr，不影响落盘到文件
    const fallbackDir = join(sb.snapshots, 'audit-stdout-fail')
    const stdoutErrs: string[] = []
    const stdoutFailLogger = new AuditLogger({
      dir: fallbackDir,
      retentionDays: 7,
      stdout: true,
      writeStdout: () => {
        throw new Error('EPIPE broken pipe')
      },
      writeStderr: (line) => stdoutErrs.push(line),
    })
    assert.doesNotThrow(() => {
      stdoutFailLogger.logToolCall({
        tool: 'notes_list',
        kind: 'read',
        ok: true,
        durationMs: 2,
      })
    })
    assert.equal(stdoutErrs.length, 1)
    assert.match(stdoutErrs[0], /audit stdout error/)
    assert.equal(readdirSync(fallbackDir).length, 1)
  } finally {
    sb.cleanup()
  }
})

test('audit 子目录与 SnapshotStore / listTrash 完全隔离，互不干扰', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'v1\n')
    const auditDir = join(sb.snapshots, AUDIT_SUBDIR)
    const logger = new AuditLogger({ dir: auditDir, retentionDays: 30, stdout: false })
    logger.logToolCall({ tool: 'notes_read', kind: 'read', ok: true, durationMs: 1 })

    const store = new SnapshotStore(sb.snapshots, sb.vault)
    assert.deepEqual(store.list(), [])
    assert.deepEqual(store.prune(0), [])
    assert.deepEqual(listTrash({ root: sb.vault, snapshots: sb.snapshots }), [])
    // prune(0) 不会误删 audit/ 里的日志
    assert.equal(readdirSync(auditDir).length, 1)
  } finally {
    sb.cleanup()
  }
})

test('MCP Server 工具调用成功与失败均触发审计日志，包含 snapshotId、错误信息与客户端名', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'hello world\n')
    const lines: string[] = []
    const audit = new AuditLogger({
      dir: join(sb.snapshots, AUDIT_SUBDIR),
      retentionDays: 30,
      stdout: true,
      writeStdout: (line) => lines.push(line),
    })

    const server = createServer({ root: sb.vault, snapshots: sb.snapshots }, { audit })
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'audit-unit-client', version: '1.2.3' })
    await Promise.all([server.connect(serverT), client.connect(clientT)])
    try {
      await client.callTool({
        name: 'notes_replace',
        arguments: { path: 'a.md', oldStr: 'hello', newStr: 'SUPER_SECRET_TEXT' },
      })
      await client.callTool({
        name: 'notes_read',
        arguments: { path: '../outside.md' },
      })
    } finally {
      await server.close()
    }

    assert.equal(lines.length, 2)
    const rec1 = JSON.parse(lines[0]) as AuditRecord
    assert.equal(rec1.tool, 'notes_replace')
    assert.equal(rec1.kind, 'write')
    assert.equal(rec1.ok, true)
    assert.equal(rec1.args?.path, 'a.md')
    assert.equal(rec1.args?.oldStrLen, 5)
    assert.equal(rec1.args?.newStrLen, 'SUPER_SECRET_TEXT'.length)
    assert.ok(typeof rec1.result?.snapshotId === 'string')
    assert.equal(rec1.client?.clientName, 'audit-unit-client')
    assert.equal(rec1.client?.clientVersion, '1.2.3')
    assert.equal(lines[0].includes('SUPER_SECRET_TEXT'), false)

    const rec2 = JSON.parse(lines[1]) as AuditRecord
    assert.equal(rec2.tool, 'notes_read')
    assert.equal(rec2.kind, 'read')
    assert.equal(rec2.ok, false)
    assert.ok(rec2.error)
  } finally {
    sb.cleanup()
  }
})
