import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createServer } from '../src/mcp.ts'
import { SNAPSHOT_PREVIEW_MAX_CHARS } from '../src/snapshot.ts'
import type { VaultCtx } from '../src/vault.ts'
import { backdateSnapshot, makeSandbox } from './helpers.ts'

async function connect(ctx: VaultCtx) {
  const server = createServer(ctx)
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0.0.0' })
  await Promise.all([server.connect(serverT), client.connect(clientT)])
  return { client, server }
}

function text(result: unknown): string {
  const r = result as { content: Array<{ type: string; text: string }> }
  return r.content.map((c) => c.text).join('\n')
}

function json(result: unknown): Record<string, unknown> {
  return JSON.parse(text(result))
}

test('工具清单不含按标题整节替换这类原语', async () => {
  const sb = makeSandbox()
  try {
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name).sort()
    assert.deepEqual(names, [
      'assets_upload_url',
      'assets_write',
      'notes_append',
      'notes_archive',
      'notes_backlinks',
      'notes_delete',
      'notes_frontmatter_set',
      'notes_list',
      'notes_map',
      'notes_move',
      'notes_read',
      'notes_replace',
      'notes_replace_lines',
      'notes_restore',
      'notes_search',
      'notes_snapshots',
      'notes_snapshots_prune',
      'notes_tags',
      'notes_trash',
      'notes_write',
    ])
    const archiveTool = tools.find((t) => t.name === 'notes_archive')
    assert.equal(archiveTool?.annotations?.destructiveHint, true)
    assert.equal(archiveTool?.annotations?.readOnlyHint, false)
    const assetsWriteTool = tools.find((t) => t.name === 'assets_write')
    assert.equal(assetsWriteTool?.annotations?.destructiveHint, true)
    assert.equal(assetsWriteTool?.annotations?.readOnlyHint, false)
    const assetsUploadTool = tools.find((t) => t.name === 'assets_upload_url')
    assert.notEqual(assetsUploadTool?.annotations?.destructiveHint, true)
    assert.equal(assetsUploadTool?.annotations?.readOnlyHint, false)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_read 返回 etag 与大纲', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '# 标题\n\n正文\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const r = json(await client.callTool({ name: 'notes_read', arguments: { path: 'a.md' } }))
    assert.ok(r.etag)
    assert.equal((r.outline as unknown[]).length, 1)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_replace 改局部成功，返回新 etag', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '版本 v3.6.0\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const r = json(
      await client.callTool({
        name: 'notes_replace',
        arguments: { path: 'a.md', oldStr: 'v3.6.0', newStr: 'v3.11.0' },
      }),
    )
    assert.ok(r.etag)
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), '版本 v3.11.0\n')
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_replace 命中多处时报错而不是静默改一个', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'dup\ndup\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const r = await client.callTool({
      name: 'notes_replace',
      arguments: { path: 'a.md', oldStr: 'dup', newStr: 'x' },
    })
    assert.equal(r.isError, true)
    assert.match(text(r), /命中 2 处/)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_delete 进回收站且可用 notes_trash 列出', async () => {
  const sb = makeSandbox()
  try {
    sb.write('技术/a.md', '内容\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    await client.callTool({ name: 'notes_delete', arguments: { path: '技术/a.md' } })
    const r = json(await client.callTool({ name: 'notes_trash', arguments: {} }))
    assert.deepEqual(r.entries, ['技术/a.md'])
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_trash 传了 path 但漏 action 时报错，不静默还原', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '内容\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    await client.callTool({ name: 'notes_delete', arguments: { path: 'a.md' } })
    const r = await client.callTool({ name: 'notes_trash', arguments: { path: 'a.md' } })
    assert.equal(r.isError, true)
    assert.match(text(r), /action/)
    assert.equal(existsSync(sb.vault + '/a.md'), false, '没有 action 不能把文件还原回去')
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_trash action=preview 只返回内容，不还原', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '内容\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    await client.callTool({ name: 'notes_delete', arguments: { path: 'a.md' } })
    const r = json(
      await client.callTool({
        name: 'notes_trash',
        arguments: { path: 'a.md', action: 'preview' },
      }),
    )
    assert.equal(r.preview, '内容\n')
    assert.equal(existsSync(sb.vault + '/a.md'), false)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_trash action=preview 漏 path 时报错，不静默列列表', async () => {
  const sb = makeSandbox()
  try {
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const r = await client.callTool({ name: 'notes_trash', arguments: { action: 'preview' } })
    assert.equal(r.isError, true)
    assert.match(text(r), /path/)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_trash action=restore 真还原回 vault', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '内容\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    await client.callTool({ name: 'notes_delete', arguments: { path: 'a.md' } })
    const r = json(
      await client.callTool({
        name: 'notes_trash',
        arguments: { path: 'a.md', action: 'restore' },
      }),
    )
    assert.equal(r.restored, true)
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), '内容\n')
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_map 只返回大纲，不回传全文', async () => {
  const sb = makeSandbox()
  try {
    sb.write('big.md', '# 一\n\n' + 'x'.repeat(20_000) + '\n\n## 二\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const r = json(await client.callTool({ name: 'notes_map', arguments: { path: 'big.md' } }))
    assert.ok(!('content' in r))
    assert.equal((r.outline as unknown[]).length, 2)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('越界路径被拒绝', async () => {
  const sb = makeSandbox()
  try {
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const r = await client.callTool({
      name: 'notes_read',
      arguments: { path: '../../../etc/passwd' },
    })
    assert.equal(r.isError, true)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('MCP 握手返回的版本与 package.json 一致', async () => {
  const sb = makeSandbox()
  try {
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const { readFileSync } = await import('node:fs')
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(client.getServerVersion()?.version, pkg.version)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('只读工具标 readOnlyHint', async () => {
  const sb = makeSandbox()
  try {
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const { tools } = await client.listTools()
    const readOnly = [
      'notes_list',
      'notes_read',
      'notes_map',
      'notes_search',
      'notes_snapshots',
      'notes_tags',
      'notes_backlinks',
    ]
    for (const name of readOnly) {
      const tool = tools.find((t) => t.name === name)!
      assert.equal(tool.annotations?.readOnlyHint, true, `${name} 应标 readOnlyHint`)
    }
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('删除类工具标 destructiveHint，写入类不标', async () => {
  const sb = makeSandbox()
  try {
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const { tools } = await client.listTools()
    const destructive = ['notes_delete', 'notes_move', 'notes_snapshots_prune']
    for (const name of destructive) {
      const tool = tools.find((t) => t.name === name)!
      assert.equal(tool.annotations?.destructiveHint, true, `${name} 应标 destructiveHint`)
    }
    const writers = ['notes_replace', 'notes_replace_lines', 'notes_append']
    for (const name of writers) {
      const tool = tools.find((t) => t.name === name)!
      assert.notEqual(tool.annotations?.destructiveHint, true, `${name} 不该标 destructiveHint`)
      assert.equal(tool.annotations?.readOnlyHint, false, `${name} 应显式标非只读`)
    }
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_write overwrite 模式标为破坏性（会整篇覆盖）', async () => {
  const sb = makeSandbox()
  try {
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const { tools } = await client.listTools()
    const w = tools.find((t) => t.name === 'notes_write')!
    assert.equal(w.annotations?.destructiveHint, true)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_snapshots 不传 days 时只列出，不删任何东西', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'v0\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const first = json(
      await client.callTool({
        name: 'notes_replace',
        arguments: { path: 'a.md', oldStr: 'v0', newStr: 'v1' },
      }),
    ).snapshotId as string
    const kept = backdateSnapshot(sb.snapshots, first, 60)

    json(await client.callTool({ name: 'notes_snapshots', arguments: {} }))
    assert.ok(existsSync(join(sb.snapshots, kept)), '只列出不删除')
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_snapshots 的 path 与其它工具同样归一化，a 能匹配 a.md', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'v0\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    await client.callTool({
      name: 'notes_replace',
      arguments: { path: 'a.md', oldStr: 'v0', newStr: 'v1' },
    })

    for (const p of ['a.md', 'a', './a.md']) {
      const r = json(await client.callTool({ name: 'notes_snapshots', arguments: { path: p } }))
      assert.equal((r.snapshots as unknown[]).length, 1, `path=${p} 应命中 1 条`)
    }
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_snapshots 退回纯只读，传 days 也不删快照', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'v0\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const id = backdateSnapshot(
      sb.snapshots,
      json(
        await client.callTool({
          name: 'notes_replace',
          arguments: { path: 'a.md', oldStr: 'v0', newStr: 'v1' },
        }),
      ).snapshotId as string,
      60,
    )

    // schema 里已无 days，未知键被 zod 丢弃——重点是「绝不删快照」这个安全属性
    await client.callTool({ name: 'notes_snapshots', arguments: { days: 30 } })
    assert.ok(existsSync(join(sb.snapshots, id)), '只读工具绝不删快照')
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_snapshots_prune 删掉过期快照并返回被删列表，path 限定范围', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'a0\n')
    sb.write('b.md', 'b0\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const snap = async (path: string, oldStr: string, newStr: string) =>
      backdateSnapshot(
        sb.snapshots,
        json(await client.callTool({ name: 'notes_replace', arguments: { path, oldStr, newStr } }))
          .snapshotId as string,
        60,
      )
    const aOld = await snap('a.md', 'a0', 'a1')
    const bOld = await snap('b.md', 'b0', 'b1')

    const scoped = json(
      await client.callTool({
        name: 'notes_snapshots_prune',
        arguments: { days: 30, path: 'a.md' },
      }),
    )
    assert.deepEqual(scoped.pruned, [aOld])
    assert.ok(existsSync(join(sb.snapshots, bOld)), 'b.md 的过期快照不该被删')

    const all = json(
      await client.callTool({ name: 'notes_snapshots_prune', arguments: { days: 30 } }),
    )
    assert.deepEqual(all.pruned, [bOld])
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_snapshots_prune 标 destructiveHint，且不在只读名单里', async () => {
  const sb = makeSandbox()
  try {
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === 'notes_snapshots_prune')!
    assert.equal(tool.annotations?.destructiveHint, true, '永久删除快照必须标 destructiveHint')
    assert.notEqual(tool.annotations?.readOnlyHint, true)

    const snapshots = tools.find((t) => t.name === 'notes_snapshots')!
    assert.equal(snapshots.annotations?.readOnlyHint, true, 'notes_snapshots 已退回纯只读')
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_frontmatter_set 拒绝非法键名和缺失 value', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '---\ntitle: ok\n---\n正文\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const badKey = await client.callTool({
      name: 'notes_frontmatter_set',
      arguments: { path: 'a.md', key: 'bad:key', value: 'v' },
    })
    assert.equal(badKey.isError, true)

    const missingVal = await client.callTool({
      name: 'notes_frontmatter_set',
      arguments: { path: 'a.md', key: 'title' },
    })
    assert.equal(missingVal.isError, true)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('MCP notes_read 分段读、notes_search 忽略大小写与上下文、notes_frontmatter_set 批量与删键', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '---\ntitle: old\nlegacy: drop\n---\nline1\nHello World\nline3\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })

    const slice = json(
      await client.callTool({
        name: 'notes_read',
        arguments: { path: 'a.md', startLine: 5, endLine: 6 },
      }),
    )
    assert.equal(slice.content, 'line1\nHello World')
    assert.deepEqual(slice.lineRange, { start: 5, end: 6 })
    assert.equal(slice.totalLines, 7)

    const hits = json(
      await client.callTool({
        name: 'notes_search',
        arguments: { query: 'hello world', ignoreCase: true, contextLines: 1 },
      }),
    ).hits as Array<{ line: number; before: string[]; after: string[] }>
    assert.equal(hits.length, 1)
    assert.equal(hits[0].line, 6)
    assert.deepEqual(hits[0].before, ['line1'])
    assert.deepEqual(hits[0].after, ['line3'])

    await client.callTool({
      name: 'notes_frontmatter_set',
      arguments: {
        path: 'a.md',
        fields: { title: 'new', status: 'done' },
        remove: ['legacy'],
        etag: slice.etag,
      },
    })
    const after = json(await client.callTool({ name: 'notes_read', arguments: { path: 'a.md' } }))
    const fm = after.frontmatter as Record<string, unknown>
    assert.equal(fm.title, 'new')
    assert.equal(fm.status, 'done')
    assert.equal('legacy' in fm, false)

    // 单键 delete=true 也能删除
    await client.callTool({
      name: 'notes_frontmatter_set',
      arguments: { path: 'a.md', key: 'status', delete: true },
    })
    const afterDel = json(
      await client.callTool({ name: 'notes_read', arguments: { path: 'a.md' } }),
    )
    assert.equal('status' in (afterDel.frontmatter as Record<string, unknown>), false)

    // delete=true 与 value 同时提供应报错
    const conflict = await client.callTool({
      name: 'notes_frontmatter_set',
      arguments: { path: 'a.md', key: 'title', value: 'x', delete: true },
    })
    assert.equal(conflict.isError, true)

    // fields 与 remove 同键冲突应报错
    const batchConflict = await client.callTool({
      name: 'notes_frontmatter_set',
      arguments: { path: 'a.md', fields: { title: 'x' }, remove: ['title'] },
    })
    assert.equal(batchConflict.isError, true)

    // key=__proto__ 不应落入原型链 setter 而丢弃写入
    const protoRes = await client.callTool({
      name: 'notes_frontmatter_set',
      arguments: { path: 'a.md', key: '__proto__', value: 'safe' },
    })
    assert.notEqual(protoRes.isError, true)
    assert.match(readFileSync(sb.vault + '/a.md', 'utf8'), /__proto__: safe/)

    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_tags 列出全库标签，传 tag 按 Obsidian 语义展开子标签', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '---\ntags: [ops]\n---\n正文 #dev\n')
    sb.write('b.md', '#ops/ci 流水线\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })

    const all = json(await client.callTool({ name: 'notes_tags', arguments: {} }))
    assert.equal(all.total, 3)
    const names = (all.tags as Array<{ tag: string }>).map((t) => t.tag)
    assert.deepEqual(names.sort(), ['dev', 'ops', 'ops/ci'])

    const expanded = json(await client.callTool({ name: 'notes_tags', arguments: { tag: '#OPS' } }))
    // 父标签命中自身与 ops/ci 子标签
    assert.deepEqual(expanded.paths, ['a.md', 'b.md'])

    // 规范化后为空（只剩 #）的查询词直接报错
    const bad = await client.callTool({ name: 'notes_tags', arguments: { tag: '#' } })
    assert.equal(bad.isError, true)
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_backlinks 列出双链、嵌入与站内相对链接的来源', async () => {
  const sb = makeSandbox()
  try {
    sb.write('target.md', 'x\n')
    sb.write('a.md', '[[target]]\n')
    sb.write('b.md', '![[target]] 嵌入\n')
    sb.write('c.md', '[详](./target.md)\n')
    sb.write('d.md', '无关 [[别的]]\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })

    const r = json(
      await client.callTool({ name: 'notes_backlinks', arguments: { path: 'target.md' } }),
    )
    assert.deepEqual(r.backlinks, [
      { path: 'a.md', kind: 'wikilink' },
      { path: 'b.md', kind: 'embed' },
      { path: 'c.md', kind: 'md-link' },
    ])
    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_snapshots 传 snapshotId 只读预览快照内容，不写盘不删历史', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'v0\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const id = json(
      await client.callTool({
        name: 'notes_replace',
        arguments: { path: 'a.md', oldStr: 'v0', newStr: 'v1' },
      }),
    ).snapshotId as string

    const preview = json(
      await client.callTool({ name: 'notes_snapshots', arguments: { snapshotId: id } }),
    )
    assert.equal(preview.content, 'v0\n')
    assert.equal((preview.snapshot as { id: string }).id, id)
    assert.equal(preview.truncated, false)
    // 纯只读：原文件与快照都没被动
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), 'v1\n')
    assert.ok(existsSync(join(sb.snapshots, id)))

    const bad = await client.callTool({
      name: 'notes_snapshots',
      arguments: { snapshotId: '20261126T000000-000000--nope.md' },
    })
    assert.equal(bad.isError, true)

    // snapshotId 与 path/limit 互斥
    const conflictPath = await client.callTool({
      name: 'notes_snapshots',
      arguments: { snapshotId: id, path: 'a.md' },
    })
    assert.equal(conflictPath.isError, true)
    const conflictLimit = await client.callTool({
      name: 'notes_snapshots',
      arguments: { snapshotId: id, limit: 5 },
    })
    assert.equal(conflictLimit.isError, true)

    // 超长快照内容按 SNAPSHOT_PREVIEW_MAX_CHARS 截断并回报总长度
    const huge = 'x'.repeat(SNAPSHOT_PREVIEW_MAX_CHARS + 500)
    sb.write('big.md', huge)
    const bigId = json(
      await client.callTool({
        name: 'notes_replace',
        arguments: { path: 'big.md', oldStr: 'xxxxx', newStr: 'yyyyy', all: true },
      }),
    ).snapshotId as string
    const bigPreview = json(
      await client.callTool({ name: 'notes_snapshots', arguments: { snapshotId: bigId } }),
    )
    assert.equal(bigPreview.truncated, true)
    assert.equal(bigPreview.totalChars, huge.length)
    assert.equal((bigPreview.content as string).length, SNAPSHOT_PREVIEW_MAX_CHARS)

    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('notes_archive 与查询工具 includeArchived / onlyArchived 完整闭环', async () => {
  const sb = makeSandbox()
  try {
    sb.write('技术/旧笔记.md', '# 旧笔记\n#legacy 关键词-arc\n')
    sb.write('技术/活跃.md', '# 活跃\n参考 [[旧笔记]]\n#active 关键词-arc\n')
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })

    // 归档：返回反链提醒并移入 Archive/
    const archived = json(
      await client.callTool({
        name: 'notes_archive',
        arguments: { path: '技术/旧笔记.md', action: 'archive' },
      }),
    )
    assert.equal(archived.action, 'archive')
    assert.equal(archived.from, '技术/旧笔记.md')
    assert.equal(archived.to, 'Archive/技术/旧笔记.md')
    assert.deepEqual(archived.backlinks, [{ path: '技术/活跃.md', kind: 'wikilink' }])

    // 默认查询隐藏归档，includeArchived / onlyArchived 可见
    const listDefault = json(await client.callTool({ name: 'notes_list', arguments: {} }))
    assert.deepEqual(
      (listDefault.notes as Array<{ path: string }>).map((n) => n.path),
      ['技术/活跃.md'],
    )
    const listOnly = json(
      await client.callTool({ name: 'notes_list', arguments: { onlyArchived: true } }),
    )
    assert.deepEqual(
      (listOnly.notes as Array<{ path: string }>).map((n) => n.path),
      ['Archive/技术/旧笔记.md'],
    )

    const searchDefault = json(
      await client.callTool({ name: 'notes_search', arguments: { query: '关键词-arc' } }),
    )
    assert.deepEqual(
      (searchDefault.hits as Array<{ path: string }>).map((h) => h.path),
      ['技术/活跃.md'],
    )
    const searchAll = json(
      await client.callTool({
        name: 'notes_search',
        arguments: { query: '关键词-arc', includeArchived: true },
      }),
    )
    assert.deepEqual(
      (searchAll.hits as Array<{ path: string }>).map((h) => h.path),
      ['Archive/技术/旧笔记.md', '技术/活跃.md'],
    )

    const tagsDefault = json(await client.callTool({ name: 'notes_tags', arguments: {} }))
    assert.deepEqual(
      (tagsDefault.tags as Array<{ tag: string }>).map((t) => t.tag),
      ['active'],
    )
    const tagsAll = json(
      await client.callTool({ name: 'notes_tags', arguments: { includeArchived: true } }),
    )
    assert.deepEqual((tagsAll.tags as Array<{ tag: string }>).map((t) => t.tag).sort(), [
      'active',
      'legacy',
    ])

    // 直读归档笔记始终成功并返回 archived: true
    const readArchived = json(
      await client.callTool({
        name: 'notes_read',
        arguments: { path: 'Archive/技术/旧笔记.md' },
      }),
    )
    assert.equal(readArchived.archived, true)

    // 取消归档还原回原路径
    const restored = json(
      await client.callTool({
        name: 'notes_archive',
        arguments: { path: 'Archive/技术/旧笔记.md', action: 'unarchive' },
      }),
    )
    assert.equal(restored.action, 'unarchive')
    assert.equal(restored.to, '技术/旧笔记.md')
    assert.equal(existsSync(join(sb.vault, '技术/旧笔记.md')), true)

    await server.close()
  } finally {
    sb.cleanup()
  }
})

test('assets_upload_url 在非 HTTP 传输模式下明确报错并提示替代方案', async () => {
  const sb = makeSandbox()
  try {
    const { client, server } = await connect({ root: sb.vault, snapshots: sb.snapshots })
    const res = await client.callTool({
      name: 'assets_upload_url',
      arguments: { files: [{ path: '附件/test.png' }] },
    })
    assert.equal(res.isError, true)
    assert.match(text(res), /assets_write/)
    await server.close()
  } finally {
    sb.cleanup()
  }
})
