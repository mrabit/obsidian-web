import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  VaultError,
  appendNote,
  deleteNote,
  listNotes,
  moveNote,
  pruneSnapshots,
  readNote,
  replaceInNote,
  replaceLines,
  setFrontmatterKey,
  writeNote,
} from '../src/vault.ts'
import { searchNotes } from '../src/search.ts'
import { VaultPathError, normalizeNotePath } from '../src/paths.ts'
import { SnapshotStore } from '../src/snapshot.ts'
import { listTrash, readTrash } from '../src/trash.ts'
import { backdateSnapshot, makeSandbox } from './helpers.ts'

const ctxOf = (sb: ReturnType<typeof makeSandbox>) => ({ root: sb.vault, snapshots: sb.snapshots })

test('replaceInNote 不解释 newStr 里的 $ 模式', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '价格 v3.6.0 元')
    replaceInNote(ctxOf(sb), 'a.md', { oldStr: 'v3.6.0', newStr: '$$E=mc^2$$' })
    assert.equal(readFileSync(join(sb.vault, 'a.md'), 'utf8'), '价格 $$E=mc^2$$ 元')
  } finally {
    sb.cleanup()
  }
})

test('replaceInNote 的 newStr 含 $& 时原样写入', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'abc')
    replaceInNote(ctxOf(sb), 'a.md', { oldStr: 'abc', newStr: '[$&]' })
    assert.equal(readFileSync(join(sb.vault, 'a.md'), 'utf8'), '[$&]')
  } finally {
    sb.cleanup()
  }
})

test('readNote 遇坏 YAML 降级返回原文而非抛错', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '---\ntags: [a, b\n---\n正文\n')
    const r = readNote(ctxOf(sb), 'a.md')
    assert.match(r.content!, /正文/)
    assert.deepEqual(r.frontmatter, {})
    assert.ok(r.etag)
  } finally {
    sb.cleanup()
  }
})

test('listNotes 的 limit 是全局上限', () => {
  const sb = makeSandbox()
  try {
    for (const d of ['d1', 'd2', 'd3', 'd4', 'd5']) {
      for (let i = 0; i < 5; i++) sb.write(`${d}/n${i}.md`, 'x')
    }
    assert.equal(listNotes(ctxOf(sb), { limit: 3 }).length, 3)
  } finally {
    sb.cleanup()
  }
})

test('setFrontmatterKey 保留原 YAML 格式，日期不转 ISO 时间戳', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '---\ndate: 2026-11-26\n# 这是注释\nversion: v1\n---\n正文\n')
    setFrontmatterKey(ctxOf(sb), 'a.md', { key: 'version', value: 'v2' })
    const out = readFileSync(join(sb.vault, 'a.md'), 'utf8')
    assert.match(out, /date: 2026-11-26\n/)
    assert.doesNotMatch(out, /T00:00:00/)
    assert.match(out, /version: v2/)
    assert.match(out, /正文/)
  } finally {
    sb.cleanup()
  }
})

test('setFrontmatterKey 尊重 etag', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '---\nv: 1\n---\n正文\n')
    assert.throws(
      () => setFrontmatterKey(ctxOf(sb), 'a.md', { key: 'v', value: 2, etag: 'wrong' }),
      VaultError,
    )
    assert.match(readFileSync(join(sb.vault, 'a.md'), 'utf8'), /v: 1/)
  } finally {
    sb.cleanup()
  }
})

test('appendNote 尊重 etag', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '原文')
    assert.throws(
      () => appendNote(ctxOf(sb), 'a.md', { content: '追加', etag: 'wrong' }),
      VaultError,
    )
    assert.equal(readFileSync(join(sb.vault, 'a.md'), 'utf8'), '原文')
  } finally {
    sb.cleanup()
  }
})

test('快照路径编码可逆，文件名里的 ~ 不被误解', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('技术~备份.md', 'x')
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    store.save(abs, '技术~备份.md')
    assert.equal(store.list()[0].path, '技术~备份.md')
  } finally {
    sb.cleanup()
  }
})

