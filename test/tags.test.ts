import assert from 'node:assert/strict'
import { mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { buildTagIndex, collectNoteTags, expandTagPaths, resetTagIndexCache } from '../src/tags.ts'
import { makeSandbox } from './helpers.ts'

afterEach(() => {
  resetTagIndexCache()
})

function ctxOf(sb: ReturnType<typeof makeSandbox>) {
  return { root: sb.vault, snapshots: sb.snapshots }
}

test('collectNoteTags 合并 frontmatter 的 tags/tag 与正文 #tag，去重并保留层级', () => {
  const md = [
    '---',
    'tags:',
    '  - homelab',
    '  - "#ops/nginx"',
    'tag: network',
    '---',
    '',
    '# 标题',
    '',
    '正文 #homelab 与 #ops 以及末尾 #项目/子项',
    '同一篇里重复 #homelab 只算一次',
  ].join('\n')

  assert.deepEqual(collectNoteTags(md).sort(), [
    'homelab',
    'network',
    'ops',
    'ops/nginx',
    '项目/子项',
  ])
})

test('collectNoteTags 跳过代码块与行内代码里的 #，不把 #123 当 tag，大小写不敏感去重', () => {
  const md = [
    '行内 `#notatag` 不算',
    '',
    '```bash',
    'echo "#alsonot"',
    '#注释行',
    '```',
    '',
    '真正标签 #Homelab 与 #homelab',
    '数字 #123 不算，URL https://example.com/#anchor 不算',
  ].join('\n')

  assert.deepEqual(collectNoteTags(md).sort(), ['Homelab'])
})

test('collectNoteTags 对坏 YAML 降级：frontmatter 忽略但正文 tag 仍被收录', () => {
  const md = '---\ntags: [a, b\n---\n正文 #stillhere\n'
  assert.deepEqual(collectNoteTags(md), ['stillhere'])
})

test('buildTagIndex 汇总全库 tag 的篇数与路径，按篇数倒序、同数按字母序', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '---\ntags:\n  - homelab\n  - ops\n---\n正文 #ops\n')
    sb.write('sub/b.md', '---\ntags:\n  - homelab\n---\n')
    sb.write('c.md', '#homelab #zeta\n')

    const index = buildTagIndex(ctxOf(sb))
    const byTag = new Map(index.map((t) => [t.tag, t]))
    assert.equal(byTag.get('homelab')?.count, 3)
    assert.deepEqual(byTag.get('homelab')?.paths, ['a.md', 'c.md', 'sub/b.md'])
    assert.equal(byTag.get('ops')?.count, 1)
    assert.equal(byTag.get('zeta')?.count, 1)
    assert.deepEqual(
      index.map((t) => t.tag),
      ['homelab', 'ops', 'zeta'],
    )
  } finally {
    sb.cleanup()
  }
})

test('buildTagIndex 在盘上文件变化后刷新，不会返回过期缓存', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '#one\n')
    assert.deepEqual(
      buildTagIndex(ctxOf(sb)).map((t) => t.tag),
      ['one'],
    )

    sb.write('b.md', '#two\n')
    assert.deepEqual(
      buildTagIndex(ctxOf(sb)).map((t) => t.tag),
      ['one', 'two'],
    )

    sb.write('b.md', '#three\n')
    assert.deepEqual(
      buildTagIndex(ctxOf(sb)).map((t) => t.tag),
      ['one', 'three'],
    )
  } finally {
    sb.cleanup()
  }
})

test('expandTagPaths 按 Obsidian 语义把父标签展开到子标签，并与所选标签自身合并', () => {
  const entries = [
    { tag: 'ops', count: 1, paths: ['a.md'] },
    { tag: 'ops/nginx', count: 2, paths: ['b.md', 'c.md'] },
    { tag: 'ops/nginx/tls', count: 1, paths: ['d.md'] },
    { tag: 'opsx', count: 1, paths: ['e.md'] },
  ]

  assert.deepEqual(expandTagPaths(entries, 'ops'), ['a.md', 'b.md', 'c.md', 'd.md'])
  assert.deepEqual(expandTagPaths(entries, 'ops/nginx'), ['b.md', 'c.md', 'd.md'])
  assert.deepEqual(expandTagPaths(entries, 'ops/nginx/tls'), ['d.md'])
  assert.deepEqual(expandTagPaths(entries, 'missing'), [])
})

test('collectNoteTags 只认行首与空白边界：括号内的色值不算标签', () => {
  const md = [
    '- **强调色**：紫色 (#7c5cbf)',
    '括号里的 (#inparen) 不是标签',
    '但 #tag) 是标签',
    '链接 [x](https://example.com/a#frag) 里的锚点不是标签',
    '首个 #first 与 末尾 #last',
  ].join('\n')

  assert.deepEqual(collectNoteTags(md).sort(), ['first', 'last', 'tag'])
})

