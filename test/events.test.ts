import assert from 'node:assert/strict'
import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { VaultChangeHub, type SseClient } from '../src/events.ts'
import { readTrash } from '../src/trash.ts'
import {
  appendNote,
  deleteNote,
  listSnapshots,
  moveNote,
  patchFrontmatter,
  replaceInNote,
  replaceLines,
  restoreSnapshot,
  writeNote,
  type VaultChangeNotice,
  type VaultCtx,
} from '../src/vault.ts'
import { makeSandbox } from './helpers.ts'

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function createRecorderClient(): {
  client: SseClient
  events: Array<{ event: string; data: unknown }>
  closed: boolean
} {
  const rec = {
    events: [] as Array<{ event: string; data: unknown }>,
    closed: false,
    client: {
      send(event: string, data: unknown) {
        rec.events.push({ event, data })
      },
      close() {
        rec.closed = true
      },
    },
  }
  return rec
}

test('VaultCtx.onChange 在所有写/删/移/还原操作成功后触发，失败和只读预览不触发', () => {
  const sb = makeSandbox()
  try {
    const notices: VaultChangeNotice[] = []
    const ctx: VaultCtx = {
      root: sb.vault,
      snapshots: sb.snapshots,
      onChange: (ev) => notices.push(ev),
    }

    const created = writeNote(ctx, 'a.md', { content: '# A\nline2\n', mode: 'create' })
    assert.deepEqual(notices.pop(), { paths: ['a.md'], structural: true })

    // 失败写入（etag 不匹配）不触发通知
    assert.throws(() =>
      replaceInNote(ctx, 'a.md', { oldStr: 'line2', newStr: 'line2-new', etag: 'bad-etag' }),
    )
    assert.equal(notices.length, 0)

    const replaced = replaceInNote(ctx, 'a.md', {
      oldStr: 'line2',
      newStr: 'line2-new',
      etag: created.etag,
    })
    assert.deepEqual(notices.pop(), { paths: ['a.md'], structural: false })

    const lineReplaced = replaceLines(ctx, 'a.md', {
      startLine: 2,
      endLine: 2,
      newStr: 'line2-v3',
      etag: replaced.etag,
    })
    assert.deepEqual(notices.pop(), { paths: ['a.md'], structural: false })

    appendNote(ctx, 'a.md', { content: 'tail\n', etag: lineReplaced.etag })
    assert.deepEqual(notices.pop(), { paths: ['a.md'], structural: false })

    // appendNote 新建文件时 structural 应为 true
    appendNote(ctx, 'new-append.md', { content: 'hello\n' })
    assert.deepEqual(notices.pop(), { paths: ['new-append.md'], structural: true })

    patchFrontmatter(ctx, 'a.md', { set: { title: 'Test' } })
    assert.deepEqual(notices.pop(), { paths: ['a.md'], structural: false })

    moveNote(ctx, 'a.md', 'dir/b.md')
    assert.deepEqual(notices.pop(), { paths: ['a.md', 'dir/b.md'], structural: true })

    deleteNote(ctx, 'dir/b.md')
    assert.deepEqual(notices.pop(), { paths: ['dir/b.md'], structural: true })

    // preview=true 不触发变更事件
    readTrash(ctx, 'dir/b.md', { preview: true })
    assert.equal(notices.length, 0)

    // preview=false 真正还原时触发 structural: true
    readTrash(ctx, 'dir/b.md', { preview: false })
    assert.deepEqual(notices.pop(), { paths: ['dir/b.md'], structural: true })

    // restoreSnapshot 触发 structural: true
    const snaps = listSnapshots(ctx, 'a.md')
    assert.ok(snaps.length > 0)
    restoreSnapshot(ctx, snaps[0].id)
    assert.deepEqual(notices.pop(), { paths: ['a.md'], structural: true })
  } finally {
    sb.cleanup()
  }
})

