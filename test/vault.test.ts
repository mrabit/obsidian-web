import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import {
  VaultError,
  appendNote,
  deleteNote,
  listNotes,
  listSnapshots,
  patchFrontmatter,
  pruneSnapshots,
  readNote,
  replaceInNote,
  replaceLines,
  setFrontmatterKey,
  writeNote,
} from '../src/vault.ts'
import { VaultPathError } from '../src/paths.ts'
import { createNotePathIndex, resolveWikiTarget } from '../src/note-links.ts'
import { readTrash } from '../src/trash.ts'
import { makeSandbox } from './helpers.ts'

function open(sb: ReturnType<typeof makeSandbox>) {
  return { root: sb.vault, snapshots: sb.snapshots }
}

test('readNote 返回内容、etag 和 frontmatter', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '---\ntitle: 标题\n---\n\n正文\n')
    const r = readNote(open(sb), 'a.md')
    assert.equal(r.content, '---\ntitle: 标题\n---\n\n正文\n')
    assert.equal(r.frontmatter?.title, '标题')
    assert.match(r.etag, /^[0-9a-f]{16,}$/)
    assert.equal(r.size, Buffer.byteLength(r.content, 'utf8'))
  } finally {
    sb.cleanup()
  }
})

test('readNote 在大文件上返回标题大纲，且不返回全文', () => {
  const sb = makeSandbox()
  try {
    const body = '# 一级\n\n## 二级\n\n' + 'x'.repeat(50_000) + '\n\n### 三级\n'
    sb.write('big.md', body)
    const r = readNote(open(sb), 'big.md', { outlineOnly: true })
    assert.equal(r.content, undefined)
    assert.deepEqual(
      r.outline.map((h) => [h.level, h.text]),
      [
        [1, '一级'],
        [2, '二级'],
        [3, '三级'],
      ],
    )
    assert.ok(r.outline[1].line > r.outline[0].line)
  } finally {
    sb.cleanup()
  }
})

test('replaceInNote 精确替换唯一命中', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '版本 v3.6.0\n其它\n')
    const r = replaceInNote(open(sb), 'a.md', { oldStr: 'v3.6.0', newStr: 'v3.11.0' })
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), '版本 v3.11.0\n其它\n')
    assert.equal(r.changedBytes, 1)
  } finally {
    sb.cleanup()
  }
})

test('replaceInNote 未命中时抛错且不改文件', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '原文\n')
    assert.throws(
      () => replaceInNote(open(sb), 'a.md', { oldStr: '不存在', newStr: 'x' }),
      VaultError,
    )
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), '原文\n')
  } finally {
    sb.cleanup()
  }
})

test('replaceInNote 多处命中默认抛错，不让调用方瞎猜', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'dup\ndup\n')
    assert.throws(
      () => replaceInNote(open(sb), 'a.md', { oldStr: 'dup', newStr: 'x' }),
      /命中 2 处/,
    )
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), 'dup\ndup\n')
  } finally {
    sb.cleanup()
  }
})

test('replaceInNote 显式 all=true 时替换全部命中', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'dup\ndup\n')
    replaceInNote(open(sb), 'a.md', { oldStr: 'dup', newStr: 'x', all: true })
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), 'x\nx\n')
  } finally {
    sb.cleanup()
  }
})

test('replaceInNote etag 不匹配时拒绝写入', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '原文\n')
    assert.throws(
      () =>
        replaceInNote(open(sb), 'a.md', {
          oldStr: '原文',
          newStr: '改后',
          etag: 'deadbeefdeadbeef',
        }),
      /etag/,
    )
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), '原文\n')
  } finally {
    sb.cleanup()
  }
})

test('replaceInNote 写入前留快照，可据此还原', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '原文\n')
    const r = replaceInNote(open(sb), 'a.md', { oldStr: '原文', newStr: '改后' })
    assert.ok(r.snapshotId)
  } finally {
    sb.cleanup()
  }
})

test('replaceLines 按行号区间替换并回显被删原文', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'l1\nl2\nl3\nl4\n')
    const r = replaceLines(open(sb), 'a.md', { startLine: 2, endLine: 3, newStr: 'NEW\n' })
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), 'l1\nNEW\nl4\n')
    assert.equal(r.removed, 'l2\nl3\n')
  } finally {
    sb.cleanup()
  }
})

