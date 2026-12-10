import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { findBacklinks, resetBacklinkCache } from '../src/backlinks.ts'
import { createNotePathIndex, resolveNoteHref, resolveWikiTarget } from '../src/note-links.ts'
import { makeSandbox } from './helpers.ts'

afterEach(() => {
  resetBacklinkCache()
})

test('反链索引覆盖双链、嵌入与站内 markdown 相对链接', () => {
  const sb = makeSandbox()
  try {
    sb.write('target.md', '# 目标\n')
    sb.write('sub/source.md', '参考 [[target]] 与 ![[target]]\n再看 [详情](../target.md)\n')
    sb.write('other.md', '不相关\n')

    const links = findBacklinks({ root: sb.vault, snapshots: sb.snapshots }, 'target.md')
    assert.deepEqual(
      links.map((l) => ({ path: l.path, kind: l.kind })),
      [
        { path: 'sub/source.md', kind: 'embed' },
        { path: 'sub/source.md', kind: 'md-link' },
        { path: 'sub/source.md', kind: 'wikilink' },
      ],
    )
  } finally {
    sb.cleanup()
  }
})

test('双链短名与大小写不敏感可命中，外链与锚点链接不算反链', () => {
  const sb = makeSandbox()
  try {
    sb.write('目录/Target Note.md', 'x\n')
    sb.write('a.md', '[[target note]]\n')
    sb.write('b.md', '[[TARGET NOTE]]\n')
    sb.write('c.md', '[web](https://example.com/Target%20Note.md)\n[本页](#anchor)\n')
    sb.write('d.md', '[越界](../../../etc/Target%20Note.md)\n')

    const links = findBacklinks({ root: sb.vault, snapshots: sb.snapshots }, '目录/Target Note.md')
    assert.deepEqual(
      links.map((l) => l.path),
      ['a.md', 'b.md'],
    )
  } finally {
    sb.cleanup()
  }
})

test('markdown 相对链接按当前笔记目录解析，裸文件名退回全库短名匹配', () => {
  const sb = makeSandbox()
  try {
    sb.write('target.md', 'x\n')
    sb.write('sub/rel.md', '[上级](../target.md)\n')
    sb.write('sub/deep/nested.md', '[更上级](../../target.md)\n')
    sb.write('sub/short.md', '[裸名](target.md)\n')

    const links = findBacklinks({ root: sb.vault, snapshots: sb.snapshots }, 'target.md')
    assert.deepEqual(links.map((l) => l.path).sort(), [
      'sub/deep/nested.md',
      'sub/rel.md',
      'sub/short.md',
    ])
  } finally {
    sb.cleanup()
  }
})

test('指向不存在笔记的链接不产生反链，查询路径本身不要求存在', () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', '[[不存在的目标]] 与 [x](nope.md)\n')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    assert.deepEqual(findBacklinks(ctx, '不存在的目标.md'), [])
    // 目标笔记已删除（或还没建）也能查引用影响面
    assert.deepEqual(findBacklinks(ctx, 'ghost.md'), [])
  } finally {
    sb.cleanup()
  }
})

test('笔记内容变化后反链索引按文件增量失效', () => {
  const sb = makeSandbox()
  try {
    sb.write('target.md', 'x\n')
    sb.write('a.md', '[[target]]\n')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    assert.equal(findBacklinks(ctx, 'target.md').length, 1)

    // 移除链接后反链应消失（缓存按内容哈希失效）
    sb.write('a.md', '链接已删除\n')
    assert.deepEqual(findBacklinks(ctx, 'target.md'), [])
  } finally {
    sb.cleanup()
  }
})

test('标准 markdown 链接含 URL 百分号编码（空格/中文）可计入反链，编码穿越与协议相对 URL 被排除', () => {
  const sb = makeSandbox()
  try {
    sb.write('notes/3x-ui 代理配置.md', '# 配置\n')
    sb.write(
      'notes/a.md',
      '[配置](3x-ui%20%E4%BB%A3%E7%90%86%E9%85%8D%E7%BD%AE.md)\n' +
        '[外站](//example.com/notes/3x-ui%20%E4%BB%A3%E7%90%86%E9%85%8D%E7%BD%AE.md)\n' +
        '[编码穿越](%2e%2e/%2e%2e/notes/3x-ui%20%E4%BB%A3%E7%90%86%E9%85%8D%E7%BD%AE.md)\n',
    )
    const links = findBacklinks(
      { root: sb.vault, snapshots: sb.snapshots },
      'notes/3x-ui 代理配置.md',
    )
    assert.deepEqual(links, [{ path: 'notes/a.md', kind: 'md-link' }])
  } finally {
    sb.cleanup()
  }
})