test('readTrash 拒绝路径穿越', () => {
  const sb = makeSandbox()
  try {
    sb.write('../secret.txt', 'TOP SECRET')
    assert.throws(() => readTrash(ctxOf(sb), '../../secret.txt', { preview: true }), VaultError)
  } finally {
    sb.cleanup()
  }
})

test('readTrash 只接受回收站里真实存在的条目', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'x')
    assert.throws(() => readTrash(ctxOf(sb), 'a.md', { preview: true }), VaultError)
    assert.deepEqual(listTrash(ctxOf(sb)), [])
  } finally {
    sb.cleanup()
  }
})

test('readTrash restore=true 时真正还原并清掉回收站条目', async () => {
  const sb = makeSandbox()
  try {
    sb.write('技术/a.md', '内容')
    deleteNote(ctxOf(sb), '技术/a.md')
    assert.equal(existsSync(join(sb.vault, '技术/a.md')), false)
    readTrash(ctxOf(sb), '技术/a.md', { preview: false })
    assert.equal(readFileSync(join(sb.vault, '技术/a.md'), 'utf8'), '内容')
  } finally {
    sb.cleanup()
  }
})

test('list 只认 id 形状合法的快照，目录里的杂物不算快照', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    store.save(sb.write('a.md', 'v0'), 'a.md')
    for (const junk of ['.DS_Store', 'NOTES.txt', 'backup-old.md']) {
      writeFileSync(join(sb.snapshots, junk), '不是快照')
    }

    assert.deepEqual(
      store.list().map((s) => s.path),
      ['a.md'],
    )
  } finally {
    sb.cleanup()
  }
})

test('prune 不会把快照目录里的杂物当过期快照删掉', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const junk = join(sb.snapshots, 'NOTES.txt')
    writeFileSync(junk, '别删我')

    assert.deepEqual(store.prune(1), [])
    assert.equal(readFileSync(junk, 'utf8'), '别删我')
  } finally {
    sb.cleanup()
  }
})

test('restore 逐字节还原，非 UTF-8 内容不被替换成 U+FFFD', () => {
  const sb = makeSandbox()
  try {
    const abs = join(sb.vault, 'gbk.md')
    // 612c 是 GBK 的「，」，「e3ba」不是合法 UTF-8 序列
    const original = Buffer.from('612cc4e3bac30a', 'hex')
    writeFileSync(abs, original)
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const id = store.save(abs, 'gbk.md')!
    writeFileSync(abs, 'ascii 改过了')

    store.restore(id)
    assert.deepEqual(readFileSync(abs), original)
  } finally {
    sb.cleanup()
  }
})

test('写入失败不消耗快照历史，且原文件分毫不动', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'v0')
    const ctx = ctxOf(sb)
    let latest = readNote(ctx, 'a.md')
    let oldestSnapshot = ''
    // 反复覆盖到刚好 30 份快照（默认上限）
    for (let i = 1; i <= 30; i++) {
      const r = writeNote(ctx, 'a.md', { content: `v${i}`, mode: 'overwrite', etag: latest.etag })
      if (i === 1) oldestSnapshot = r.snapshotId!
      latest = readNote(ctx, 'a.md')
    }
    assert.equal(new SnapshotStore(sb.snapshots, sb.vault).list().length, 30)

    // 目录设为只读：临时文件建不出来，落盘必然失败
    chmodSync(sb.vault, 0o555)
    try {
      assert.throws(() =>
        writeNote(ctx, 'a.md', { content: 'v31', mode: 'overwrite', etag: latest.etag }),
      )
    } finally {
      chmodSync(sb.vault, 0o755)
    }

    assert.equal(readFileSync(join(sb.vault, 'a.md'), 'utf8'), 'v30', '失败时原文件不被截断')
    assert.deepEqual(
      readdirSync(sb.vault).filter((n) => n.includes('.tmp-')),
      [],
      '临时文件不留在 vault 里',
    )
    assert.ok(
      new SnapshotStore(sb.snapshots, sb.vault).record(oldestSnapshot),
      '写入失败时不该截断快照历史',
    )
  } finally {
    sb.cleanup()
  }
})

