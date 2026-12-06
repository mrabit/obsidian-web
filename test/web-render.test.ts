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

test('renderMarkdown 把正文 #tag 渲染为可点击胶囊，跳过代码块/行内代码/标题/纯数字与 URL 锚点', () => {
  const md = [
    '# 标题里的 #在标题里',
    '',
    '正文 #homelab 与层级 #ops/nginx，以及中文 #项目/子项。',
    '',
    '行内代码 `#notatag` 不算，URL https://example.com/page#anchor 不算，数字 #123 不算。',
    '',
    '```bash',
    'echo "#alsonot"',
    '```',
  ].join('\n')

  const { html } = renderMarkdown(md, { notePaths: [], sanitize: testSanitize })
  assert.match(
    html,
    /<a class="tag-pill" href="\/\?tag=homelab"[^>]*data-tag="homelab"[^>]*>#homelab<\/a>/,
  )
  assert.match(html, /data-tag="ops\/nginx"/)
  assert.match(html, /data-tag="项目\/子项"/)
  // 与 Obsidian 一致：标题内的标签同样可点
  assert.match(html, /data-tag="在标题里"/)
  assert.doesNotMatch(html, /data-tag="notatag"/)
  assert.doesNotMatch(html, /data-tag="anchor"/)
  assert.doesNotMatch(html, /data-tag="123"/)
  assert.doesNotMatch(html, /data-tag="alsonot"/)
})

test('renderMarkdown 不会把 Markdown 链接与双链标签里的 # 误判为标签', () => {
  const md = '[锚点](#section) 与 [[笔记#标题]] 与 #真标签'
  const { html } = renderMarkdown(md, { notePaths: ['笔记.md'], sanitize: testSanitize })
  assert.equal((html.match(/data-tag=/g) ?? []).length, 1)
  assert.match(html, /data-tag="真标签"/)
})

test('renderMarkdown 不在链接文字、加粗/斜体/删除线里生成 tag（与 Obsidian 及后端扫描口径一致）', () => {
  const cases: Array<[string, string]> = [
    ['[#tag](https://example.com)', '链接文字'],
    ['**#tag**', '加粗'],
    ['*#tag*', '斜体'],
    ['~~#tag~~', '删除线'],
  ]
  for (const [md, label] of cases) {
    const { html } = renderMarkdown(md, { notePaths: [], sanitize: testSanitize })
    assert.doesNotMatch(html, /data-tag=/, `${label}内部的 #tag 不应变成可点标签`)
  }

  // 正常位置的标签仍然要渲染
  const { html } = renderMarkdown('正文 #tag 与 **加粗** 结尾', {
    notePaths: [],
    sanitize: testSanitize,
  })
  assert.match(html, /data-tag="tag"/)
  assert.match(html, /<strong>加粗<\/strong>/)
})

test('renderMarkdown 在列表项与表格单元格里同样不生成链接文字/强调内的 tag', () => {
  const cases: Array<[string, string]> = [
    ['- [#tag](https://example.com)', '列表项里的链接文字'],
    ['- **#tag**', '列表项里的加粗'],
    ['1. ~~#tag~~', '有序列表里的删除线'],
  ]
  for (const [md, label] of cases) {
    const { html } = renderMarkdown(md, { notePaths: [], sanitize: testSanitize })
    assert.doesNotMatch(html, /data-tag=/, `${label}不应变成可点标签`)
  }
})

test('renderMarkdown 强调语法内部的「空白后的 #tag」仍然可点（与后端一致）', () => {
  const { html } = renderMarkdown('**重点 #homelab**', { notePaths: [], sanitize: testSanitize })
  assert.match(html, /<strong>重点 <a class="tag-pill"[^>]*data-tag="homelab"/)
})

test('renderMarkdown 链接文字内的强调不会让 tag 跑出链接（forbid 不降级）', () => {
  const cases: Array<[string, string]> = [
    ['[**重点 #tag**](https://example.com)', '重点 #tag'],
    ['[*斜体 #tag*](https://example.com)', '斜体 #tag'],
    ['[~~删除 #tag~~](https://example.com)', '删除 #tag'],
    ['[**#tag**](https://example.com)', '#tag'],
  ]
  for (const [md, expectedText] of cases) {
    const { html } = renderMarkdown(md, { notePaths: [], sanitize: testSanitize })
    assert.doesNotMatch(html, /data-tag=/, `${md} 里的 tag 不应可点`)
    const dom = new JSDOM(`<div id="x">${html}</div>`)
    assert.equal(dom.window.document.querySelectorAll('#x a a').length, 0, `${md} 不应产生嵌套 <a>`)
    // 链接文字必须完整留在链接内
    const link = dom.window.document.querySelector('#x a')
    assert.ok(link, `${md} 应渲染出链接`)
    assert.equal(link.textContent, expectedText, '链接文字应完整')
  }
})

test('renderMarkdown 保留标签原文本的尾随斜杠（不静默吞掉用户写的字符）', () => {
  const { html } = renderMarkdown('正文 #ops/ 后面', { notePaths: [], sanitize: testSanitize })
  assert.match(html, /data-tag="ops"/)
  assert.match(html, />#ops\/</, '尾随 / 应原样保留在渲染文本里')
})