test('replaceLines 行号越界时抛错', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'l1\nl2\n')
    assert.throws(
      () => replaceLines(open(sb), 'a.md', { startLine: 1, endLine: 99, newStr: 'x' }),
      VaultError,
    )
  } finally {
    sb.cleanup()
  }
})

test('appendNote 追加内容并保留原文件', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '上半')
    appendNote(open(sb), 'a.md', { content: '下半' })
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), '上半\n下半')
  } finally {
    sb.cleanup()
  }
})

test('writeNote 创建新文件不要求 etag', () => {
  const sb = makeSandbox()
  try {
    writeNote(open(sb), 'new.md', { content: '# 新文件\n', mode: 'create' })
    assert.equal(readFileSync(sb.vault + '/new.md', 'utf8'), '# 新文件\n')
  } finally {
    sb.cleanup()
  }
})

test('writeNote 覆盖已有文件必须带正确 etag', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '旧\n')
    assert.throws(() => writeNote(open(sb), 'a.md', { content: '新内容够长\n', mode: 'overwrite' }))
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), '旧\n')
  } finally {
    sb.cleanup()
  }
})

test('writeNote 覆盖缩小超过一半时拒绝，除非 allowShrink', () => {
  const sb = makeSandbox()
  try {
    const big = '# 标题\n\n' + '内容行\n'.repeat(200)
    sb.write('a.md', big)
    const etag = readNote(open(sb), 'a.md', { outlineOnly: true }).etag
    assert.throws(
      () =>
        writeNote(open(sb), 'a.md', {
          content: '# 标题\n',
          mode: 'overwrite',
          etag,
        }),
      /缩小/,
    )
    writeNote(open(sb), 'a.md', {
      content: '# 标题\n',
      mode: 'overwrite',
      etag,
      allowShrink: true,
    })
    assert.equal(readFileSync(sb.vault + '/a.md', 'utf8'), '# 标题\n')
  } finally {
    sb.cleanup()
  }
})

test('setFrontmatterKey 只改一个 key，不动正文', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '---\nversion: v3.6.0\ntags:\n  - x\n---\n\n正文不动\n')
    setFrontmatterKey(open(sb), 'a.md', { key: 'version', value: 'v3.11.0' })
    assert.equal(
      readFileSync(sb.vault + '/a.md', 'utf8'),
      '---\nversion: v3.11.0\ntags:\n  - x\n---\n\n正文不动\n',
    )
  } finally {
    sb.cleanup()
  }
})

test('deleteNote 移到回收站并让原文件消失', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('技术/a.md', '内容\n')
    deleteNote(open(sb), '技术/a.md')
    assert.equal(readFileSync(sb.snapshots + '/trash/技术/a.md', 'utf8'), '内容\n')
    assert.equal(existsSync(abs), false)
  } finally {
    sb.cleanup()
  }
})

test('listNotes 支持 glob 过滤并跳过隐藏目录', () => {
  const sb = makeSandbox()
  try {
    sb.write('技术/a.md', 'x')
    sb.write('技术/运维/b.md', 'x')
    sb.write('生活/c.md', 'x')
    sb.write('.obsidian/d.md', 'x')
    const all = listNotes(open(sb), {})
    assert.deepEqual(
      all.map((n) => n.path).sort(),
      ['生活/c.md', '技术/a.md', '技术/运维/b.md'].sort(),
    )
    const filtered = listNotes(open(sb), { glob: '技术/**/*.md' })
    assert.deepEqual(filtered.map((n) => n.path).sort(), ['技术/a.md', '技术/运维/b.md'].sort())
  } finally {
    sb.cleanup()
  }
})

test('readNote 绝不执行 ---js / ---javascript frontmatter 代码', () => {
  const sb = makeSandbox()
  try {
    const g = globalThis as Record<string, unknown>
    delete g.__OBSIDIAN_MCP_RCE_PROBE__
    sb.write(
      'clip.md',
      '---js\n(() => { globalThis.__OBSIDIAN_MCP_RCE_PROBE__ = true; return { a: 1 } })()\n---\n正文\n',
    )
    const r = readNote(open(sb), 'clip.md')
    assert.equal(g.__OBSIDIAN_MCP_RCE_PROBE__, undefined)
    assert.deepEqual(r.frontmatter, {})
    assert.match(r.content!, /正文/)
  } finally {
    sb.cleanup()
  }
})

