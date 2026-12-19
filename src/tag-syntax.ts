import type { Token, Tokens } from 'marked'
import { Marked, type TokenizerAndRendererExtension } from 'marked'

/**
 * 标签词法：前后端共用同一份实现，避免「后端正则扫描」与「前端 marked 渲染」
 * 两套规则各自演化、对同一篇 Markdown 得出不同标签集合。
 *
 * Obsidian 的行内标签规则（官方 help + 论坛 bug 报告 + obsidian-linter 口径）：
 * - 字符只允许字母、数字、下划线、连字符与 `/`（层级），且至少含一个非数字字符
 *   （`#1984` 不是标签，`#y1984` 是）；
 * - 标签前必须是行首或空白：`a#notag`、`(#tag)`、`**#tag**` 都不会被识别，`#tag)` 会。
 *
 * 边界无法只靠正则判定：marked 把 inline tokenizer 切在 `#` 处时看不到前一个字符，
 * 所以回溯同一行内已产出的 tokens 的末字符。
 */
const TAG_RE = /^#[\p{L}\p{N}_/-]+/u
const TAG_START_RE = /#(?=[\p{L}\p{N}_/-])/u

export interface SigilTagToken extends Tokens.Generic {
  type: 'tag'
  raw: string
  tag: string
}

/** 这些容器内部的 `#` 永远不是标签（链接文字里渲染可点标签会产生非法嵌套 <a>） */
const TAG_FORBIDDEN_IN_CONTAINERS = new Set(['link', 'image'])
/** 强调容器内只有紧贴定界符（位于容器首 token）的 `#` 才不是标签 */
const TAG_STRICT_IN_CONTAINERS = new Set(['strong', 'em', 'del'])

function isTagBoundaryBefore(tokens: Token[]): boolean {
  for (let i = tokens.length - 1; i >= 0; i--) {
    const raw = (tokens[i] as Tokens.Generic).raw
    if (typeof raw !== 'string' || raw === '') continue
    return /\s/.test(raw[raw.length - 1])
  }
  // 行内源起点
  return true
}

/** 规范化标签名：去掉尾部 `/`；前导 `/` 与纯数字不是标签 */
export function normalizeBodyTag(raw: string): string | null {
  const tag = raw.replace(/^#+/, '').replace(/\/+$/, '')
  if (!tag || tag.startsWith('/')) return null
  // 空层级段（`a//b`）不是合法标签，与 normalizeFrontmatterTag 同一口径
  if (tag.includes('//')) return null
  if (!/[^0-9]/.test(tag)) return null
  return tag
}

/**
 * 规范化「查询词」（URL 的 ?tag=、面板里选中项）：去首尾空白、去前导 #、再去 # 后的空白、
 * 去尾随 /，最后小写。三处（web.ts 回显、tags.ts 展开、TagPanel 匹配）共用同一份，
 * 否则 `?tag=%23%20ops` 这类输入会在某一层漏掉残留空白。
 */
export function normalizeTagQuery(raw: string | null | undefined): string {
  if (!raw) return ''
  let value = raw.trim()
  while (value.startsWith('#')) value = value.slice(1).trimStart()
  // 去尾随 / 之后可能又露出空格（`ops /`），再 trim 一次
  value = value.replace(/\/+$/, '').trimEnd()
  return value.toLowerCase()
}

/** Obsidian 标签允许的字符集：字母、数字、下划线、连字符与 `/`（层级） */
const TAG_CHARSET_RE = /^[\p{L}\p{N}_/-]+$/u

/**
 * 规范化 frontmatter 里的单个标签值：去掉前导 `#` 与尾部 `/`，再按 Obsidian 字符集校验。
 * 前后端共用，避免两侧各自 trim 一轮又不一致。返回 null 表示不是有效标签。
 *
 * 与正文 `#tag` 共用同一套字符集（`TAG_RE`），所以 `tags: ["foo bar"]`、`["a?b"]`
 * 这类含空格或标点的值不会进索引——否则会出现「标签面板里有、正文里不可能写出来」的幽灵标签。
 */
export function normalizeFrontmatterTag(raw: string): string | null {
  let value = raw.trim()
  while (value.startsWith('#')) value = value.slice(1).trimStart()
  // 前导 `/` 不是合法标签（`#/etc/nginx` 在 Obsidian 里不算）
  if (value.startsWith('/')) return null
  value = value.replace(/\/+$/, '').trimEnd()
  if (!value) return null
  if (!TAG_CHARSET_RE.test(value)) return null
  // 空层级段（`a//b`）不是合法标签
  if (value.includes('//')) return null
  // 纯数字不是标签
  if (!/[^0-9]/.test(value)) return null
  return value
}

/**
 * 拆分 frontmatter 的标签值：YAML 数组的元素原样返回（元素本身即完整标签，不二次拆分）；
 * 单个字符串按中/英文逗号分隔拆开。
 * Obsidian 1.4+ 推荐 YAML 数组写法，但旧笔记里 `tags: a, b` 仍大量存在，
 * 索引时把它们当成一个标签会得到 `"a, b"` 这种不可能写出来的名字。
 */
export function splitFrontmatterTagValue(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value]
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string' && typeof item !== 'number') continue
    const text = String(item)
    // 数组元素本身是一整个标签（可能含前导 #），只有裸字符串才按分隔符拆分
    const parts = typeof item === 'string' && !Array.isArray(value) ? text.split(/[,，]/) : [text]
    for (const part of parts) out.push(part)
  }
  return out
}

