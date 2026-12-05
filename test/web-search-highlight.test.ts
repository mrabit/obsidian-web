import assert from 'node:assert/strict'
import { test } from 'node:test'
import createDOMPurify from 'dompurify'
import { JSDOM } from 'jsdom'
import { SANITIZE_CONFIG, renderMarkdown } from '../web/src/markdown.ts'
import {
  frontmatterEndLineOf,
  locateAndHighlightMatch,
  resolveFrontmatterHighlight,
} from '../web/src/searchHighlight.ts'

function setupRenderedDom(markdown: string) {
  const dom = new JSDOM('<!doctype html><html><body><div id="article"></div></body></html>')
  const doc = dom.window.document
  const purify = createDOMPurify(dom.window as unknown as Parameters<typeof createDOMPurify>[0])
  const { html } = renderMarkdown(markdown, {
    notePaths: ['技术/nginx.md'],
    sanitize: (raw) => purify.sanitize(raw, SANITIZE_CONFIG),
  })
  const articleEl = doc.getElementById('article') as HTMLElement
  articleEl.innerHTML = html
  return { doc, articleEl }
}

test('frontmatterEndLineOf 准确计算 YAML frontmatter 结束行号', () => {
  assert.equal(frontmatterEndLineOf('# no fm\nhello\n'), 0)
  assert.equal(frontmatterEndLineOf('---\ntitle: a\ntags:\n  - homelab\n---\n\n# body\n'), 5)
})

test('命中行位于 Frontmatter 时由 resolveFrontmatterHighlight 返回声明式高亮目标，不手改 React DOM', () => {
  const md = [
    '---',
    'description: homelab setup',
    'tags:',
    '  - homelab',
    'inline_arr: [alpha, beta]',
    '---',
    '',
    '# 标题',
    '',
    'config interface lan',
  ].join('\n')

  const fm1 = resolveFrontmatterHighlight({
    markdown: md,
    line: 4,
    snippet: '  - homelab',
    query: 'la',
  })
  assert.deepEqual(fm1, { key: 'tags', query: 'la', caseSensitive: false })

  const fm2 = resolveFrontmatterHighlight({
    markdown: md,
    line: 5,
    snippet: 'inline_arr: [alpha, beta]',
    query: 'alpha',
  })
  assert.deepEqual(fm2, { key: 'inline_arr', query: 'alpha', caseSensitive: false })

  // 正文行返回 null
  const fmBody = resolveFrontmatterHighlight({
    markdown: md,
    line: 10,
    snippet: 'config interface lan',
    query: 'la',
  })
  assert.equal(fmBody, null)
})

test('highlight.js 拆成多个 span 的代码行能精准命中对应行，不被文章开头的短查询词抢跑', () => {
  const md = [
    '# 开头',
    '',
    '这里有个 homelab 干扰词。',
    '',
    '```yaml',
    'lists:',
    '  - url: https://raw.githubusercontent.com/StevenBlack/hosts',
    '    name: Steven Black hosts',
    '```',
  ].join('\n')
  const { doc, articleEl } = setupRenderedDom(md)

  const res = locateAndHighlightMatch({
    doc,
    articleEl,
    target: {
      markdown: md,
      line: 7,
      snippet: '  - url: https://raw.githubusercontent.com/StevenBlack/hosts',
      query: 'la',
    },
  })
  assert.equal(res.matched, true)
  const mark = articleEl.querySelector('mark.search-hit-mark')
  assert.ok(mark)
  assert.equal(mark.textContent?.toLowerCase(), 'la')
  // 必须命中代码块内部，绝不是开头的 <p>homelab</p>
  assert.ok(mark.closest('pre'), '应定位到代码块内的 StevenBlack 行，而不是开头段落')
  assert.match(mark.parentElement?.textContent ?? '', /StevenBlack/)
})