test('createNotePathIndex 与直接传路径数组解析口径一致（含短名字典序消歧）', () => {
  const paths = ['z/Dup.md', 'a/dup.md', 'sub/Exact Name.md']
  const index = createNotePathIndex(paths)
  assert.equal(resolveWikiTarget('dup', index), resolveWikiTarget('dup', paths))
  assert.equal(resolveWikiTarget('dup', index), 'a/dup.md')
  assert.equal(resolveWikiTarget('SUB/exact name', index), 'sub/Exact Name.md')
  assert.deepEqual(resolveNoteHref('Exact%20Name.md#节', 'sub/other.md', index), {
    path: 'sub/Exact Name.md',
    heading: '节',
  })
  assert.equal(resolveNoteHref('//example.com/dup.md', 'a/x.md', index), null)
})

test('图片 alt、行内 HTML <code> 与外链嵌套中的双链/嵌入不误计反链，且保留显式自引用', () => {
  const sb = makeSandbox()
  try {
    sb.write('target.md', '# 目标\n\n跳回 [[target#目标]]\n')
    sb.write(
      'noise.md',
      [
        '![see [[target]]](images/a.png)',
        '<code>[[target]]</code> 与 <code>![[target]]</code>',
        '[外链里的 [[target]]](https://example.com)',
        '[外链里的 ![[target]]](https://example.com)',
      ].join('\n'),
    )
    const links = findBacklinks({ root: sb.vault, snapshots: sb.snapshots }, 'target.md')
    assert.deepEqual(links, [{ path: 'target.md', kind: 'wikilink' }])
  } finally {
    sb.cleanup()
  }
})

test('前导斜杠双链 [[/foo/bar]] 与图谱口径一致，能正常命中对应笔记', () => {
  const sb = makeSandbox()
  try {
    sb.write('foo/bar.md', '# Bar\n')
    sb.write('src.md', '引用 [[/foo/bar]] 与 [[//foo/bar.md]]\n')
    assert.equal(resolveWikiTarget('/foo/bar', ['foo/bar.md']), 'foo/bar.md')
    const links = findBacklinks({ root: sb.vault, snapshots: sb.snapshots }, 'foo/bar.md')
    assert.deepEqual(links, [{ path: 'src.md', kind: 'wikilink' }])
  } finally {
    sb.cleanup()
  }
})

test('findBacklinks 默认排除归档来源，includeArchived=true 时同名短链仍活跃优先', () => {
  const sb = makeSandbox()
  try {
    sb.write('技术/规划.md', '# 活跃规划\n')
    sb.write('Archive/技术/规划.md', '# 归档规划\n')
    sb.write('活跃引用.md', '参考 [[规划]]\n')
    sb.write('Archive/旧引用.md', '历史参考 [[规划]] 与 [[Archive/技术/规划]]\n')

    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    // 默认仅活跃来源
    assert.deepEqual(findBacklinks(ctx, '技术/规划.md'), [
      { path: '活跃引用.md', kind: 'wikilink' },
    ])
    assert.deepEqual(findBacklinks(ctx, 'Archive/技术/规划.md'), [])

    // includeArchived=true：短名 [[规划]] 仍归属活跃笔记，完整路径归属归档笔记
    assert.deepEqual(findBacklinks(ctx, '技术/规划.md', { includeArchived: true }), [
      { path: 'Archive/旧引用.md', kind: 'wikilink' },
      { path: '活跃引用.md', kind: 'wikilink' },
    ])
    assert.deepEqual(findBacklinks(ctx, 'Archive/技术/规划.md', { includeArchived: true }), [
      { path: 'Archive/旧引用.md', kind: 'wikilink' },
    ])
  } finally {
    resetBacklinkCache()
    sb.cleanup()
  }
})