/** 解析 `[[...]]` / `![[...]]` 内部结构：目标 | 别名、目标 # 标题 */
function splitWikiInner(inner: string): {
  targetPart: string
  aliasPart: string
  target: string
  heading: string
  inner: string
} {
  const pipeIdx = inner.indexOf('|')
  const targetPart = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim()
  const aliasPart = pipeIdx === -1 ? '' : inner.slice(pipeIdx + 1).trim()
  const hashIdx = targetPart.indexOf('#')
  const target = (hashIdx === -1 ? targetPart : targetPart.slice(0, hashIdx)).trim()
  const heading = hashIdx === -1 ? '' : targetPart.slice(hashIdx + 1).trim()
  return { targetPart, aliasPart, target, heading, inner }
}

/**
 * 建 marked inline extension。必须返回普通对象字面量——marked 通过 `ext.name` 等字段
 * 直接识别扩展；把同类对象抽成带类型注解的导出后行为会变，所以统一走工厂函数。
 */
export function createTagExtension(
  renderTag?: (tag: string, raw: string) => string,
): TokenizerAndRendererExtension {
  return {
    name: 'tag',
    level: 'inline',
    start(src: string) {
      return TAG_START_RE.exec(src)?.index
    },
    tokenizer(
      this: { lexer?: { state?: { inLink?: boolean; inRawBlock?: boolean } } },
      src: string,
      tokens: Token[],
    ): SigilTagToken | undefined {
      // 行内 HTML 的 <a> 内部 / <code> <kbd> 等 raw block 内部不是标签：
      // marked 对这些片段只产出平级 html token，stripNestedTags 拦不住
      const state = this.lexer?.state
      if (state?.inLink || state?.inRawBlock) return undefined
      const m = TAG_RE.exec(src)
      if (!m) return undefined
      if (!isTagBoundaryBefore(tokens)) return undefined
      const tag = normalizeBodyTag(m[0])
      if (!tag) return undefined
      return { type: 'tag', raw: m[0], tag }
    },
    renderer(token: Token) {
      const { tag } = token as SigilTagToken
      const raw = String((token as Tokens.Generic).raw)
      if (renderTag) return renderTag(tag, raw)
      const encoded = encodeURIComponent(tag)
      const escaped = escapeHtmlAttr(tag)
      // 显示原始文本（含用户写的尾随 `/`），但链接与 data-tag 用规范化后的名字
      const shown = escapeHtmlAttr(raw)
      return (
        `<a class="tag-pill" href="/?tag=${encoded}" data-tag="${escaped}"` +
        ` title="查看所有含 #${escaped} 的笔记">${shown}</a>`
      )
    },
  }
}

/** 建一个挂好 tag 扩展的 marked 实例（后端扫标签/反链用） */
export function createTagMarked(): Marked {
  const marked = new Marked({ gfm: true, breaks: false })
  // 双链与嵌入的词法都要注册：`[[笔记 #tag]]`、`![[笔记 #tag]]` 内部不是标签，
  // 没有它后端会误索引；嵌入还让反链索引能拿到完整目标
  marked.use({
    extensions: [createWikiEmbedExtension(), createWikiLinkExtension(), createTagExtension()],
  })
  return marked
}