test('VaultChangeHub 在防抖窗口内合并多次写入并推送给全部订阅者', async () => {
  const sb = makeSandbox()
  const hub = new VaultChangeHub({
    root: sb.vault,
    snapshots: sb.snapshots,
    watchIntervalMs: 10_000,
    heartbeatIntervalMs: 10_000,
    debounceMs: 30,
  })
  try {
    const c1 = createRecorderClient()
    const c2 = createRecorderClient()
    const unsub1 = hub.subscribe(c1.client)
    const unsub2 = hub.subscribe(c2.client)
    assert.ok(unsub1 && unsub2)
    assert.equal(hub.clientCount(), 2)

    // 订阅立刻收到 ready
    assert.equal(c1.events[0]?.event, 'ready')
    assert.equal(c2.events[0]?.event, 'ready')

    hub.notify({ paths: ['a.md'], structural: false })
    hub.notify({ paths: ['b.md', 'a.md'], structural: true })

    await wait(70)

    const changes1 = c1.events.filter((e) => e.event === 'change')
    const changes2 = c2.events.filter((e) => e.event === 'change')
    assert.equal(changes1.length, 1)
    assert.equal(changes2.length, 1)
    const payload = changes1[0].data as { paths: string[]; structural: boolean; ts: number }
    assert.deepEqual(payload.paths.sort(), ['a.md', 'b.md'])
    assert.equal(payload.structural, true)
    assert.equal(typeof payload.ts, 'number')

    unsub1()
    unsub2()
    assert.equal(hub.clientCount(), 0)
  } finally {
    hub.close()
    sb.cleanup()
  }
})

test('VaultChangeHub 有订阅者时通过轮询感知外部磁盘改动，且 notify 不重复广播', async () => {
  const sb = makeSandbox()
  sb.write('init.md', 'hello\n')
  const hub = new VaultChangeHub({
    root: sb.vault,
    snapshots: sb.snapshots,
    watchIntervalMs: 40,
    heartbeatIntervalMs: 10_000,
    debounceMs: 15,
  })
  try {
    const c = createRecorderClient()
    const unsub = hub.subscribe(c.client)
    assert.ok(unsub)

    // 外部直接写新文件
    sb.write('ext.md', 'created outside\n')
    await wait(120)

    const extChanges = c.events.filter((e) => e.event === 'change')
    assert.equal(extChanges.length, 1)
    const p1 = extChanges[0].data as { paths: string[]; structural: boolean }
    assert.deepEqual(p1.paths, ['ext.md'])
    assert.equal(p1.structural, true)

    // 模拟 MCP 写入 + 同步 notify，不应在下一次轮询重复推送
    writeFileSync(join(sb.vault, 'init.md'), 'updated via mcp with longer body\n', 'utf8')
    hub.notify({ paths: ['init.md'], structural: false })
    await wait(130)

    const allChanges = c.events.filter((e) => e.event === 'change')
    assert.equal(allChanges.length, 2)
    const p2 = allChanges[1].data as { paths: string[]; structural: boolean }
    assert.deepEqual(p2.paths, ['init.md'])
    assert.equal(p2.structural, false)

    // 外部删除文件
    unlinkSync(join(sb.vault, 'ext.md'))
    await wait(120)
    const afterDel = c.events.filter((e) => e.event === 'change')
    assert.equal(afterDel.length, 3)
    const p3 = afterDel[2].data as { paths: string[]; structural: boolean }
    assert.deepEqual(p3.paths, ['ext.md'])
    assert.equal(p3.structural, true)

    // 回归：外部刚写入 other.md 后紧邻一次对 init.md 的 notify，不应吞掉 other.md 的外部变更
    sb.write('other.md', 'created right before notify\n')
    writeFileSync(join(sb.vault, 'init.md'), 'second mcp write\n', 'utf8')
    hub.notify({ paths: ['init.md'], structural: false })
    await wait(140)
    const allPathsAfter = c.events
      .filter((e) => e.event === 'change')
      .slice(3)
      .flatMap((e) => (e.data as { paths: string[] }).paths)
    assert.ok(allPathsAfter.includes('init.md'), '应推送 init.md 变更')
    assert.ok(allPathsAfter.includes('other.md'), 'notify 不应吞掉并发外部新增的 other.md')

    unsub()
  } finally {
    hub.close()
    sb.cleanup()
  }
})

test('VaultChangeHub 强制 maxClients 上限、定期发送 ping 心跳、close 时断开全部客户端', async () => {
  const sb = makeSandbox()
  const hub = new VaultChangeHub({
    root: sb.vault,
    snapshots: sb.snapshots,
    watchIntervalMs: 10_000,
    heartbeatIntervalMs: 35,
    debounceMs: 10,
    maxClients: 2,
  })
  try {
    const c1 = createRecorderClient()
    const c2 = createRecorderClient()
    const c3 = createRecorderClient()

    assert.ok(hub.subscribe(c1.client))
    assert.ok(hub.subscribe(c2.client))
    assert.equal(hub.subscribe(c3.client), null)
    assert.equal(hub.clientCount(), 2)

    await wait(90)
    assert.ok(c1.events.some((e) => e.event === 'ping'))

    hub.close()
    assert.equal(c1.closed, true)
    assert.equal(c2.closed, true)
    assert.equal(hub.clientCount(), 0)
    assert.equal(hub.subscribe(c3.client), null)
  } finally {
    hub.close()
    sb.cleanup()
  }
})