test('pruneSnapshots 归一化 path，"a" 也能匹配 a.md 的快照', () => {
  const sb = makeSandbox()
  try {
    const store = new SnapshotStore(sb.snapshots, sb.vault)
    const a = backdateSnapshot(sb.snapshots, store.save(sb.write('a.md', 'a0'), 'a.md')!, 60)
    const b = backdateSnapshot(sb.snapshots, store.save(sb.write('b.md', 'b0'), 'b.md')!, 60)

    assert.deepEqual(pruneSnapshots(ctxOf(sb), 30, 'a'), [a])
    assert.ok(store.record(b), '别篇的过期快照不在本次清理范围内')
  } finally {
    sb.cleanup()
  }
})

test('setFrontmatterKey 更新多行块列表与多行标量时不残留旧行', () => {
  const sb = makeSandbox()
  try {
    sb.write(
      'a.md',
      [
        '---',
        'title: 示例',
        'tags:',
        '  - ops',
        '  - docker',
        'summary: |',
        '  第一行',
        '',
        '  第二行',
        'date: 2026-11-26',
        '---',
        '正文',
        '',
      ].join('\n'),
    )
    setFrontmatterKey(ctxOf(sb), 'a.md', { key: 'tags', value: ['ops', 'k8s'] })
    setFrontmatterKey(ctxOf(sb), 'a.md', { key: 'summary', value: '单行摘要' })

    const r = readNote(ctxOf(sb), 'a.md')
    assert.deepEqual(r.frontmatter?.tags, ['ops', 'k8s'])
    assert.equal(r.frontmatter?.summary, '单行摘要')
    assert.equal(r.frontmatter?.title, '示例')
    assert.doesNotMatch(r.content!, /- docker/)
    assert.doesNotMatch(r.content!, /第二行/)
    assert.match(r.content!, /date: 2026-11-26\n/)
  } finally {
    sb.cleanup()
  }
})

test('setFrontmatterKey 处理零缩进列表、空 frontmatter、特殊值与非法 key/value', () => {
  const sb = makeSandbox()
  try {
    sb.write('zero.md', '---\ntags:\n- a\n- b\nstatus: draft\n---\n正文\n')
    setFrontmatterKey(ctxOf(sb), 'zero.md', { key: 'tags', value: ['c'] })
    assert.deepEqual(readNote(ctxOf(sb), 'zero.md').frontmatter?.tags, ['c'])
    assert.equal(readNote(ctxOf(sb), 'zero.md').frontmatter?.status, 'draft')

    sb.write('empty.md', '---\n---\n正文\n')
    setFrontmatterKey(ctxOf(sb), 'empty.md', { key: 'numStr', value: '123' })
    setFrontmatterKey(ctxOf(sb), 'empty.md', { key: 'flagStr', value: 'on' })
    setFrontmatterKey(ctxOf(sb), 'empty.md', { key: 'dashStr', value: '---' })
    setFrontmatterKey(ctxOf(sb), 'empty.md', { key: 'meta', value: { a: 1 } })
    const r = readNote(ctxOf(sb), 'empty.md')
    assert.equal(r.frontmatter?.numStr, '123')
    assert.equal(r.frontmatter?.flagStr, 'on')
    assert.equal(r.frontmatter?.dashStr, '---')
    assert.deepEqual(r.frontmatter?.meta, { a: 1 })
    assert.equal(r.content!.match(/^---$/gm)?.length, 2, '空 frontmatter 不应重复插入分隔线')

    assert.throws(
      () => setFrontmatterKey(ctxOf(sb), 'empty.md', { key: 'bad:key', value: 'x' }),
      VaultError,
    )
    assert.throws(
      () => setFrontmatterKey(ctxOf(sb), 'empty.md', { key: 'a\nb', value: 'x' }),
      VaultError,
    )
    assert.throws(
      () => setFrontmatterKey(ctxOf(sb), 'empty.md', { key: 'k', value: undefined }),
      VaultError,
    )
  } finally {
    sb.cleanup()
  }
})