function escapeHtmlAttr(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 递归把不该成为标签的 tag token 还原成普通文本，并返回处理后的 token 树。
 *
 * 注意：marked 自身在 link token 内部就不产生 tag token（链接文字是 text token），
 * 这里的『forbid』是对该行为的显式兜底，防止 marked 将来改变行为时静默回归。
 */
export function stripNestedTags(
  tokens: Token[],
  mode: 'none' | 'strict' | 'forbid' = 'none',
): void {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as Tokens.Generic
    if (token.type === 'tag' && (mode === 'forbid' || (mode === 'strict' && i === 0))) {
      tokens[i] = { type: 'text', raw: token.raw, text: token.raw } as Token
      continue
    }
    const nextMode =
      mode === 'forbid'
        ? 'forbid'
        : TAG_FORBIDDEN_IN_CONTAINERS.has(token.type)
          ? 'forbid'
          : TAG_STRICT_IN_CONTAINERS.has(token.type)
            ? 'strict'
            : mode

    if (Array.isArray(token.tokens)) stripNestedTags(token.tokens as Token[], nextMode)
    // list：每个 listItem 的子 token
    if (Array.isArray(token.items)) {
      for (const item of token.items as Tokens.Generic[]) {
        if (Array.isArray(item.tokens)) stripNestedTags(item.tokens as Token[], mode)
      }
    }
    // table：header 与 rows 都是 TableCell
    if (Array.isArray(token.header)) {
      for (const cell of token.header as Tokens.Generic[]) {
        if (Array.isArray(cell.tokens)) stripNestedTags(cell.tokens as Token[], mode)
      }
    }
    if (Array.isArray(token.rows)) {
      for (const row of token.rows as Tokens.Generic[][]) {
        for (const cell of row) {
          if (Array.isArray(cell.tokens)) stripNestedTags(cell.tokens as Token[], mode)
        }
      }
    }
  }
}

/**
 * 统一遍历 marked token 树（含 list.items、table.header/rows 及嵌套 tokens）。
 * visit 返回 false 时跳过当前 token 的子容器递归，供标签与链接收集共用，防 marked 升级时遍历漂移。
 */
export function walkMarkedTokens(
  tokens: Token[],
  visit: (token: Tokens.Generic) => boolean | void,
): void {
  for (const token of tokens) {
    const generic = token as Tokens.Generic
    if (visit(generic) === false) continue
    if (Array.isArray(generic.tokens)) walkMarkedTokens(generic.tokens as Token[], visit)
    if (Array.isArray(generic.items)) {
      for (const item of generic.items as Tokens.Generic[]) {
        if (Array.isArray(item.tokens)) walkMarkedTokens(item.tokens as Token[], visit)
      }
    }
    if (Array.isArray(generic.header)) {
      for (const cell of generic.header as Tokens.Generic[]) {
        if (Array.isArray(cell.tokens)) walkMarkedTokens(cell.tokens as Token[], visit)
      }
    }
    if (Array.isArray(generic.rows)) {
      for (const row of generic.rows as Tokens.Generic[][]) {
        for (const cell of row) {
          if (Array.isArray(cell.tokens)) walkMarkedTokens(cell.tokens as Token[], visit)
        }
      }
    }
  }
}

/**
 * 收集 token 树里所有 tag token 的标签名（按小写去重，保留首次出现的写法）。
 * Obsidian 的行为就是「tag 大小写不敏感，显示用首次创建的写法」。
 */
export function collectTagsFromTokens(
  tokens: Token[],
  out: Map<string, string> = new Map(),
): Map<string, string> {
  walkMarkedTokens(tokens, (generic) => {
    if (generic.type === 'tag') {
      const tag = String(generic.tag)
      const key = tag.toLowerCase()
      if (!out.has(key)) out.set(key, tag)
    }
  })
  return out
}

/**
 * Obsidian 双链 `[[目标#标题|别名]]` 的共享词法。
 *
 * 双链内部的一切都不是标签——包括 `[[笔记 #tag]]` 这种空白后的 `#`。前端把它整体渲染成
 * 双链，后端若只挂 tag 扩展就会把里面的 `#tag` 当成正文标签，造成「标签面板有、正文点不到」。
 * 所以两端都必须注册这个扩展：前端带真实 renderer，后端挂不渲染的占位实现。
 */