test('Markdown 表格行（含 blockquote 内表格）能精准命中对应 <tr>，不被开头词抢跑', () => {
  const md = [
    '开头先出现 lan 接口说明。',
    '',
    '| 域名 | 协议 | 地址 | 传输 |',
    '| --- | --- | --- | --- |',
    '| example.net | http | 80 | tcp |',
    '| la.example.net | Xray | la.example.net:443 | ws |',
  ].join('\n')
  const { doc, articleEl } = setupRenderedDom(md)

  const res = locateAndHighlightMatch({
    doc,
    articleEl,
    target: {
      markdown: md,
      line: 6,
      snippet: '| la.example.net | Xray | la.example.net:443 | ws |',
      query: 'la',
    },
  })
  assert.equal(res.matched, true)
  const mark = articleEl.querySelector('mark.search-hit-mark')
  assert.ok(mark)
  const tr = mark.closest('tr')
  assert.ok(tr, '应命中表格行 <tr>')
  assert.match(tr.textContent ?? '', /la\.example\.net/)
})

test('同一文档存在多行完全相同文本时，按 line 行号精准定位到第 N 次出现', () => {
  const md = [
    '```text',
    "option interface 'lan'",
    'first block marker',
    "option interface 'lan'",
    'second block marker',
    '```',
  ].join('\n')
  const { doc, articleEl } = setupRenderedDom(md)

  // 点击第 4 行（第二次出现）
  const res = locateAndHighlightMatch({
    doc,
    articleEl,
    target: {
      markdown: md,
      line: 4,
      snippet: "option interface 'lan'",
      query: 'la',
    },
  })
  assert.equal(res.matched, true)
  const mark = articleEl.querySelector('mark.search-hit-mark')
  assert.ok(mark)
  // mark 前面的文本必须已经包含 first block marker（说明命中的是第二次出现而非第一次）
  const preText = articleEl.querySelector('pre')?.textContent ?? ''
  assert.ok(preText.includes('first block marker'))
  const beforeMark = mark.previousSibling?.textContent ?? ''
  assert.match(beforeMark, /first block marker/)
})

test('保留标识符中的下划线与通配符（如 COOKIE_SAMESITE=lax、JSON_FLAGS、network.lan.*）', () => {
  const md = [
    '开头干扰词 lan 接口。',
    '',
    '| 变量 | 说明 |',
    '| --- | --- |',
    '| `COOKIE_SAMESITE=lax` | 允许 302 携带 cookie |',
    '',
    '- **接口名 eth0**：仍用 `uci set network.lan.*` 和 `JSON_FLAGS`。',
  ].join('\n')
  const { doc, articleEl } = setupRenderedDom(md)

  const r1 = locateAndHighlightMatch({
    doc,
    articleEl,
    target: {
      markdown: md,
      line: 5,
      snippet: '| `COOKIE_SAMESITE=lax` | 允许 302 携带 cookie |',
      query: 'la',
    },
  })
  assert.equal(r1.matched, true)
  assert.ok(r1.element?.closest('tr')?.textContent?.includes('COOKIE_SAMESITE=lax'))

  const r2 = locateAndHighlightMatch({
    doc,
    articleEl,
    target: {
      markdown: md,
      line: 7,
      snippet: '- **接口名 eth0**：仍用 `uci set network.lan.*` 和 `JSON_FLAGS`。',
      query: 'la',
    },
  })
  assert.equal(r2.matched, true)
  assert.ok(r2.element?.closest('li')?.textContent?.includes('network.lan.*'))
})

test('命中默认折叠的 Callout 内文本时自动展开祖先 <details>', () => {
  const md = ['> [!tip]- 默认折叠', '> 这里有隐藏的 docker 关键词'].join('\n')
  const { doc, articleEl } = setupRenderedDom(md)

  const details = articleEl.querySelector('details.callout') as HTMLDetailsElement
  assert.equal(details.open, false)

  const res = locateAndHighlightMatch({
    doc,
    articleEl,
    target: {
      markdown: md,
      line: 2,
      snippet: '> 这里有隐藏的 docker 关键词',
      query: 'docker',
    },
  })
  assert.equal(res.matched, true)
  assert.equal(details.open, true, '命中折叠 Callout 内部时应自动展开 <details>')
})

test('caseSensitive=true 时跳过同行的不同大小写词，精准高亮匹配大小写的词', () => {
  const md = '先出现小写 docker，再出现大写 Docker 服务。\n'
  const { doc, articleEl } = setupRenderedDom(md)

  const res = locateAndHighlightMatch({
    doc,
    articleEl,
    target: {
      markdown: md,
      line: 1,
      snippet: '先出现小写 docker，再出现大写 Docker 服务。',
      query: 'Docker',
      caseSensitive: true,
    },
  })
  assert.equal(res.matched, true)
  const mark = articleEl.querySelector('mark.search-hit-mark')
  assert.equal(mark?.textContent, 'Docker')
})

