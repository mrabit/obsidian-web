import assert from 'node:assert/strict'
import { test } from 'node:test'
import createDOMPurify from 'dompurify'
import { JSDOM } from 'jsdom'
import {
  SANITIZE_CONFIG,
  renderMarkdown,
  resolveWikiTarget,
  slugifyHeading,
  stripFrontmatter,
} from '../web/src/markdown.ts'
import { ancestorFolders, buildNoteTree, filterQuickSwitch } from '../web/src/tree.ts'

const { window: testWindow } = new JSDOM('<!doctype html><html><body></body></html>')
const purify = createDOMPurify(testWindow as unknown as Parameters<typeof createDOMPurify>[0])
assert.equal(purify.isSupported, true, 'DOMPurify 必须在测试 DOM 环境中真正生效')
const testSanitize = (html: string): string => purify.sanitize(html, SANITIZE_CONFIG)

test('stripFrontmatter 剥离标准 YAML frontmatter 且不影响正文中的 --- 分割线', () => {
  const input = '---\ntitle: 测试\ntags:\n  - ops\n---\n\n# 标题\n\n---\n\n正文\n'
  const stripped = stripFrontmatter(input)
  assert.doesNotMatch(stripped, /title: 测试/)
  assert.match(stripped, /^# 标题/)
  assert.match(stripped, /\n---\n/)
})

test('renderMarkdown 解析 Obsidian 双链（完整路径、短名、别名、锚点、重名优先、未解析与特殊字符）', () => {
  const notePaths = ['a/index.md', 'b/index.md', '技术/nginx.md', '目录/笔记 + 100%.md']
  assert.equal(resolveWikiTarget('技术/nginx', notePaths), '技术/nginx.md')
  assert.equal(resolveWikiTarget('nginx', notePaths), '技术/nginx.md')
  assert.equal(resolveWikiTarget('b/index', notePaths), 'b/index.md')
  assert.equal(resolveWikiTarget('index', notePaths), 'a/index.md')
  assert.equal(resolveWikiTarget('目录/笔记 + 100%', notePaths), '目录/笔记 + 100%.md')
  assert.equal(resolveWikiTarget('不存在', notePaths), null)

  const md = [
    '见 [[技术/nginx]] 和 [[nginx|反代配置]]',
    '跳章节 [[nginx#反向 代理|看这里]]',
    '特殊路径 [[目录/笔记 + 100%]]',
    '未创建 [[不存在的笔记]]',
  ].join('\n\n')

  const { html } = renderMarkdown(md, { notePaths, sanitize: testSanitize })
  assert.match(html, /data-note-path="技术\/nginx\.md"[^>]*>技术\/nginx<\/a>/)
  assert.match(html, /data-note-path="技术\/nginx\.md"[^>]*>反代配置<\/a>/)
  assert.match(html, /data-note-heading="反向-代理"[^>]*>看这里<\/a>/)
  assert.match(html, /data-note-path="目录\/笔记 \+ 100%\.md"/)
  assert.match(html, /class="wikilink is-unresolved"[^>]*data-unresolved="true"/)
})

test('renderMarkdown 保护代码块中的 [[...]] 与 $VAR，支持高亮和复制按钮，不渲染数学公式', () => {
  const md = [
    '行内代码 `[[nginx]] $HOME` 与正文 $PATH 和 $USER',
    '',
    '```bash',
    'if [[ -f "$HOME/test" ]]; then',
    '  echo "$PATH"',
    'fi',
    '```',
  ].join('\n')

  const { html } = renderMarkdown(md, {
    notePaths: ['技术/nginx.md'],
    sanitize: testSanitize,
  })
  // 代码块和行内代码中的 [[...]] 不应转成 wikilink
  assert.doesNotMatch(html, /class="wikilink"/)
  // $HOME / $PATH 不触发 katex/math 渲染且文本保留
  assert.doesNotMatch(html, /katex|math/i)
  assert.match(html, /\$PATH/)
  assert.match(html, /\$HOME/)
  // 代码块包含高亮类、语言标与复制按钮
  assert.match(html, /class="hljs language-bash"/)
  assert.match(html, /data-copy-code="1"/)
})

test('renderMarkdown 解析 Obsidian Callout（含普通、折叠、展开及标题内特殊字符/行内代码/双链）', () => {
  const md = [
    '> [!warning] "prod" & staging',
    '> 第一行内容',
    '',
    '> [!note] 检查 `nginx` 与 [[技术/nginx]]',
    '> 正文内容',
    '',
    '> [!tip]- 默认折叠',
    '> 隐藏细节',
    '',
    '> [!info]+ 默认展开',
    '> 可见细节',
  ].join('\n')

  const { html } = renderMarkdown(md, {
    notePaths: ['技术/nginx.md'],
    sanitize: testSanitize,
  })
  assert.match(html, /<div class="callout" data-callout="warning">/)
  // 不能出现双重转义
  assert.doesNotMatch(html, /&amp;(?:quot|amp);/)
  assert.match(html, /"prod" &amp; staging/)
  // 标题中的行内代码与双链应保留在 callout-title 中
  assert.match(
    html,
    /<div class="callout-title">检查 <code>nginx<\/code> 与 <a[^>]*data-note-path="技术\/nginx\.md"[^>]*>技术\/nginx<\/a><\/div>/,
  )
  assert.match(html, /<details class="callout" data-callout="tip">/)
  assert.match(
    html,
    /<details class="callout" data-callout="info" open="">|<details class="callout" data-callout="info" open>/,
  )
})

test('renderMarkdown 标题 slug 一致性（含中文、标点、重复标题与后缀数字冲突）与 XSS 消毒、外链安全', () => {
  const used = new Map<string, number>()
  assert.equal(slugifyHeading('foo', used), 'foo')
  assert.equal(slugifyHeading('foo 1', used), 'foo-1')
  assert.equal(slugifyHeading('foo', used), 'foo-2')

  const md = [
    '## 配置',
    '## 配置',
    '### Nginx / 反代',
    '',
    '<script>alert(1)</script>',
    '',
    '<img src="x" onerror="alert(1)">',
    '',
    '[bad](javascript:alert(1))',
    '',
    '[ok](https://example.com)',
  ].join('\n')

  const { html, headings } = renderMarkdown(md, { notePaths: [], sanitize: testSanitize })
  assert.deepEqual(
    headings.map((h) => ({ level: h.level, id: h.id })),
    [
      { level: 2, id: '配置' },
      { level: 2, id: '配置-1' },
      { level: 3, id: 'nginx-反代' },
    ],
  )
  assert.match(html, /<h2 id="配置">/)
  assert.match(html, /<h2 id="配置-1">/)
  assert.match(html, /<h3 id="nginx-反代">/)
  // XSS 拦截
  assert.doesNotMatch(html, /<script/i)
  assert.doesNotMatch(html, /onerror/i)
  assert.doesNotMatch(html, /javascript:/i)
  // 外链安全属性
  assert.match(html, /href="https:\/\/example\.com"[^>]*target="_blank"/)
  assert.match(html, /rel="noopener noreferrer"/)
})

test('tree.ts 正确构建目录树（文件夹优先、自然排序、去 .md）、计算祖先路径与快搜排序', () => {
  const notes = [
    { path: 'z.md', bytes: 10, mtime: '2026-12-01T00:00:00.000Z' },
    { path: 'ops/2.md', bytes: 20, mtime: '2026-12-03T00:00:00.000Z' },
    { path: 'ops/10.md', bytes: 30, mtime: '2026-12-02T00:00:00.000Z' },
    { path: 'a.md', bytes: 40, mtime: '2026-12-04T00:00:00.000Z' },
  ]
  const tree = buildNoteTree(notes)
  assert.equal(tree[0].type, 'folder')
  assert.equal(tree[0].name, 'ops')
  if (tree[0].type === 'folder') {
    assert.deepEqual(
      tree[0].children.map((c) => (c.type === 'file' ? c.displayName : c.name)),
      ['2', '10'],
    )
  }
  assert.equal(tree[1].type, 'file')
  assert.equal(tree[1].type === 'file' ? tree[1].displayName : '', 'a')

  assert.deepEqual(ancestorFolders('a/b/c.md'), ['a', 'a/b'])
  assert.deepEqual(ancestorFolders('root.md'), [])

  // 空 query 按 mtime 倒序
  const recent = filterQuickSwitch(notes, '')
  assert.equal(recent[0].path, 'a.md')

  // 文件名匹配优先于目录名匹配
  const matched = filterQuickSwitch(
    [
      { path: 'nginx/overview.md', mtime: '2026-12-05T00:00:00.000Z' },
      { path: 'ops/nginx.md', mtime: '2026-12-01T00:00:00.000Z' },
    ],
    'nginx',
  )
  assert.equal(matched[0].path, 'ops/nginx.md')
})