export interface WikiLinkTokenLike extends Tokens.Generic {
  type: 'wikilink'
  raw: string
  target: string
  heading: string
  label: string
}

export type WikiLinkRenderer = (token: WikiLinkTokenLike) => string
export type WikiLinkTokenizer = (src: string) => WikiLinkTokenLike | undefined

/** 解析 `[[...]]` 的结构（不含渲染：渲染依赖前端已知的笔记路径集合） */
export function tokenizeWikiLink(src: string): WikiLinkTokenLike | undefined {
  const m = /^\[\[([^\]\r\n]+)\]\]/.exec(src)
  if (!m) return undefined
  const { targetPart, aliasPart, target, heading, inner } = splitWikiInner(m[1])
  const label = aliasPart || (target ? targetPart : heading || inner)
  return { type: 'wikilink', raw: m[0], target, heading, label }
}

/** 图片类扩展名：`![[a.png]]` 嵌入按附件渲染，其余嵌入目标按笔记链接处理（前后端共用口径） */
export const EMBED_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i

/** 建 wikilink inline extension；不传 render 时返回空串（后端只需要它的词法占位） */
export function createWikiLinkExtension(render?: WikiLinkRenderer): TokenizerAndRendererExtension {
  return {
    name: 'wikilink',
    level: 'inline',
    start(src: string) {
      const idx = src.indexOf('[[')
      return idx === -1 ? undefined : idx
    },
    tokenizer(
      this: { lexer?: { state?: { inLink?: boolean; inRawBlock?: boolean } } },
      src: string,
    ) {
      // 行内 HTML <code>/<kbd> 或链接内部不解析双链，防止误计反链和产生嵌套 <a>
      const state = this.lexer?.state
      if (state?.inLink || state?.inRawBlock) return undefined
      return tokenizeWikiLink(src)
    },
    renderer(token: Token) {
      return render ? render(token as WikiLinkTokenLike) : ''
    },
  }
}

/** Obsidian 嵌入 `![[目标#标题|别名]]` 的共享词法。图片嵌入与笔记嵌入的渲染都在前端，
 * 后端只需要它保证 `![[...]]` 整体是一个 token（内部不会被误判出标签，反链索引也能拿到目标）。 */
export interface WikiEmbedTokenLike extends Tokens.Generic {
  type: 'wikiembed'
  raw: string
  target: string
  heading: string
  label: string
}

export type WikiEmbedRenderer = (token: WikiEmbedTokenLike) => string

/** 解析 `![[...]]` 的结构；label 缺省用目标部分（嵌入的展示名与双链不同，不回退到标题） */
export function tokenizeWikiEmbed(src: string): WikiEmbedTokenLike | undefined {
  const m = /^!\[\[([^\]\r\n]+)\]\]/.exec(src)
  if (!m) return undefined
  const { targetPart, aliasPart, target, heading } = splitWikiInner(m[1])
  const label = aliasPart || targetPart
  return { type: 'wikiembed', raw: m[0], target, heading, label }
}

/** 建 wikiembed inline extension；不传 render 时返回空串（后端词法占位） */
export function createWikiEmbedExtension(
  render?: WikiEmbedRenderer,
): TokenizerAndRendererExtension {
  return {
    name: 'wikiembed',
    level: 'inline',
    start(src: string) {
      const idx = src.indexOf('![[')
      return idx === -1 ? undefined : idx
    },
    tokenizer(
      this: { lexer?: { state?: { inLink?: boolean; inRawBlock?: boolean } } },
      src: string,
    ) {
      const state = this.lexer?.state
      if (state?.inRawBlock) return undefined
      const token = tokenizeWikiEmbed(src)
      if (!token) return undefined
      // 链接内部放行可点击图片嵌入 `[![[a.png]]](https://...)`，拦截会渲染成 <a> 的笔记嵌入
      if (state?.inLink && !EMBED_IMAGE_EXT_RE.test(token.target.trim())) return undefined
      return token
    },
    renderer(token: Token) {
      return render ? render(token as WikiEmbedTokenLike) : ''
    },
  }
}
