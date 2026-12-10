import assert from 'node:assert/strict'
import { test } from 'node:test'
import createDOMPurify from 'dompurify'
import { JSDOM } from 'jsdom'
import {
  SANITIZE_CONFIG,
  createHtmlSanitizer,
  renderMarkdown,
  resolveWikiTarget,
  slugifyHeading,
  stripFrontmatter,
} from '../web/src/markdown.ts'
import { ancestorFolders, buildNoteTree, filterQuickSwitch } from '../web/src/tree.ts'

const { window: testWindow } = new JSDOM('<!doctype html><html><body></body></html>')
const purify = createDOMPurify(testWindow as unknown as Parameters<typeof createDOMPurify>[0])
assert.equal(purify.isSupported, true, 'DOMPurify 必须在测试 DOM 环境中真正生效')
const testSanitize = createHtmlSanitizer(purify)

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

test('renderMarkdown 把站内 markdown 相对链接转成站内导航，解析不到的 .md 标未解析', () => {
  const notePaths = ['dir/a.md', 'dir/b.md', 'other/c.md']
  const md = [
    '同目录 [B 笔记](b.md)，带锚点 [跳章](b.md#第二章)',
    '根相对 [C](/other/c.md) 与裸名 [C2](c.md)',
    '带 scheme 的 [外链](https://example.com/dir/b.md) 不动',
    '解析不到的 [D](missing.md)',
    '非 md 附件 [图](images/a.png) 保持原样',
  ].join('\n')

  const { html } = renderMarkdown(md, {
    notePaths,
    currentPath: 'dir/a.md',
    sanitize: testSanitize,
  })
  assert.match(html, /class="wikilink md-link"[^>]*data-note-path="dir\/b\.md"[^>]*>B 笔记<\/a>/)
  assert.match(html, /data-note-path="dir\/b\.md"[^>]*data-note-heading="第二章"[^>]*>跳章/)
  assert.match(html, /data-note-path="other\/c\.md"[^>]*>C<\/a>/)
  assert.match(html, /data-note-path="other\/c\.md"[^>]*>C2<\/a>/)
  // 站外 md 链接保持 target=_blank 外链，不当成站内导航
  assert.match(html, /href="https:\/\/example\.com\/dir\/b\.md"[^>]*target="_blank"/)
  assert.match(html, /class="wikilink is-unresolved"[^>]*title="[^"]*missing\.md"[^>]*>D<\/span>/)
  // 非 md 相对链接不被改写
  assert.match(html, /href="images\/a\.png"/)
})

test('renderMarkdown 把 vault 内相对图片改走 /api/asset，站外与 data: 图不受影响', () => {
  const md = [
    '![本地](images/a.png "说明")',
    '![根相对](/assets/b.jpg)',
    '![站外](https://cdn.example.com/c.png)',
    '![data](data:image/png;base64,AAAA)',
  ].join('\n')

  const { html } = renderMarkdown(md, {
    notePaths: [],
    currentPath: 'n.md',
    sanitize: testSanitize,
  })
  assert.match(html, /src="\/api\/asset\?path=images%2Fa\.png"[^>]*alt="本地"[^>]*title="说明"/)
  assert.match(html, /src="\/api\/asset\?path=assets%2Fb\.jpg"/)
  assert.match(html, /src="https:\/\/cdn\.example\.com\/c\.png"/)
  // data: 图整张丢弃，只留 alt 文本
  assert.doesNotMatch(html, /data:image/)
  assert.match(html, /data<\/p>/)
})