test('collectNoteTags 不把 frontmatter 里的注释与值当成正文标签', () => {
  const md = [
    '---',
    'tags: [real]',
    '#这是一行 YAML 注释',
    'title: "Issue #abc"',
    'color: #7c5cbf',
    '---',
    '',
    '正文 #body',
  ].join('\n')

  assert.deepEqual(collectNoteTags(md).sort(), ['body', 'real'])
})

test('collectNoteTags 的 frontmatter 键名大小写不敏感（Tags / TAG 都算）', () => {
  assert.deepEqual(collectNoteTags('---\nTags: [homelab]\n---\n').sort(), ['homelab'])
  assert.deepEqual(collectNoteTags('---\nTAG: solo\n---\n').sort(), ['solo'])
})

test('collectNoteTags 拒绝前导斜杠的 #/path，与前端渲染口径一致', () => {
  assert.deepEqual(collectNoteTags('路径 #/etc/nginx 与 #ok'), ['ok'])
})

test('collectNoteTags 的围栏代码块按 CommonMark 逐行配对（info string 含反引号不算围栏、未闭合延伸到 EOF）', () => {
  const fakeFence = [
    '正文 #before',
    '```foo```',
    '中间 #middle',
    '```js',
    '#inside',
    '```',
    '后面 #after',
  ].join('\n')
  assert.deepEqual(collectNoteTags(fakeFence).sort(), ['after', 'before', 'middle'])

  const unclosed = ['开头 #a', '```', '里面 #leaked'].join('\n')
  assert.deepEqual(collectNoteTags(unclosed), ['a'])
})

test('buildTagIndex 用内容哈希识别等字节等 mtime 的改写（不依赖文件系统时间精度）', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', '#todo\n')
    const { mtime } = statSync(abs)
    assert.deepEqual(
      buildTagIndex(ctxOf(sb)).map((t) => t.tag),
      ['todo'],
    )

    // 同长度改写，并把 mtime 复原成改动前的值
    sb.write('a.md', '#done\n')
    utimesSync(abs, mtime, mtime)
    assert.deepEqual(
      buildTagIndex(ctxOf(sb)).map((t) => t.tag),
      ['done'],
    )
  } finally {
    sb.cleanup()
  }
})

test('collectNoteTags 跳过引用块/Callout 内的围栏代码块', () => {
  const md = [
    '> ```bash',
    '> #notatag',
    '> ```',
    '',
    '> [!note] 标题',
    '> ```',
    '> #alsonot',
    '> ```',
    '',
    '正文 #real',
  ].join('\n')
  assert.deepEqual(collectNoteTags(md), ['real'])
})

test('collectNoteTags 正确处理多反引号行内代码（内含单个反引号）', () => {
  assert.deepEqual(collectNoteTags('``a `b` #notatag`` 与 #real'), ['real'])
  assert.deepEqual(collectNoteTags('````x ``` y #notatag```` 与 #real'), ['real'])
})

test('buildTagIndex 元数据未变时走快路径，不重复读文件内容', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '#one\n')
    sb.write('b.md', '#two\n')
    const first = buildTagIndex(ctxOf(sb)).map((t) => t.tag)
    assert.deepEqual(first, ['one', 'two'])

    // 第二次调用：文件完全没动，结果必须一致（走缓存）
    const second = buildTagIndex(ctxOf(sb)).map((t) => t.tag)
    assert.deepEqual(second, first)

    // 改一篇：只影响这一篇
    sb.write('a.md', '#three\n')
    assert.deepEqual(
      buildTagIndex(ctxOf(sb))
        .map((t) => t.tag)
        .sort(),
      ['three', 'two'],
    )
  } finally {
    sb.cleanup()
  }
})

test('collectNoteTags 的行内代码：内层更长反引号与跨行都不泄漏 #tag', () => {
  // 内层更长反引号：`` `a ``` #notatag` `` 不应把 notatag 暴露出来
  assert.deepEqual(collectNoteTags('`a ``` #notatag` 与 #real'), ['real'])
  // 同一段落内软换行后闭合
  assert.deepEqual(collectNoteTags('`code\n#notatag` 与 #real'), ['real'])
  // 空行结束段落，未闭合则当作普通文本（不吞掉后续）
  assert.deepEqual(collectNoteTags('`未闭合\n\n#real'), ['real'])
})

test('buildTagIndex 在 touch / 同内容重写后仍返回正确的标签', () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', '#one\n')
    assert.deepEqual(
      buildTagIndex(ctxOf(sb)).map((t) => t.tag),
      ['one'],
    )

    // 只改 mtime（内容、大小都不变）
    const { mtime } = statSync(abs)
    utimesSync(abs, mtime, new Date(mtime.getTime() + 5000))
    assert.deepEqual(
      buildTagIndex(ctxOf(sb)).map((t) => t.tag),
      ['one'],
    )

    // 同内容重写（inode 与 ctime 都会变，哈希不变）
    sb.write('a.md', '#one\n')
    assert.deepEqual(
      buildTagIndex(ctxOf(sb)).map((t) => t.tag),
      ['one'],
    )
  } finally {
    sb.cleanup()
  }
})

