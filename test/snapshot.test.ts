import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { SnapshotStore } from '../src/snapshot.ts'
import { VaultPathError } from '../src/paths.ts'
import { backdateSnapshot, makeSandbox } from './helpers.ts'

test('SnapshotStore.save 复制当前文件并返回快照 id', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', '原文')
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const id = store.save(abs, 'a.md')
    assert.ok(id)
    writeFileSync(abs, '改后')
    assert.equal(readFileSync(join(sb.snapshots, id!), 'utf8'), '原文')
  } finally {
    sb.cleanup()
  }
})

test('SnapshotStore.save 对不存在的文件返回 null', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    assert.equal(store.save(join(sb.vault, 'nope.md'), 'nope.md'), null)
  } finally {
    sb.cleanup()
  }
})

test('SnapshotStore.restore 还原内容并先给当前状态留快照', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', 'v1')
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const id = store.save(abs, 'a.md')!
    writeFileSync(abs, 'v2')
    store.restore(id)
    assert.equal(readFileSync(abs, 'utf8'), 'v1')
    assert.equal(store.list().length, 2)
  } finally {
    sb.cleanup()
  }
})

test('SnapshotStore.list 按时间倒序并带原始路径', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('技术/运维/a.md', 'x')
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    store.save(abs, '技术/运维/a.md')
    const [rec] = store.list()
    assert.equal(rec.path, '技术/运维/a.md')
    assert.ok(rec.id)
  } finally {
    sb.cleanup()
  }
})

test('SnapshotStore.moveToTrash 保留相对目录结构', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('技术/a.md', '内容')
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    store.moveToTrash(abs, '技术/a.md')
    assert.equal(readFileSync(join(sb.snapshots, 'trash/技术/a.md'), 'utf8'), '内容')
  } finally {
    sb.cleanup()
  }
})

test('trim 同一路径超过上限时删掉最旧的快照', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', 'v0')
    const store = new SnapshotStore(sb.snapshots, sb.vault, 2)
    const id1 = store.save(abs, 'a.md')!
    writeFileSync(abs, 'v1')
    const id2 = store.save(abs, 'a.md')!
    writeFileSync(abs, 'v2')
    const id3 = store.save(abs, 'a.md')!
    store.trim('a.md')

    const ids = store
      .list()
      .filter((s) => s.path === 'a.md')
      .map((s) => s.id)
    assert.deepEqual(ids.sort(), [id2, id3].sort())
    assert.throws(() => store.record(id1))
  } finally {
    sb.cleanup()
  }
})

test('trim 的上限只作用于同一路径，不误删别的笔记的快照', () => {
  const sb = makeSandbox()
  try {
    const a = sb.write('a.md', 'a0')
    const b = sb.write('b.md', 'b0')
    const store = new SnapshotStore(sb.snapshots, sb.vault, 1)
    const bid = store.save(b, 'b.md')!
    store.save(a, 'a.md')
    writeFileSync(a, 'a1')
    store.save(a, 'a.md')
    store.trim('a.md')

    assert.ok(store.record(bid))
    assert.equal(store.list().filter((s) => s.path === 'a.md').length, 1)
  } finally {
    sb.cleanup()
  }
})

test('save 不再自动截断：截断由调用方在写入成功后显式调 trim', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', 'v0')
    const store = new SnapshotStore(sb.snapshots, sb.vault, 1)
    store.save(abs, 'a.md')
    const second = store.save(abs, 'a.md')

    assert.equal(store.list().length, 2, '两次 save 都没 trim，快照都还在')
    store.trim('a.md')
    assert.deepEqual(
      store.list().map((s) => s.id),
      [second],
    )
  } finally {
    sb.cleanup()
  }
})

test('list 跳过 stat 失败（悬空软链）的快照，不整体抛错', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    store.save(sb.write('a.md', 'v0'), 'a.md')
    // 悬空软链：readdir 看得到，statSync 跟随目标时抛 ENOENT，与并发删除同一路径
    symlinkSync(
      join(sb.snapshots, '不存在.md'),
      join(sb.snapshots, '20261126T100000-aaaaaa--gone.md'),
    )

    assert.deepEqual(
      store.list().map((s) => s.path),
      ['a.md'],
    )
  } finally {
    sb.cleanup()
  }
})

test('restore 保留原文件权限位', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', 'v0')
    chmodSync(abs, 0o600)
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const id = store.save(abs, 'a.md')!
    chmodSync(abs, 0o644)
    writeFileSync(abs, 'v1')

    store.restore(id)
    assert.equal(statSync(abs).mode & 0o777, 0o600, '还原后权限跟随快照文件')
  } finally {
    sb.cleanup()
  }
})