test('renderMarkdown 支持 ![[嵌入]]：图片走 /api/asset?name=，笔记转成可点链接且不再渲染多余的 !', () => {
  const notePaths = ['dir/a.md', '知识/架构.md', 'attachments/图示.png']
  const md = [
    '![[图示.png]]',
    '![[知识/架构#设计]]',
    '![[不存在的嵌入]]',
    '正文 [[知识/架构]] 双链不受影响',
  ].join('\n')

  const { html } = renderMarkdown(md, {
    notePaths,
    currentPath: 'dir/a.md',
    sanitize: testSanitize,
  })
  // 嵌入目标只有文件名：走 name 全库搜索；`!` 已被嵌入词法消费，不再残留
  assert.match(html, /class="embed-image"[^>]*src="\/api\/asset\?name=[^"]+"[^>]*alt="图示\.png"/)
  assert.doesNotMatch(html, /!class=/)
  assert.doesNotMatch(html, /&gt;!\[\[/)
  // 笔记嵌入：转成与双链同类的站内导航，带锚点
  assert.match(
    html,
    /class="wikilink wiki-embed"[^>]*data-note-path="知识\/架构\.md"[^>]*data-note-heading="设计"/,
  )
  // 未解析嵌入：整体一个未解析标记
  assert.match(
    html,
    /class="wikilink is-unresolved"[^>]*title="未找到: 不存在的嵌入">不存在的嵌入<\/span>/,
  )
  // 普通双链照常
  assert.match(html, /class="wikilink"[^>]*data-note-path="知识\/架构\.md"[^>]*>知识\/架构/)
})

test('renderMarkdown 解码标准 markdown 链接/图片的百分号编码，且正确处理协议相对 URL', () => {
  const notePaths = ['dir/3x-ui 代理配置.md']
  const md = [
    '[配置](3x-ui%20%E4%BB%A3%E7%90%86%E9%85%8D%E7%BD%AE.md)',
    '![截图](images/Pasted%20image%201.png)',
    '[外链](//example.com/a.md)',
    '![外图](//cdn.example.com/a.png)',
  ].join('\n')

  const { html } = renderMarkdown(md, {
    notePaths,
    currentPath: 'dir/index.md',
    sanitize: testSanitize,
  })
  assert.match(html, /class="wikilink md-link"[^>]*data-note-path="dir\/3x-ui 代理配置\.md"/)
  // 图片路径解码后再编码一次，不应产生 %2520
  assert.match(html, /src="\/api\/asset\?path=dir%2Fimages%2FPasted%20image%201\.png"/)
  assert.doesNotMatch(html, /%2520/)
  // 协议相对 URL 按外链/外图保留，不当站内路径或未找到笔记
  assert.match(html, /href="\/\/example\.com\/a\.md"[^>]*target="_blank"/)
  assert.match(html, /src="\/\/cdn\.example\.com\/a\.png"/)
})

test('renderMarkdown 归一化 ![[...]] 含斜杠的图片路径并拦截越界路径', () => {
  const md = [
    '![[/images/root.png]]',
    '![[./local.png]]',
    '![[../shared/pic.png]]',
    '![[../../escape.png]]',
  ].join('\n')

  const { html } = renderMarkdown(md, {
    notePaths: [],
    currentPath: 'docs/note.md',
    sanitize: testSanitize,
  })
  assert.match(html, /src="\/api\/asset\?path=images%2Froot\.png"/)
  assert.match(html, /src="\/api\/asset\?path=docs%2Flocal\.png"/)
  assert.match(html, /src="\/api\/asset\?path=shared%2Fpic\.png"/)
  assert.match(
    html,
    /class="wikilink is-unresolved"[^>]*title="无效图片路径: \.\.\/\.\.\/escape\.png"/,
  )
})

test('renderMarkdown 在 <code> 与链接内部不生成嵌套双链，保留可点击图片嵌入并拦截非 http 外图协议', () => {
  const notePaths = ['target.md']
  const md = [
    '<code>[[target]]</code> 和 <code>![[target]]</code>',
    '[外链 [[target]]](https://example.com)',
    '[外链 ![[target]]](https://example.com)',
    '[![[pic.png]]](https://example.com/view)',
    '![危险图](javascript:alert(1))',
    '![本地协议](file:///etc/passwd)',
  ].join('\n')

  const { html } = renderMarkdown(md, {
    notePaths,
    currentPath: 'a.md',
    sanitize: testSanitize,
  })
  const dom = new JSDOM(`<div id="x">${html}</div>`)
  assert.equal(dom.window.document.querySelectorAll('#x a a').length, 0, '不应产生嵌套 <a>')
  assert.equal(
    dom.window.document.querySelectorAll('#x code a.wikilink').length,
    0,
    '<code> 内不应渲染双链',
  )
  // 可点击图片嵌入允许出现在链接内
  const linkedImg = dom.window.document.querySelector('#x a[href="https://example.com/view"] img')
  assert.ok(linkedImg, '链接内的图片嵌入应保留为 <img>')
  // 非 http(s)/协议相对的 scheme 外图一律降级为纯文本 alt
  assert.doesNotMatch(html, /javascript:alert/)
  assert.doesNotMatch(html, /file:\/\/\//)
  assert.match(html, /危险图/)
  assert.match(html, /本地协议/)
})

test('createHtmlSanitizer 封堵原始 HTML 外链 Referer、data: 图片与交互表单，保留任务列表 checkbox', () => {
  const md = [
    '- [x] 已完成任务',
    '',
    '<a href="https://evil.example" target="_blank">原始外链</a>',
    '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="svg">',
    '<form action="https://phish.example"><input type="text" name="pwd"><textarea></textarea></form>',
  ].join('\n')

  const { html } = renderMarkdown(md, { notePaths: [], sanitize: testSanitize })
  const dom = new JSDOM(`<div id="x">${html}</div>`)
  const doc = dom.window.document

  const link = doc.querySelector<HTMLAnchorElement>('#x a[href="https://evil.example"]')
  assert.ok(link)
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer')

  const img = doc.querySelector<HTMLImageElement>('#x img')
  assert.equal(img?.getAttribute('src'), null, '原始 HTML data: 图片 src 必须被剥离')

  assert.equal(doc.querySelector('#x form'), null, '禁止渲染 <form>')
  assert.equal(doc.querySelector('#x textarea'), null, '禁止渲染 <textarea>')
  assert.equal(doc.querySelector('#x input[type="text"]'), null, '禁止渲染非 checkbox 输入框')

  const checkbox = doc.querySelector<HTMLInputElement>('#x input[type="checkbox"]')
  assert.ok(checkbox, 'GFM 任务列表 checkbox 必须保留')
  assert.equal(checkbox.hasAttribute('disabled'), true)
  assert.ok(SANITIZE_CONFIG.FORBID_TAGS.includes('form'))
})