test('嵌套列表不重复计数、代码块优先整行匹配（不被注释子串抢跑）、表格精确匹配列数与含 | 代码', () => {
  // 1. 嵌套列表：点第 2 处 dup 必须命中外层第 2 个 li
  const nestedMd = ['- parent', '  - dup item', '- dup item'].join('\n')
  const d1 = setupRenderedDom(nestedMd)
  const rNested = locateAndHighlightMatch({
    doc: d1.doc,
    articleEl: d1.articleEl,
    target: { markdown: nestedMd, line: 3, snippet: '- dup item', query: 'dup' },
  })
  assert.equal(rNested.matched, true)
  const topLis = [...d1.articleEl.querySelectorAll(':scope > ul > li')]
  assert.equal(rNested.element?.closest('li'), topLis[1], '嵌套列表应定位到第 2 个顶层 li')

  // 2. 代码块：第 2 行 `# port: 80` 不应抢跑第 4 行 `port: 80`
  const codeMd = ['```yaml', '# port: 80', 'host: 0.0.0.0', 'port: 80', '```'].join('\n')
  const d2 = setupRenderedDom(codeMd)
  const rCode = locateAndHighlightMatch({
    doc: d2.doc,
    articleEl: d2.articleEl,
    target: { markdown: codeMd, line: 4, snippet: 'port: 80', query: 'port' },
  })
  assert.equal(rCode.matched, true)
  const markCode = d2.articleEl.querySelector('mark.search-hit-mark')
  assert.ok(markCode)
  // 命中元素所在行前必须已出现 host: 0.0.0.0（说明在第 4 行而非第 2 行注释）
  const fullCodeText = d2.articleEl.querySelector('pre code')?.textContent ?? ''
  const range = d2.doc.createRange()
  range.setStart(d2.articleEl.querySelector('pre code')!, 0)
  range.setEndBefore(markCode)
  assert.ok(fullCodeText.includes('host: 0.0.0.0'))
  assert.ok(range.toString().includes('host: 0.0.0.0'), '应命中第 4 行而非第 2 行注释')

  // 3. 表格列数精确匹配与含 \| 行内代码（GFM 规范要求表格单元格内的 | 转义为 \|）
  const tableMd = [
    '| col1 | col2 | col3 |',
    '| --- | --- | --- |',
    '| foo | bar | baz |',
    '| foo | bar | `a\\|b` |',
    '',
    '| col1 | col2 |',
    '| --- | --- |',
    '| foo | bar |',
  ].join('\n')
  const d3 = setupRenderedDom(tableMd)
  const rTable = locateAndHighlightMatch({
    doc: d3.doc,
    articleEl: d3.articleEl,
    target: { markdown: tableMd, line: 4, snippet: '| foo | bar | `a\\|b` |', query: 'foo' },
  })
  assert.equal(rTable.matched, true)
  assert.match(rTable.element?.closest('tr')?.textContent ?? '', /a\|b/)

  const rTwoCol = locateAndHighlightMatch({
    doc: d3.doc,
    articleEl: d3.articleEl,
    target: { markdown: tableMd, line: 8, snippet: '| foo | bar |', query: 'foo' },
  })
  assert.equal(rTwoCol.matched, true)
  assert.equal(
    rTwoCol.element?.closest('tr')?.querySelectorAll('td').length,
    2,
    '2 列表格行不应被前面 3 列表格的超集行抢跑',
  )
})