test('outlineOf 忽略 frontmatter 中的 # 注释并正确配对代码围栏', () => {
  const sb = makeSandbox()
  try {
    sb.write(
      'a.md',
      [
        '---',
        '# frontmatter 注释不是标题',
        'title: test',
        '---',
        '# 正文标题',
        '```markdown',
        '~~~',
        '# 代码块内的假标题',
        '```',
        '## 真正的二级标题',
      ].join('\n'),
    )
    const r = readNote(ctxOf(sb), 'a.md', { outlineOnly: true })
    assert.deepEqual(r.outline, [
      { level: 1, text: '正文标题', line: 5 },
      { level: 2, text: '真正的二级标题', line: 10 },
    ])
  } finally {
    sb.cleanup()
  }
})

test('listNotes 支持 dir="."、拒绝保留目录、忽略悬空与循环软链', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'x')
    sb.write('sub/b.md', 'y')
    sb.write('.obsidian/secret.md', 'z')
    symlinkSync(join(sb.vault, 'missing.md'), join(sb.vault, 'dangling.md'))
    symlinkSync(sb.vault, join(sb.vault, 'loop-dir'))

    assert.deepEqual(
      listNotes(ctxOf(sb), { dir: '.' }).map((n) => n.path),
      ['a.md', 'sub/b.md'],
    )
    assert.throws(() => listNotes(ctxOf(sb), { dir: '.obsidian' }), VaultPathError)
    assert.throws(() => listNotes(ctxOf(sb), { dir: '.OBSIDIAN' }), VaultPathError)
    assert.throws(() => listNotes(ctxOf(sb), { dir: 'nope' }), VaultError)
  } finally {
    sb.cleanup()
  }
})

test('空串 etag 同样触发乐观锁校验，不会静默绕过', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '---\nv: 1\n---\nhello\n')
    assert.throws(
      () => replaceInNote(ctxOf(sb), 'a.md', { oldStr: 'hello', newStr: 'world', etag: '' }),
      /etag/,
    )
    assert.throws(
      () => replaceLines(ctxOf(sb), 'a.md', { startLine: 1, endLine: 1, newStr: 'x', etag: '' }),
      /etag/,
    )
    assert.throws(() => appendNote(ctxOf(sb), 'a.md', { content: 'more', etag: '' }), /etag/)
    assert.throws(
      () => setFrontmatterKey(ctxOf(sb), 'a.md', { key: 'v', value: 2, etag: '' }),
      /etag/,
    )
    assert.throws(() => replaceInNote(ctxOf(sb), 'a.md', { oldStr: '', newStr: 'x' }), VaultError)
  } finally {
    sb.cleanup()
  }
})

test('moveNote 正常移动、自动建父目录、目标存在或源缺失时拒绝', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '内容 A')
    sb.write('exists.md', '已存在')

    const moved = moveNote(ctxOf(sb), 'a', '新目录/子目录/b')
    assert.deepEqual(moved, { from: 'a.md', to: '新目录/子目录/b.md' })
    assert.equal(existsSync(join(sb.vault, 'a.md')), false)
    assert.equal(readFileSync(join(sb.vault, '新目录/子目录/b.md'), 'utf8'), '内容 A')

    assert.throws(() => moveNote(ctxOf(sb), '新目录/子目录/b.md', 'exists.md'), /目标已存在/)
    assert.equal(readFileSync(join(sb.vault, 'exists.md'), 'utf8'), '已存在')
    assert.throws(() => moveNote(ctxOf(sb), 'missing.md', 'c.md'), /笔记不存在/)
    assert.throws(() => moveNote(ctxOf(sb), 'exists.md', '../escape.md'), VaultPathError)
  } finally {
    sb.cleanup()
  }
})

test('deleteNote 返回相对 trashPath，readTrash 拒绝目录参数并跳过软链', () => {
  const sb = makeSandbox()
  try {
    sb.write('技术/a.md', '内容')
    const del = deleteNote(ctxOf(sb), '技术/a.md')
    assert.equal(del.trashPath, '技术/a.md')

    // 传入回收站子目录名应报 VaultError 而非 EISDIR
    assert.throws(() => readTrash(ctxOf(sb), '技术', { preview: true }), VaultError)

    // 回收站内存在悬空软链不拖垮 listTrash
    mkdirSync(join(sb.snapshots, 'trash'), { recursive: true })
    symlinkSync('/tmp/does-not-exist', join(sb.snapshots, 'trash', 'dangling.md'))
    assert.deepEqual(listTrash(ctxOf(sb)), ['技术/a.md'])
  } finally {
    sb.cleanup()
  }
})

