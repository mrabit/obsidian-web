import assert from 'node:assert/strict'
import { test } from 'node:test'
import createDOMPurify from 'dompurify'
import { JSDOM } from 'jsdom'
import { collectNoteTags } from '../src/tags.ts'
import { SANITIZE_CONFIG, renderMarkdown } from '../web/src/markdown.ts'

/**
 * 前后端标签一致性契约测试。
 *
 * 后端索引（collectNoteTags → /api/tags）与前端渲染（renderMarkdown → data-tag）
 * 必须对同一份 Markdown 得出同样的标签集合，否则用户点正文里能点到的标签会进空清单，
 * 或者标签面板里出现正文中根本点不到的幽灵标签。
 *
 * 这条约束靠两处共享 src/tag-syntax.ts 的词法保证；本文件是防线：任何一侧再次
 * 引入特例分支都会在这里炸出来。
 */

const { window } = new JSDOM('<!doctype html><html><body></body></html>')
const purify = createDOMPurify(window as unknown as Parameters<typeof createDOMPurify>[0])
const sanitize = (html: string): string => purify.sanitize(html, SANITIZE_CONFIG)

function frontendTags(markdown: string): string[] {
  const { html } = renderMarkdown(markdown, { notePaths: ['笔记.md'], sanitize })
  return [
    ...new Set([...html.matchAll(/data-tag="([^"]*)"/g)].map((m) => m[1].toLowerCase())),
  ].sort()
}

function backendTags(markdown: string): string[] {
  return [...new Set(collectNoteTags(markdown).map((t) => t.toLowerCase()))].sort()
}

const CASES: Array<[string, string]> = [
  ['纯文本与多标签', '正文 #a 与 #b/c 以及 #d'],
  ['行尾与行首', '#first\n中间 #mid\n#last'],
  ['代码块', '```bash\necho "#no"\n```\n#yes'],
  ['引用块内围栏', '> ```\n> #no\n> ```\n\n#yes'],
  ['未闭合围栏', '#before\n```\n#no'],
  ['行内代码', '`#no` 与 #yes'],
  ['多反引号行内代码', '``a `b` #no`` 与 #yes'],
  ['链接文字', '[#no](https://example.com) 与 #yes'],
  ['链接后面紧贴', '[x](https://example.com)#no 与 #yes'],
  ['引用式链接', '[foo #no][ref] #yes\n\n[ref]: https://example.com'],
  ['链接定义', '[ref]: https://example.com "t #no"'],
  ['双链', '[[笔记]] 与 #yes'],
  ['双链锚点', '[[笔记#章节]] 与 #yes'],
  ['双链别名', '[[笔记|别名 #no]] 与 #yes'],
  ['双链内空白标签', '[[笔记 #no]] 与 #yes'],
  ['图片 alt', '![alt #no](https://example.com/i.png) 与 #yes'],
  ['嵌入双链', '![[图片.png]] 与 #yes'],
  ['加粗内贴定界符', '**#no** 与 #yes'],
  ['加粗内空白后', '**重点 #yes**'],
  ['斜体内贴定界符', '*#no* 与 #yes'],
  ['删除线内贴定界符', '~~#no~~ 与 #yes'],
  ['链接内加粗', '[**重点 #no**](https://example.com) 与 #yes'],
  ['表格单元格', '| a | b |\n| --- | --- |\n| #cell | #other |'],
  ['表格紧贴竖线', '| a |\n| --- |\n|#tight|'],
  ['引用块紧贴', '>#quoted'],
  ['嵌套引用', '> > #deep'],
  ['列表', '- #item\n- #另一项'],
  ['任务列表', '- [ ] #todo\n- [x] #done'],
  ['有序列表', '1. #one\n2. #two'],
  ['HTML 块', '<div>\n#no\n</div>\n\n#yes'],
  ['HTML 单行块', '<div>#no</div>'],
  ['HTML 注释', '<!-- #no -->\n\n#yes'],
  ['HTML 行内常规文本', '<b>x</b> #yes'],
  ['缩进代码块', '    #no\n#yes'],
  ['标题', '# 标题 #heading\n正文 #body'],
  ['setext 标题', '#setext\n===\n#yes'],
  ['水平线', '---\n#after-hr'],
  ['CRLF', '#crlf\r\n#yes\r\n'],
  ['BOM', '﻿#bom #yes'],
  ['数字标签无效', '#123 与 #y123'],
  ['前导斜杠', '#/etc/x 与 #yes'],
  ['括号内', '(#no) 与 #yes)'],
  ['中文标签', '中文 #标签/子项 与 #yes'],
  ['大小写', '#Homelab 与 #homelab'],
  ['软换行', '第一行\n#soft'],
  ['脚注', '文字[^1] #yes\n\n[^1]: 注释 #infoot'],
  ['嵌套强调', '***#triple*** 与 #yes'],
  ['HTML 实体', '&#35;no 与 #yes'],
  ['转义井号', '\\#no 与 #yes'],
  ['小标题后的正文', '## h2\n#body'],
  ['引用块内链接', '> [x #no](https://example.com) #yes'],
  ['引用块内行内代码', '> `#no` #yes'],
  ['列表内代码块', '- ```\n  #no\n  ```\n#yes'],
  ['表格内链接', '| [#no](https://example.com) |\n| --- |\n| #yes |'],
]

for (const [name, markdown] of CASES) {
  test(`前后端标签一致: ${name}`, () => {
    assert.deepEqual(
      frontendTags(markdown),
      backendTags(markdown),
      `同一份 Markdown 前后端标签集合必须一致\n输入: ${JSON.stringify(markdown)}`,
    )
  })
}

test('frontmatter 标签规范化前后端一致（含前导 # 与多余空白）', async () => {
  const { normalizeFrontmatterTag } = await import('../src/tag-syntax.ts')
  assert.equal(normalizeFrontmatterTag('homelab'), 'homelab')
  assert.equal(normalizeFrontmatterTag('#ops'), 'ops')
  assert.equal(normalizeFrontmatterTag('# ops'), 'ops')
  assert.equal(normalizeFrontmatterTag('  #  ops/nginx  '), 'ops/nginx')
  assert.equal(normalizeFrontmatterTag('ops/'), 'ops')
  assert.equal(normalizeFrontmatterTag('#'), null)
  assert.equal(normalizeFrontmatterTag('#   '), null)
  assert.equal(normalizeFrontmatterTag('# /etc'), null)
  assert.equal(normalizeFrontmatterTag('123'), null)
})

test('frontmatter 标签按 Obsidian 字符集校验，非法值不入索引', async () => {
  const { normalizeFrontmatterTag } = await import('../src/tag-syntax.ts')
  // 合法
  assert.equal(normalizeFrontmatterTag('homelab'), 'homelab')
  assert.equal(normalizeFrontmatterTag('ops/nginx'), 'ops/nginx')
  assert.equal(normalizeFrontmatterTag('中文标签'), '中文标签')
  assert.equal(normalizeFrontmatterTag('a_b-c'), 'a_b-c')
  // 非法：空格、标点、空层级
  assert.equal(normalizeFrontmatterTag('foo bar'), null)
  assert.equal(normalizeFrontmatterTag('a?b'), null)
  assert.equal(normalizeFrontmatterTag('a//b'), null)
  assert.equal(normalizeFrontmatterTag('a.b'), null)
})

test('frontmatter 的逗号分隔字符串被拆成多个标签', () => {
  assert.deepEqual(collectNoteTags('---\ntags: homelab, ops/nginx\n---\n').sort(), [
    'homelab',
    'ops/nginx',
  ])
  // 原子化 maintained：同时支持 # 前缀
  assert.deepEqual(collectNoteTags('---\ntags: "#a, #b"\n---\n').sort(), ['a', 'b'])
  // 非法片段被丢弃，合法部分保留
  assert.deepEqual(collectNoteTags('---\ntags: "ok, bad tag"\n---\n'), ['ok'])
})

test('frontmatter 逗号串在前后端都拆成多个可点标签', async () => {
  const md = '---\ntags: homelab, ops/nginx\n---\n\n# T\n'
  // 后端口径
  assert.deepEqual(collectNoteTags(md).sort(), ['homelab', 'ops/nginx'])
  // 前端应能渲染出两个胶囊（该测试只校验关键函数行为，DOM 由 web-tag-panel 覆盖）
  const { splitFrontmatterTagValue, normalizeFrontmatterTag } = await import('../src/tag-syntax.ts')
  const tags = splitFrontmatterTagValue('homelab, ops/nginx')
    .map((t) => normalizeFrontmatterTag(t))
    .filter((t): t is string => Boolean(t))
  assert.deepEqual(tags.sort(), ['homelab', 'ops/nginx'])
})

test('YAML 数组元素含逗号时前后端都当作一个非法标签（不拆、不索引）', async () => {
  const md = '---\ntags: ["a, b", ok]\n---\n'
  assert.deepEqual(collectNoteTags(md), ['ok'])
  // 前端数组分支必须与后端同口径：数组元素不再按逗号二次拆分
  const { splitFrontmatterTagValue, normalizeFrontmatterTag } = await import('../src/tag-syntax.ts')
  // 后端：整数组传入，元素不拆
  assert.deepEqual(
    splitFrontmatterTagValue(['a, b', 'ok']),
    ['a, b', 'ok'],
    '数组元素必须原样返回，不按逗号拆',
  )
  assert.equal(normalizeFrontmatterTag('a, b'), null)
})

test('正文 #a//b 不是合法标签（与 frontmatter 的 // 规则一致）', () => {
  assert.deepEqual(collectNoteTags('正文 #a//b 与 #real'), ['real'])
})

test('normalizeTagQuery 处理前导 # 后的残留空白', async () => {
  const { normalizeTagQuery } = await import('../src/tag-syntax.ts')
  assert.equal(normalizeTagQuery('# ops'), 'ops')
  assert.equal(normalizeTagQuery('#  ops/ '), 'ops')
  assert.equal(normalizeTagQuery('  OPS  '), 'ops')
  assert.equal(normalizeTagQuery('#'), '')
  assert.equal(normalizeTagQuery(null), '')
})

test('normalizeTagQuery 去掉尾随斜杠后不再残留空格', async () => {
  const { normalizeTagQuery } = await import('../src/tag-syntax.ts')
  assert.equal(normalizeTagQuery('ops /'), 'ops')
  assert.equal(normalizeTagQuery('ops//  '), 'ops')
  assert.equal(normalizeTagQuery('# ops/ '), 'ops')
})