test('prune 删掉超过指定天数的快照，保留新的', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', 'v0')
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const old = backdateSnapshot(sb.snapshots, store.save(abs, 'a.md')!, 60)
    const fresh = store.save(abs, 'a.md')!

    assert.deepEqual(store.prune(30), [old])
    assert.ok(store.record(fresh))
  } finally {
    sb.cleanup()
  }
})

test('prune 不触碰回收站里的文件', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const trash = join(sb.snapshots, 'trash', '删掉的.md')
    mkdirSync(dirname(trash), { recursive: true })
    writeFileSync(trash, '别删我')
    const old = new Date(Date.now() - 400 * 86_400_000)
    utimesSync(trash, old, old)

    assert.deepEqual(store.prune(1), [])
    assert.equal(readFileSync(trash, 'utf8'), '别删我')
  } finally {
    sb.cleanup()
  }
})

test('list 同一秒内多次保存也严格按创建顺序倒序', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', 'v0')
    const store = new SnapshotStore(sb.snapshots, sb.vault, 100)
    const ids: string[] = []
    // 显式赋予同一秒内递增的亚秒 mtime，避免在 Linux ext4/tmpfs 粗粒度时钟 tick 下出现同 mtime 抖动
    const baseSec = Math.floor(Date.now() / 1000) * 1000
    for (let i = 0; i < 5; i++) {
      const id = store.save(abs, 'a.md')!
      ids.push(id)
      const t = new Date(baseSec + i * 20)
      utimesSync(join(sb.snapshots, id), t, t)
    }

    assert.deepEqual(
      store.list().map((s) => s.id),
      [...ids].reverse(),
    )
  } finally {
    sb.cleanup()
  }
})

test('restore 当目标路径已被外部替换为目录时报错且不暴露宿主机绝对路径', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', 'v0')
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const id = store.save(abs, 'a.md')!
    unlinkSync(abs)
    mkdirSync(abs)

    assert.throws(
      () => store.restore(id),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /不是普通文件/)
        assert.ok(!err.message.includes(sb.vault), '错误信息不得包含宿主机绝对路径')
        return true
      },
    )
  } finally {
    sb.cleanup()
  }
})

test('prune 传 path 时只删该路径的快照，别的笔记一份不动', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const a = backdateSnapshot(sb.snapshots, store.save(sb.write('a.md', 'a0'), 'a.md')!, 60)
    const b = backdateSnapshot(sb.snapshots, store.save(sb.write('b.md', 'b0'), 'b.md')!, 60)

    assert.deepEqual(store.prune(30, 'a.md'), [a])
    assert.ok(store.record(b), '别篇的过期快照不在本次清理范围内')
  } finally {
    sb.cleanup()
  }
})

test('restore 最旧的那份快照时不会被自己的 trim 删掉', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', 'v0')
    const store = new SnapshotStore(sb.snapshots, sb.vault, 30)
    let targetId = ''
    for (let i = 0; i < 30; i++) {
      const id = store.save(abs, 'a.md')!
      if (i === 0) targetId = id
      writeFileSync(abs, `v${i + 1}`)
    }
    assert.equal(store.list().length, 30)

    store.restore(targetId)
    assert.equal(readFileSync(abs, 'utf8'), 'v0')
  } finally {
    sb.cleanup()
  }
})

test('list 用 id 里的时间戳定序，mtime 漂移不改变新旧判断', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    writeFileSync(join(sb.snapshots, '20261125T100000-aaaaaa--a.md'), '旧内容')
    writeFileSync(join(sb.snapshots, '20261126T100000-bbbbbb--a.md'), '新内容')
    // 把旧的那份 mtime 改成未来，模拟备份回灌导致 mtime 失真
    const future = new Date(Date.now() + 86_400_000)
    utimesSync(join(sb.snapshots, '20261125T100000-aaaaaa--a.md'), future, future)

    assert.deepEqual(
      store.list().map((s) => s.id),
      ['20261126T100000-bbbbbb--a.md', '20261125T100000-aaaaaa--a.md'],
    )
  } finally {
    sb.cleanup()
  }
})

test('prune 按 id 时间戳判断快照年龄，mtime 被改成新的也不会幸免', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    writeFileSync(join(sb.snapshots, '20260101T000000-aaaaaa--a.md'), '很久以前')
    const future = new Date(Date.now() + 86_400_000)
    utimesSync(join(sb.snapshots, '20260101T000000-aaaaaa--a.md'), future, future)

    assert.deepEqual(store.prune(30), ['20260101T000000-aaaaaa--a.md'])
  } finally {
    sb.cleanup()
  }
})