test('vault 读写入口先校验原始路径，尾斜杠与 /. 不再绕过生成隐藏 .md 文件', () => {
  const sb = makeSandbox()
  try {
    assert.equal(normalizeNotePath('技术/'), '技术/')
    const ctx = ctxOf(sb)
    for (const bad of ['技术/', 'a/./', '技术/.']) {
      assert.throws(
        () => writeNote(ctx, bad, { content: 'x', mode: 'create' }),
        VaultPathError,
        bad,
      )
      assert.throws(() => appendNote(ctx, bad, { content: 'x' }), VaultPathError, bad)
      assert.throws(() => readNote(ctx, bad), VaultPathError, bad)
      assert.throws(() => deleteNote(ctx, bad), VaultPathError, bad)
    }
    assert.equal(existsSync(join(sb.vault, '技术/.md')), false)
  } finally {
    sb.cleanup()
  }
})

test('setFrontmatterKey 拒绝破坏 YAML 的非法键名，且不误覆盖带冒号前缀的其他键', () => {
  const sb = makeSandbox()
  try {
    const ctx = ctxOf(sb)
    sb.write('a.md', '---\nfoo:bar: 1\ntitle: 测试\n---\n正文\n')

    for (const badKey of ['a # b', '- foo', '[a]', '{a}', ' key', 'key ', '...', 'a\tb']) {
      assert.throws(
        () => setFrontmatterKey(ctx, 'a.md', { key: badKey, value: 'x' }),
        VaultError,
        JSON.stringify(badKey),
      )
    }

    setFrontmatterKey(ctx, 'a.md', { key: 'foo', value: 2 })
    const out = readFileSync(join(sb.vault, 'a.md'), 'utf8')
    assert.match(out, /^foo:bar: 1$/m, '原有键不应被误覆盖')
    assert.match(out, /^foo: 2$/m)
    const r = readNote(ctx, 'a.md')
    assert.equal(r.frontmatter?.foo, 2)
    assert.equal(r.frontmatter?.title, '测试')
  } finally {
    sb.cleanup()
  }
})

test('SnapshotStore 支持超长中文路径（超过 255B 文件名上限）的保存、列举、截断、清理与还原', () => {
  const sb = makeSandbox()
  try {
    const seg = '一二三四五六七八九十'.repeat(3) // 90 字节
    const longRel = `${seg}/${seg}/${seg}/超长中文笔记标题测试.md`
    assert.ok(Buffer.byteLength(longRel, 'utf8') > 255)

    const abs = sb.write(longRel, 'v0')
    const store = new SnapshotStore(sb.snapshots, sb.vault, 2)
    const id1 = store.save(abs, longRel)!
    writeFileSync(abs, 'v1')
    const id2 = store.save(abs, longRel)!
    writeFileSync(abs, 'v2')
    const id3 = store.save(abs, longRel)!
    store.trim(longRel)

    const listed = store.list()
    assert.equal(listed.length, 2)
    assert.deepEqual(
      listed.map((s) => s.path),
      [longRel, longRel],
    )
    assert.throws(() => store.record(id1))
    assert.ok(store.record(id2))
    assert.ok(store.record(id3))

    store.restore(id2)
    assert.equal(readFileSync(abs, 'utf8'), 'v1')

    const aged = backdateSnapshot(sb.snapshots, id2, 60)
    assert.deepEqual(store.prune(30, longRel), [aged])
  } finally {
    sb.cleanup()
  }
})

test('SnapshotStore 忽略快照目录内的有效符号链接，拒绝经软链读取或还原外部文件', () => {
  const sb = makeSandbox()
  try {
    const secret = join(sb.snapshots, 'external-secret.txt')
    writeFileSync(secret, 'TOP SECRET')
    const fakeId = '20261126T100000-aaaaaa--a.md'
    symlinkSync(secret, join(sb.snapshots, fakeId))

    const store = new SnapshotStore(sb.snapshots, sb.vault)
    assert.deepEqual(store.list(), [])
    assert.throws(() => store.restore(fakeId), /快照不存在/)
  } finally {
    sb.cleanup()
  }
})