test('区分大小写行消歧、非代码块子串不抢跑精确代码/列表行、尾端转义管道与 [[#heading]]', () => {
  // 1. 大小写不同但拼写相同的行（PORT: 80 vs port: 80）：点击第 3 行小写行不能错位到第 2 行大写行
  const caseMd = ['```yaml', 'PORT: 80', 'port: 80', '```'].join('\n')
  const d1 = setupRenderedDom(caseMd)
  const rCase = locateAndHighlightMatch({
    doc: d1.doc,
    articleEl: d1.articleEl,
    target: { markdown: caseMd, line: 3, snippet: 'port: 80', query: 'port', caseSensitive: true },
  })
  assert.equal(rCase.matched, true)
  assert.equal(rCase.element?.textContent, 'port')
  const rRange = d1.doc.createRange()
  rRange.setStart(d1.articleEl.querySelector('pre code')!, 0)
  rRange.setEndBefore(rCase.element!)
  assert.ok(
    rRange.toString().includes('PORT: 80'),
    '应命中第 3 行小写 port: 80 而非第 2 行 PORT: 80',
  )

  // 2. 表格大小写消歧：| A | Foo | 与 | A | foo |
  const caseTableMd = ['| K | V |', '| --- | --- |', '| A | Foo |', '| A | foo |'].join('\n')
  const dTableCase = setupRenderedDom(caseTableMd)
  const rTableCase = locateAndHighlightMatch({
    doc: dTableCase.doc,
    articleEl: dTableCase.articleEl,
    target: {
      markdown: caseTableMd,
      line: 4,
      snippet: '| A | foo |',
      query: 'foo',
      caseSensitive: true,
    },
  })
  assert.equal(rTableCase.matched, true)
  assert.equal(rTableCase.element?.textContent, 'foo')
  assert.ok(rTableCase.element?.closest('tr')?.textContent?.includes('foo'))

  // 3. 开头段落子串不抢跑后面的精确代码行与精确列表项
  const subVsExactMd = ['Remember to set port: 80 here.', '', '```yaml', 'port: 80', '```'].join(
    '\n',
  )
  const d2 = setupRenderedDom(subVsExactMd)
  const rSub = locateAndHighlightMatch({
    doc: d2.doc,
    articleEl: d2.articleEl,
    target: { markdown: subVsExactMd, line: 4, snippet: 'port: 80', query: 'port' },
  })
  assert.equal(rSub.matched, true)
  assert.ok(rSub.element?.closest('pre code'), '应命中代码块精确行，而非开头段落子串')

  // 4. 表格行无尾竖线但以转义 \| 结尾：保留第 2 列，不被前面超集行抢跑
  const escPipeMd = ['| K | V |', '| --- | --- |', '| foo | other |', '| foo | bar\\|'].join('\n')
  const d3 = setupRenderedDom(escPipeMd)
  const rEsc = locateAndHighlightMatch({
    doc: d3.doc,
    articleEl: d3.articleEl,
    target: { markdown: escPipeMd, line: 4, snippet: '| foo | bar\\|', query: 'foo' },
  })
  assert.equal(rEsc.matched, true)
  assert.match(rEsc.element?.closest('tr')?.textContent ?? '', /bar\|/)

  // 5. 同页锚点双链 [[#配置]] 剥离 # 后精确命中，不被开头段落同词抢跑
  const anchorMd = ['前置配置说明。', '', '## 配置', '', '- 详见 [[#配置]] 说明'].join('\n')
  const d4 = setupRenderedDom(anchorMd)
  const rAnchor = locateAndHighlightMatch({
    doc: d4.doc,
    articleEl: d4.articleEl,
    target: { markdown: anchorMd, line: 5, snippet: '- 详见 [[#配置]] 说明', query: '配置' },
  })
  assert.equal(rAnchor.matched, true)
  assert.ok(rAnchor.element?.closest('li'), '应命中列表中的 [[#配置]]，而非开头段落')
})

test('resolveFrontmatterHighlight 剥离带引号键名且跳过分隔线 ---', () => {
  const md = ['---', '"my-key": hello', "'sub:key': world", '---', '# Body'].join('\n')
  assert.deepEqual(
    resolveFrontmatterHighlight({
      markdown: md,
      line: 2,
      snippet: '"my-key": hello',
      query: 'hello',
    }),
    { key: 'my-key', query: 'hello', caseSensitive: false },
  )
  assert.deepEqual(
    resolveFrontmatterHighlight({
      markdown: md,
      line: 3,
      snippet: "'sub:key': world",
      query: 'world',
    }),
    { key: 'sub:key', query: 'world', caseSensitive: false },
  )
  assert.equal(
    resolveFrontmatterHighlight({ markdown: md, line: 1, snippet: '---', query: '---' }),
    null,
  )
  assert.equal(
    resolveFrontmatterHighlight({ markdown: md, line: 4, snippet: '---', query: '---' }),
    null,
  )
})