test('readNote 支持按行区间分段读取，且 etag 与 frontmatter 保持一致', () => {
  const sb = makeSandbox()
  try {
    sb.write('big.md', '---\ntitle: 长文\n---\nl4\nl5\n')
    const full = readNote(open(sb), 'big.md')
    assert.equal(full.totalLines, 5)

    const slice = readNote(open(sb), 'big.md', { startLine: 4, endLine: 5 })
    assert.equal(slice.content, 'l4\nl5')
    assert.deepEqual(slice.lineRange, { start: 4, end: 5 })
    assert.equal(slice.totalLines, 5)
    assert.equal(slice.etag, full.etag)
    assert.equal(slice.size, full.size)
    assert.equal(slice.frontmatter?.title, '长文')

    // endLine 超出总行数时自动截断到末尾
    const tail = readNote(open(sb), 'big.md', { startLine: 4, endLine: 999 })
    assert.equal(tail.content, 'l4\nl5')
    assert.deepEqual(tail.lineRange, { start: 4, end: 5 })

    // 仅传越界 startLine（不传 endLine）应报「行号越界」而非「非法行号区间」
    assert.throws(() => readNote(open(sb), 'big.md', { startLine: 10 }), /行号越界/)
    assert.throws(() => readNote(open(sb), 'big.md', { startLine: 6, endLine: 7 }), /行号越界/)
    assert.throws(() => readNote(open(sb), 'big.md', { startLine: 4, endLine: 2 }), /非法行号区间/)

    // 分段读拿到的 etag 可以直接用于 replaceLines，且行数口径与 readNote 一致
    assert.throws(
      () => replaceLines(open(sb), 'big.md', { startLine: 6, endLine: 6, newStr: 'x' }),
      /文件共 5 行/,
    )
    replaceLines(open(sb), 'big.md', {
      startLine: 4,
      endLine: 5,
      newStr: 'L45\n',
      etag: slice.etag,
    })
    assert.equal(readFileSync(sb.vault + '/big.md', 'utf8'), '---\ntitle: 长文\n---\nL45\n')
  } finally {
    sb.cleanup()
  }
})