test('readTrash 支持缺省 .md 路径归一化，超长预览回传 truncated 标记', () => {
  const sb = makeSandbox()
  try {
    const ctx = ctxOf(sb)
    const longText = '很'.repeat(2500)
    sb.write('技术/a.md', longText)
    deleteNote(ctx, '技术/a')

    const preview = readTrash(ctx, '技术/a', { preview: true })
    assert.equal(preview.path, '技术/a.md')
    assert.equal(preview.preview?.length, 2000)
    assert.equal(preview.truncated, true)
    assert.equal(preview.totalChars, 2500)

    const restored = readTrash(ctx, '技术/a', { preview: false })
    assert.deepEqual(restored, { path: '技术/a.md', restored: true })
    assert.equal(readFileSync(join(sb.vault, '技术/a.md'), 'utf8'), longText)
  } finally {
    sb.cleanup()
  }
})

test('outlineOf 不被行首内联三反引号吞掉标题，且保留 C# 等标题末尾 #', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', ['# 一级', '```inline``` 普通段落', '## C#', '### 闭合井号 ###'].join('\n'))
    const r = readNote(ctxOf(sb), 'a.md', { outlineOnly: true })
    assert.deepEqual(r.outline, [
      { level: 1, text: '一级', line: 1 },
      { level: 2, text: 'C#', line: 3 },
      { level: 3, text: '闭合井号', line: 4 },
    ])
  } finally {
    sb.cleanup()
  }
})

test('searchNotes 兼容 CRLF 行尾并拦截高风险 ReDoS 正则', async () => {
  const sb = makeSandbox()
  try {
    const ctx = ctxOf(sb)
    sb.write('crlf.md', 'hello world\r\n2026-11-26\r\n')
    const hits = await searchNotes(ctx, { query: 'world$', regex: true })
    assert.deepEqual(hits, [{ path: 'crlf.md', line: 1, text: 'hello world' }])

    const dateHits = await searchNotes(ctx, { query: '^\\d{4}-\\d{2}-\\d{2}$', regex: true })
    assert.equal(dateHits.length, 1)

    await assert.rejects(
      () => searchNotes(ctx, { query: '(a+)+$', regex: true, engine: 'js' }),
      VaultError,
    )
    await assert.rejects(
      () => searchNotes(ctx, { query: '(\\w+\\s*){2,}', regex: true, engine: 'js' }),
      VaultError,
    )
    await assert.rejects(
      () => searchNotes(ctx, { query: '(\\w|[a-z])+$', regex: true, engine: 'js' }),
      VaultError,
    )
    await assert.rejects(
      () => searchNotes(ctx, { query: '.*.*.*a', regex: true, engine: 'js' }),
      VaultError,
    )
  } finally {
    sb.cleanup()
  }
})

test('存在同名 .md 目录时抛 VaultError，replaceLines 拒绝非整数行号', () => {
  const sb = makeSandbox()
  try {
    const ctx = ctxOf(sb)
    mkdirSync(join(sb.vault, 'dirnote.md'), { recursive: true })
    assert.throws(() => readNote(ctx, 'dirnote.md'), VaultError)
    assert.throws(() => deleteNote(ctx, 'dirnote.md'), VaultError)
    assert.throws(() => moveNote(ctx, 'dirnote.md', 'moved.md'), VaultError)
    assert.throws(() => appendNote(ctx, 'dirnote.md', { content: 'x' }), VaultError)

    sb.write('ok.md', 'l1\nl2\n')
    assert.throws(
      () => replaceLines(ctx, 'ok.md', { startLine: Number.NaN, endLine: 1, newStr: 'x' }),
      VaultError,
    )
    assert.throws(
      () => replaceLines(ctx, 'ok.md', { startLine: 1.5, endLine: 2, newStr: 'x' }),
      VaultError,
    )
  } finally {
    sb.cleanup()
  }
})