test('listNotesStat 供标签索引使用带 stat 的列表，而 listNotes 输出不暴露 ino/ctimeMs', async () => {
  const { listNotes, listNotesStat } = await import('../src/vault.ts')
  const sb = makeSandbox()
  try {
    sb.write('a.md', '#x\n')
    const plain = listNotes(ctxOf(sb))
    assert.deepEqual(Object.keys(plain[0]).sort(), ['bytes', 'mtime', 'path'])

    const withStat = listNotesStat(ctxOf(sb))
    assert.ok(typeof withStat[0].ino === 'number')
    assert.ok(typeof withStat[0].ctimeMs === 'number')
    assert.deepEqual(
      withStat.map((n) => ({ path: n.path, bytes: n.bytes, mtime: n.mtime })),
      plain.map((n) => ({ path: n.path, bytes: n.bytes, mtime: n.mtime })),
    )
  } finally {
    sb.cleanup()
  }
})

test('collectNoteTags 在引用块结束时关闭未闭合的围栏，不吞掉后续正文', () => {
  const md = ['> ```bash', '> echo hi', '', '正文 #real'].join('\n')
  assert.deepEqual(collectNoteTags(md), ['real'])

  // 引用块内正常闭合的围栏仍然整段跳过
  const closed = ['> ```', '> #notatag', '> ```', '', '正文 #real'].join('\n')
  assert.deepEqual(collectNoteTags(closed), ['real'])
})

test('collectNoteTags 不把 Markdown 链接文字里的 #tag 当标签（与前端渲染一致）', () => {
  assert.deepEqual(collectNoteTags('[**重点 #linktag**](https://example.com) 与 #real'), ['real'])
  assert.deepEqual(collectNoteTags('[foo #bar](https://e.com) 与 #real'), ['real'])
  assert.deepEqual(collectNoteTags('[文字](https://e.com/#frag) 与 #real'), ['real'])
  // 双链里的 # 是标题锚点，不是标签
  assert.deepEqual(collectNoteTags('[[笔记#标题]] 与 #real'), ['real'])
})

test('collectNoteTags 不把图片 alt 文字里的 #tag 当标签（与前端一致）', () => {
  assert.deepEqual(collectNoteTags('![alt #alttext](https://example.com/i.png) 与 #real'), ['real'])
})

test('buildTagIndex 覆盖超过 10000 篇的 vault（不能在 10000 处静默截断）', () => {
  const sb = makeSandbox()
  try {
    const dir = join(sb.vault, 'n')
    mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 10_001; i++) {
      writeFileSync(join(dir, `${String(i).padStart(5, '0')}.md`), '#t\n', 'utf8')
    }
    const index = buildTagIndex(ctxOf(sb))
    const entry = index.find((t) => t.tag === 't')
    assert.ok(entry, '应有 tag t')
    assert.equal(entry.count, 10_001, '全部笔记都必须被索引，不能停在 10000')
  } finally {
    resetTagIndexCache()
    sb.cleanup()
  }
})

test('buildTagIndex 默认排除归档，支持 includeArchived 且多 archiveDir 缓存隔离', () => {
  const sb = makeSandbox()
  try {
    sb.write('active.md', '#shared #only-active\n')
    sb.write('Archive/old.md', '#shared #only-archived\n')
    sb.write('归档/cn.md', '#cn-archived\n')

    const ctx = ctxOf(sb)
    const activeTags = buildTagIndex(ctx)
    assert.deepEqual(
      activeTags.map((t) => [t.tag, t.count]),
      [
        ['cn-archived', 1],
        ['only-active', 1],
        ['shared', 1],
      ],
    )

    const allTags = buildTagIndex(ctx, { includeArchived: true })
    assert.deepEqual(allTags.find((t) => t.tag === 'shared')?.paths, [
      'active.md',
      'Archive/old.md',
    ])
    assert.ok(allTags.some((t) => t.tag === 'only-archived'))

    // 同 vault 切到不同 archiveDir 不串派生缓存
    const cnCtx = { ...ctx, archiveDir: '归档' }
    const cnActiveTags = buildTagIndex(cnCtx)
    assert.equal(
      cnActiveTags.some((t) => t.tag === 'cn-archived'),
      false,
    )
    assert.equal(
      cnActiveTags.some((t) => t.tag === 'only-archived'),
      true,
    )
  } finally {
    resetTagIndexCache()
    sb.cleanup()
  }
})