test('patchFrontmatter 支持批量增改与删除字段，并保留注释和日期格式', () => {
  const sb = makeSandbox()
  try {
    sb.write(
      'a.md',
      [
        '---',
        '# 保留这段注释',
        'date: 2026-11-26',
        'status: draft',
        'obsolete: old',
        '---',
        '正文不动',
        '',
      ].join('\n'),
    )
    patchFrontmatter(open(sb), 'a.md', {
      set: { status: 'published', version: 'v2' },
      remove: ['obsolete'],
    })
    const out = readFileSync(sb.vault + '/a.md', 'utf8')
    assert.match(out, /# 保留这段注释/)
    assert.match(out, /date: 2026-11-26/)
    assert.doesNotMatch(out, /obsolete/)
    const r = readNote(open(sb), 'a.md')
    assert.equal(r.frontmatter?.status, 'published')
    assert.equal(r.frontmatter?.version, 'v2')
    assert.equal('obsolete' in (r.frontmatter ?? {}), false)
    assert.match(out, /正文不动/)
  } finally {
    sb.cleanup()
  }
})

test('patchFrontmatter 遇到损坏的 YAML 报错并保持原文件不变', () => {
  const sb = makeSandbox()
  try {
    const broken = '---\ntags: [a, b\n---\n正文\n'
    sb.write('bad.md', broken)
    assert.throws(() => patchFrontmatter(open(sb), 'bad.md', { set: { status: 'ok' } }), VaultError)
    assert.equal(readFileSync(sb.vault + '/bad.md', 'utf8'), broken)
  } finally {
    sb.cleanup()
  }
})

test('patchFrontmatter 删光键保留注释不注入 {}、嵌套对象关键字加引号、兼容 BOM 并拒绝同键冲突', () => {
  const sb = makeSandbox()
  try {
    // 1. 纯注释 frontmatter 删除不存在的键不应注入 {} 或 null
    sb.write('comment-only.md', '---\n# 仅注释\n---\n正文\n')
    patchFrontmatter(open(sb), 'comment-only.md', { remove: ['nope'] })
    assert.equal(readFileSync(sb.vault + '/comment-only.md', 'utf8'), '---\n# 仅注释\n---\n正文\n')

    // 2. 删光最后一个键但保留尾部注释，不注入 {}
    sb.write('last-key.md', '---\na: 1\n# 尾部注释\n---\n正文\n')
    patchFrontmatter(open(sb), 'last-key.md', { remove: ['a'] })
    const afterRemove = readFileSync(sb.vault + '/last-key.md', 'utf8')
    assert.doesNotMatch(afterRemove, /\{\}/)
    assert.match(afterRemove, /# 尾部注释/)

    // 3. 嵌套对象中的 YAML 1.1 关键字与 --- 递归加双引号
    sb.write('nested.md', '---\ntitle: t\n---\n正文\n')
    patchFrontmatter(open(sb), 'nested.md', {
      set: { cfg: { flag: 'on', noStr: 'no', dash: '---' } },
    })
    const nestedRaw = readFileSync(sb.vault + '/nested.md', 'utf8')
    assert.match(nestedRaw, /flag: "on"/)
    assert.match(nestedRaw, /noStr: "no"/)
    assert.match(nestedRaw, /dash: "---"/)

    // 4. UTF-8 BOM 兼容：可正常读改 frontmatter 且 outline 不误判注释
    sb.write('bom.md', '\uFEFF---\n# 注释不是标题\ntitle: 带BOM\n---\n# 正文标题\n')
    const bomRead = readNote(open(sb), 'bom.md')
    assert.equal(bomRead.frontmatter?.title, '带BOM')
    assert.deepEqual(bomRead.outline, [{ level: 1, text: '正文标题', line: 5 }])
    patchFrontmatter(open(sb), 'bom.md', { set: { status: 'ok' } })
    const bomAfter = readFileSync(sb.vault + '/bom.md', 'utf8')
    assert.equal(bomAfter.startsWith('\uFEFF---\n'), true)
    assert.equal(readNote(open(sb), 'bom.md').frontmatter?.status, 'ok')

    // 5. 同时 set 和 remove 同一个键直接报错
    assert.throws(
      () => patchFrontmatter(open(sb), 'nested.md', { set: { title: 'x' }, remove: ['title'] }),
      /不能同时设置和删除/,
    )
  } finally {
    sb.cleanup()
  }
})

test('writeNote 拒绝 create 同名冲突与 overwrite 缺失文件，readTrash 拒绝覆盖已存在文件', () => {
  const sb = makeSandbox()
  try {
    const ctx = open(sb)
    sb.write('exist.md', 'old\n')
    assert.throws(
      () => writeNote(ctx, 'exist.md', { content: 'new\n', mode: 'create' }),
      (err: unknown) => err instanceof VaultError && /已存在/.test(err.message),
    )
    assert.throws(
      () => writeNote(ctx, 'missing.md', { content: 'new\n', mode: 'overwrite', etag: 'any' }),
      (err: unknown) => err instanceof VaultError && /不存在/.test(err.message),
    )

    // 删除进回收站后原位再建同名文件，还原必须报错拒绝覆盖
    deleteNote(ctx, 'exist.md')
    sb.write('exist.md', 'newer\n')
    assert.throws(
      () => readTrash(ctx, 'exist.md', { preview: false }),
      (err: unknown) => err instanceof VaultError && /已有同名文件/.test(err.message),
    )
  } finally {
    sb.cleanup()
  }
})

test('outlineOf 遵循 CommonMark 3 空格围栏上限，replaceLines 剥离 CRLF，patchFrontmatter 无改动不留冗余快照，快照查询校验路径', () => {
  const sb = makeSandbox()
  try {
    const ctx = open(sb)
    // 4 空格缩进的 ``` 是缩进代码块而非围栏起始，不能吞掉后续标题
    sb.write('indent.md', ['# H1', '    ```bash', '    echo hi', '## H2'].join('\n') + '\n')
    const r = readNote(ctx, 'indent.md')
    assert.deepEqual(r.outline, [
      { level: 1, text: 'H1', line: 1 },
      { level: 2, text: 'H2', line: 4 },
    ])

    // replaceLines 传入 CRLF 结尾时不残留孤立 \r
    sb.write('crlf.md', 'l1\nl2\nl3\n')
    replaceLines(ctx, 'crlf.md', { startLine: 2, endLine: 2, newStr: 'updated\r\n' })
    assert.equal(readFileSync(sb.vault + '/crlf.md', 'utf8'), 'l1\nupdated\nl3\n')

    // patchFrontmatter 实际无改动（删不存在键）不写冗余快照
    sb.write('noop.md', '---\ntitle: keep\n---\nbody\n')
    const noopRes = patchFrontmatter(ctx, 'noop.md', { remove: ['not_exists'] })
    assert.equal(noopRes.snapshotId, null)
    assert.equal(listSnapshots(ctx, 'noop.md').length, 0)

    // listSnapshots / pruneSnapshots 拒绝越界与尾斜杠路径
    assert.throws(() => listSnapshots(ctx, '../outside.md'), VaultPathError)
    assert.throws(() => pruneSnapshots(ctx, 7, 'dir/'), VaultPathError)
  } finally {
    sb.cleanup()
  }
})

test('createNotePathIndex 短名双链活跃优先、归档兜底，完整路径仍精确命中', () => {
  const paths = ['Archive/技术/规划.md', 'Archive/仅归档.md', '技术/规划.md', '其他/记录.md']
  const idx = createNotePathIndex(paths, { archiveDir: 'Archive' })
  assert.equal(resolveWikiTarget('规划', idx), '技术/规划.md')
  assert.equal(resolveWikiTarget('仅归档', idx), 'Archive/仅归档.md')
  assert.equal(resolveWikiTarget('Archive/技术/规划', idx), 'Archive/技术/规划.md')
  assert.equal(resolveWikiTarget('技术/规划', idx), '技术/规划.md')

  // 支持自定义中文归档目录
  const cnIdx = createNotePathIndex(['归档/日记.md', '生活/日记.md'], { archiveDir: '归档' })
  assert.equal(resolveWikiTarget('日记', cnIdx), '生活/日记.md')
  assert.equal(resolveWikiTarget('归档/日记', cnIdx), '归档/日记.md')
})

test('readNote 返回 archived 标记且 listNotes 正确过滤归档目录', () => {
  const sb = makeSandbox()
  try {
    const ctx = open(sb)
    sb.write('技术/活跃.md', '# 活跃\n内容\n')
    sb.write('Archive/技术/旧稿.md', '# 旧稿\n历史\n')
    sb.write('Archive/独立.md', '# 独立\n')

    // readNote 始终可读并准确标注 archived（含 outlineOnly 与分段读取）
    assert.equal(readNote(ctx, '技术/活跃.md').archived, false)
    assert.equal(readNote(ctx, 'Archive/技术/旧稿.md').archived, true)
    assert.equal(readNote(ctx, 'Archive/技术/旧稿.md', { outlineOnly: true }).archived, true)
    assert.equal(readNote(ctx, 'Archive/技术/旧稿.md', { startLine: 1, endLine: 1 }).archived, true)

    // 默认排除归档
    assert.deepEqual(
      listNotes(ctx).map((n) => n.path),
      ['技术/活跃.md'],
    )
    // includeArchived 包含全部
    assert.deepEqual(
      listNotes(ctx, { includeArchived: true }).map((n) => n.path),
      ['Archive/技术/旧稿.md', 'Archive/独立.md', '技术/活跃.md'],
    )
    // onlyArchived 只列归档
    assert.deepEqual(
      listNotes(ctx, { onlyArchived: true }).map((n) => n.path),
      ['Archive/技术/旧稿.md', 'Archive/独立.md'],
    )
    // 冲突参数拒绝
    assert.throws(() => listNotes(ctx, { onlyArchived: true, includeArchived: false }), VaultError)
    // 显式 dir 指向归档目录时，无论 includeArchived 省略或显式 false 均返回归档内容
    assert.deepEqual(
      listNotes(ctx, { dir: 'Archive' }).map((n) => n.path),
      ['Archive/技术/旧稿.md', 'Archive/独立.md'],
    )
    assert.deepEqual(
      listNotes(ctx, { dir: 'Archive/技术', includeArchived: false }).map((n) => n.path),
      ['Archive/技术/旧稿.md'],
    )

    // 支持自定义中文与嵌套归档目录
    sb.write('Meta/Archive/嵌套.md', '# 嵌套\n')
    sb.write('Meta/活跃.md', '# Meta 活跃\n')
    const nestedCtx = { ...ctx, archiveDir: 'Meta/Archive' }
    assert.equal(readNote(nestedCtx, 'Meta/Archive/嵌套.md').archived, true)
    assert.equal(readNote(nestedCtx, 'Meta/活跃.md').archived, false)
    assert.deepEqual(
      listNotes(nestedCtx, { dir: 'Meta' }).map((n) => n.path),
      ['Meta/活跃.md'],
    )
    assert.deepEqual(
      listNotes(nestedCtx, { onlyArchived: true }).map((n) => n.path),
      ['Meta/Archive/嵌套.md'],
    )
  } finally {
    sb.cleanup()
  }
})