test('trim 精确匹配路径，不误删文件名含 -- 的其它笔记快照', () => {
  const sb = makeSandbox()
  try {
    const a = sb.write('a.md', 'a0')
    const other = sb.write('notes--a.md', 'other0')
    const store = new SnapshotStore(sb.snapshots, sb.vault, 1)

    const otherId = store.save(other, 'notes--a.md')!
    store.save(a, 'a.md')
    writeFileSync(a, 'a1')
    store.save(a, 'a.md')
    store.trim('a.md')

    assert.ok(store.record(otherId), 'notes--a.md 的快照不应被 trim("a.md") 误删')
    assert.equal(store.list().filter((s) => s.path === 'a.md').length, 1)
  } finally {
    sb.cleanup()
  }
})

test('restore 拒绝越界或指向保留目录的伪造快照文件名', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const escapeId = '20261126T100000-aaaaaa--..~outside.md'
    const reservedId = '20261126T100000-bbbbbb--.OBSIDIAN~evil.md'
    writeFileSync(join(sb.snapshots, escapeId), 'evil')
    writeFileSync(join(sb.snapshots, reservedId), 'evil')

    assert.throws(() => store.restore(escapeId), VaultPathError)
    assert.throws(() => store.restore(reservedId), VaultPathError)
  } finally {
    sb.cleanup()
  }
})

test('moveToTrash 覆盖同名旧回收站文件前先留快照，不静默丢掉旧版本', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const first = sb.write('a.md', '第一次删除的内容')
    store.moveToTrash(first, 'a.md')

    const second = sb.write('a.md', '第二次删除的内容')
    store.moveToTrash(second, 'a.md')

    assert.equal(readFileSync(join(sb.snapshots, 'trash/a.md'), 'utf8'), '第二次删除的内容')
    const snaps = store.list().filter((s) => s.path === 'a.md')
    assert.equal(snaps.length, 1)
    assert.equal(readFileSync(join(sb.snapshots, snaps[0].id), 'utf8'), '第一次删除的内容')
  } finally {
    sb.cleanup()
  }
})

test('list 不把 .tmp- 临时文件识别为快照', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    writeFileSync(join(sb.snapshots, '.tmp-123-abcdef123456'), '半截临时文件')
    assert.deepEqual(store.list(), [])
  } finally {
    sb.cleanup()
  }
})

test('record 直取校验非法 id，list(relPath) 仅返回指定路径快照', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const idA = store.save(sb.write('a.md', 'a0'), 'a.md')!
    store.save(sb.write('b.md', 'b0'), 'b.md')

    assert.equal(store.record(idA).path, 'a.md')
    assert.throws(() => store.record('../escape.md'), /快照不存在/)
    assert.throws(() => store.record('20261126T100000-aaaaaa--sub/a.md'), /快照不存在/)
    assert.deepEqual(
      store.list('a.md').map((s) => s.id),
      [idA],
    )
  } finally {
    sb.cleanup()
  }
})

test('超长路径的所有快照被清理后自动回收孤儿 .path-<hash> 元数据文件', () => {
  const sb = makeSandbox()
  try {
    const seg = '一二三四五六七八九十'.repeat(3)
    const longRel = `${seg}/${seg}/${seg}/回收测试.md`
    const abs = sb.write(longRel, 'v0')
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const id1 = backdateSnapshot(sb.snapshots, store.save(abs, longRel)!, 60)
    const id2 = store.save(abs, longRel)!

    const metaFiles = () => readdirSync(sb.snapshots).filter((n) => n.startsWith('.path-'))
    assert.equal(metaFiles().length, 1)

    // 删掉一份旧快照，还有一份新快照存活 → .path-<hash> 必须保留
    assert.deepEqual(store.prune(30, longRel), [id1])
    assert.equal(metaFiles().length, 1)
    assert.equal(store.record(id2).path, longRel)

    // 剩下的也全部过期删光 → 孤儿 .path-<hash> 应自动清除
    const aged2 = backdateSnapshot(sb.snapshots, id2, 60)
    assert.deepEqual(store.prune(30, longRel), [aged2])
    assert.equal(metaFiles().length, 0)
    assert.equal(existsSync(join(sb.snapshots, aged2)), false)
  } finally {
    sb.cleanup()
  }
})
