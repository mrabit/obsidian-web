import DOMPurify from 'dompurify'
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import ini from 'highlight.js/lib/languages/ini'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import markdownLang from 'highlight.js/lib/languages/markdown'
import nginx from 'highlight.js/lib/languages/nginx'
import plaintext from 'highlight.js/lib/languages/plaintext'
import python from 'highlight.js/lib/languages/python'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'
import {
  createNotePathIndex,
  isExternalHref,
  resolveNoteHref,
  resolveVaultAssetPath,
  resolveWikiAssetPath,
  resolveWikiTarget,
  type NotePathIndex,
} from '../../src/note-links.ts'
import {
  EMBED_IMAGE_EXT_RE,
  createTagExtension,
  createWikiEmbedExtension,
  createWikiLinkExtension,
  stripNestedTags,
} from '../../src/tag-syntax.ts'
import { Marked, type RendererObject, type Token, type TokenizerAndRendererExtension } from 'marked'

// 旧导入位置兼容：resolveWikiTarget 已迁往共享的 src/note-links.ts（前后端反链口径一致）
export { resolveWikiTarget }

hljs.registerLanguage('bash', bash)
hljs.registerLanguage('sh', bash)
hljs.registerLanguage('shell', bash)
hljs.registerLanguage('zsh', bash)
hljs.registerLanguage('yaml', yaml)
hljs.registerLanguage('yml', yaml)
hljs.registerLanguage('nginx', nginx)
hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('js', javascript)
hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('ts', typescript)
hljs.registerLanguage('json', json)
hljs.registerLanguage('xml', xml)
hljs.registerLanguage('html', xml)
hljs.registerLanguage('css', css)
hljs.registerLanguage('python', python)
hljs.registerLanguage('py', python)
hljs.registerLanguage('sql', sql)
hljs.registerLanguage('ini', ini)
hljs.registerLanguage('toml', ini)
hljs.registerLanguage('conf', ini)
hljs.registerLanguage('uci', ini)
hljs.registerLanguage('dockerfile', dockerfile)
hljs.registerLanguage('docker', dockerfile)
hljs.registerLanguage('diff', diff)
hljs.registerLanguage('markdown', markdownLang)
hljs.registerLanguage('md', markdownLang)
hljs.registerLanguage('plaintext', plaintext)
hljs.registerLanguage('plain', plaintext)
hljs.registerLanguage('text', plaintext)

export interface RenderedHeading {
  level: number
  text: string
  id: string
}

export interface ShareRenderMode {
  token: string
}

export interface RenderNoteOptions {
  notePaths: string[]
  /** 可选预建路径索引：调用方用 useMemo 缓存后传入，避免每次切笔记重排全库路径 */
  noteIndex?: NotePathIndex
  currentPath?: string
  /** 访客单篇分享模式：双链/嵌入/标签降级为不可点击纯文本，图片改走 /share/<token>/asset */
  shareMode?: ShareRenderMode
  sanitize?: (html: string) => string
}

export interface RenderNoteOutput {
  html: string
  headings: RenderedHeading[]
}

const KNOWN_CALLOUT_TYPES = new Set([
  'note',
  'info',
  'tip',
  'hint',
  'important',
  'warning',
  'caution',
  'danger',
  'error',
  'bug',
  'example',
  'quote',
  'abstract',
  'summary',
  'todo',
  'success',
  'question',
])

export const SANITIZE_CONFIG = {
  FORBID_TAGS: ['form', 'textarea', 'select', 'option', 'fieldset', 'legend'],
  ADD_ATTR: [
    'target',
    'rel',
    'open',
    'data-note-path',
    'data-note-heading',
    'data-unresolved',
    'data-callout',
    'data-copy-code',
    'data-lang',
    'data-tag',
  ],
}

const UNSAFE_IMG_SCHEME_RE = /^(?:data|javascript|vbscript|file):/i
const EXTERNAL_IMG_URL_RE = /^(?:https?:)?\/\//i
const SHARE_STRIPPED_ATTRS = ['data-note-path', 'data-note-heading', 'data-unresolved', 'data-tag']
const SHARE_MEDIA_TAGS = new Set(['SOURCE', 'VIDEO', 'AUDIO'])
const SHARE_SVG_IMAGE_TAGS = new Set(['IMAGE', 'FEIMAGE'])

function isAllowedShareAssetUrl(url: string, sharePrefix: string): boolean {
  return EXTERNAL_IMG_URL_RE.test(url) || url.startsWith(sharePrefix)
}

function sanitizeShareUrlAttr(node: Element, attr: string, sharePrefix: string): void {
  const val = node.getAttribute(attr)?.trim() ?? ''
  if (val && !isAllowedShareAssetUrl(val, sharePrefix)) {
    node.removeAttribute(attr)
  }
}

type PurifyLike = {
  isSupported?: boolean
  sanitize: (html: string, config?: typeof SANITIZE_CONFIG) => string
  addHook: (name: 'afterSanitizeAttributes', cb: (node: Element) => void) => void
}

export interface SanitizerOptions {
  /** 同步回调返回当前生效的分享图片前缀（非空表示处于访客分享模式） */
  getShareAssetPrefix?: () => string | null
}

/**
 * 为指定 DOMPurify 实例安装安全加固钩子，补齐原始 HTML 的安全边界：
 * - 所有 target="_blank" 链接强制带 rel="noopener noreferrer"，避免泄露私有笔记路径 Referer；
 * - 拦截原始 HTML `<img src="data:...">` 等非网页协议；
 *   分享模式下对 img/source/video/audio/svg image 仅放行外链或当前 token 的 /share/<token>/asset? 并移除 srcset，
 *   同时移除原始 HTML `<a>` 上非 `#` 锚点且非外链的站内/相对 href；
 * - 分享模式下移除站内导航/标签数据属性；
 * - 仅允许 GFM 任务列表的只读 `<input type="checkbox" disabled>`，移除其他表单输入控件。
 */
export function createHtmlSanitizer(
  purify: PurifyLike,
  opts?: SanitizerOptions,
): (html: string) => string {
  purify.addHook('afterSanitizeAttributes', (node) => {
    const tag = node.tagName.toUpperCase()
    const sharePrefix = opts?.getShareAssetPrefix?.() ?? null
    if (sharePrefix) {
      for (const attr of SHARE_STRIPPED_ATTRS) {
        if (node.hasAttribute(attr)) node.removeAttribute(attr)
      }
      if (tag === 'A') {
        const href = node.getAttribute('href')?.trim() ?? ''
        if (href && !href.startsWith('#') && !isExternalHref(href)) {
          node.removeAttribute('href')
        }
      } else if (tag === 'IMG') {
        if (node.hasAttribute('srcset')) node.removeAttribute('srcset')
        sanitizeShareUrlAttr(node, 'src', sharePrefix)
      } else if (SHARE_MEDIA_TAGS.has(tag)) {
        if (node.hasAttribute('srcset')) node.removeAttribute('srcset')
        sanitizeShareUrlAttr(node, 'src', sharePrefix)
        if (tag === 'VIDEO') sanitizeShareUrlAttr(node, 'poster', sharePrefix)
      } else if (SHARE_SVG_IMAGE_TAGS.has(tag)) {
        sanitizeShareUrlAttr(node, 'href', sharePrefix)
        sanitizeShareUrlAttr(node, 'xlink:href', sharePrefix)
      }
    }
    if (tag === 'A' && node.getAttribute('target')?.toLowerCase() === '_blank') {
      node.setAttribute('rel', 'noopener noreferrer')
    } else if (!sharePrefix && tag === 'IMG') {
      const src = node.getAttribute('src')?.trim() ?? ''
      if (src && UNSAFE_IMG_SCHEME_RE.test(src)) {
        node.removeAttribute('src')
      }
    } else if (tag === 'INPUT') {
      if (node.getAttribute('type')?.toLowerCase() !== 'checkbox') {
        node.remove()
      } else {
        node.setAttribute('disabled', '')
      }
    }
  })
  return (html: string) => purify.sanitize(html, SANITIZE_CONFIG)
}

let activeShareAssetPrefix: string | null = null
let defaultSanitizerFn: ((html: string) => string) | null = null

function defaultSanitize(html: string, shareAssetPrefix?: string | null): string {
  const raw = DOMPurify as unknown as PurifyLike | ((w: Window) => PurifyLike)
  if (typeof (raw as PurifyLike).addHook !== 'function') {
    // Node/jsdom 测试环境：导入时无全局 window，DOMPurify 为工厂函数，按当前 window 动态实例化
    if (typeof window !== 'undefined' && typeof raw === 'function') {
      return createHtmlSanitizer(raw(window), {
        getShareAssetPrefix: () => shareAssetPrefix ?? null,
      })(html)
    }
  }
  if (!defaultSanitizerFn) {
    defaultSanitizerFn = createHtmlSanitizer(raw as PurifyLike, {
      getShareAssetPrefix: () => activeShareAssetPrefix,
    })
  }
  const prev = activeShareAssetPrefix
  activeShareAssetPrefix = shareAssetPrefix ?? null
  try {
    return defaultSanitizerFn(html)
  } finally {
    activeShareAssetPrefix = prev
  }
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function decodeBasicEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

function htmlToPlainText(html: string): string {
  return decodeBasicEntities(html.replace(/<[^>]+>/g, '')).trim()
}

/** 剥离文档开头的标准 YAML frontmatter（与服务端 extractFrontmatter 口径一致） */
export function stripFrontmatter(markdown: string): string {
  const body = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown
  const emptyMatch = /^---\r?\n---(?:\r?\n|$)/.exec(body)
  if (emptyMatch) return body.slice(emptyMatch[0].length).replace(/^(?:\r?\n)+/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)
  if (match) return body.slice(match[0].length).replace(/^(?:\r?\n)+/, '')
  return body
}

/** 将标题文本归一化为稳定且唯一的 HTML 锚点 ID，避免与显式含数字后缀的标题碰撞 */
export function slugifyHeading(text: string, used?: Map<string, number>): string {
  const base =
    text
      .trim()
      .toLowerCase()
      .replace(/[\s/\\:?#&+.,()[\]{}<>"'`~!@$%^*=|]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'section'
  if (!used) return base
  if (!used.has(base)) {
    used.set(base, 0)
    return base
  }
  let next = (used.get(base) ?? 0) + 1
  let candidate = `${base}-${next}`
  while (used.has(candidate)) {
    next += 1
    candidate = `${base}-${next}`
  }
  used.set(base, next)
  used.set(candidate, 0)
  return candidate
}

/** 附件直取地址：按 vault 相对路径 */
function assetPathUrl(path: string): string {
  return `/api/asset?path=${encodeURIComponent(path)}`
}

/** 附件名搜索地址：Obsidian `![[a.png]]` 不带路径时按文件名全库找 */
function assetNameUrl(name: string): string {
  return `/api/asset?name=${encodeURIComponent(name)}`
}

function shareAssetBase(token: string): string {
  return `/share/${encodeURIComponent(token)}/asset?`
}

function createWikiLinkExtensionForNote(
  noteIndex: NotePathIndex,
  currentPath?: string,
  shareMode?: ShareRenderMode,
): TokenizerAndRendererExtension {
  // 词法来自 src/tag-syntax.ts（后端共用同一份），这里只提供依赖笔记路径集合的渲染
  return createWikiLinkExtension((t) => {
    if (shareMode) {
      return `<span class="share-wikilink">${escapeHtml(t.label)}</span>`
    }
    const resolved = t.target ? resolveWikiTarget(t.target, noteIndex) : (currentPath ?? null)
    const headingSlug = t.heading ? slugifyHeading(t.heading) : ''
    if (!resolved) {
      return `<span class="wikilink is-unresolved" data-unresolved="true" title="未找到笔记: ${escapeHtml(t.target)}">${escapeHtml(t.label)}</span>`
    }
    const href = `/?note=${encodeURIComponent(resolved)}${headingSlug ? `#${encodeURIComponent(headingSlug)}` : ''}`
    const headingAttr = headingSlug ? ` data-note-heading="${escapeHtml(headingSlug)}"` : ''
    return `<a class="wikilink" href="${escapeHtml(href)}" data-note-path="${escapeHtml(resolved)}"${headingAttr}>${escapeHtml(t.label)}</a>`
  })
}

/** `![[...]]` 嵌入：图片类目标走 /api/asset（分享模式走 /share/<token>/asset），笔记类目标渲染成可点链接或纯文本 */
function createWikiEmbedExtensionForNote(
  noteIndex: NotePathIndex,
  currentPath?: string,
  shareMode?: ShareRenderMode,
): TokenizerAndRendererExtension {
  return createWikiEmbedExtension((t) => {
    const target = t.target.trim().replace(/\\/g, '/')
    if (EMBED_IMAGE_EXT_RE.test(target)) {
      if (shareMode) {
        const base = shareAssetBase(shareMode.token)
        const src = !target.includes('/')
          ? `${base}name=${encodeURIComponent(target)}`
          : `${base}kind=wiki&path=${encodeURIComponent(target)}`
        return `<img class="embed-image" src="${escapeHtml(src)}" alt="${escapeHtml(t.label)}" loading="lazy">`
      }
      if (!target.includes('/')) {
        return `<img class="embed-image" src="${escapeHtml(assetNameUrl(target))}" alt="${escapeHtml(t.label)}" loading="lazy">`
      }
      const normalized = resolveWikiAssetPath(target, currentPath)
      if (!normalized) {
        return `<span class="wikilink is-unresolved" data-unresolved="true" title="无效图片路径: ${escapeHtml(target)}">${escapeHtml(t.label)}</span>`
      }
      return `<img class="embed-image" src="${escapeHtml(assetPathUrl(normalized))}" alt="${escapeHtml(t.label)}" loading="lazy">`
    }
    if (shareMode) {
      return `<span class="share-wikilink">${escapeHtml(t.label)}</span>`
    }
    // `![[#标题]]` 嵌入当前笔记的章节：目标退化为当前路径
    const resolved = target ? resolveWikiTarget(target, noteIndex) : (currentPath ?? null)
    const headingSlug = t.heading ? slugifyHeading(t.heading) : ''
    if (!resolved) {
      return `<span class="wikilink is-unresolved" data-unresolved="true" title="未找到: ${escapeHtml(target || t.heading)}">${escapeHtml(t.label)}</span>`
    }
    const href = `/?note=${encodeURIComponent(resolved)}${headingSlug ? `#${encodeURIComponent(headingSlug)}` : ''}`
    const headingAttr = headingSlug ? ` data-note-heading="${escapeHtml(headingSlug)}"` : ''
    return `<a class="wikilink wiki-embed" href="${escapeHtml(href)}" data-note-path="${escapeHtml(resolved)}"${headingAttr} title="嵌入: ${escapeHtml(resolved)}">${escapeHtml(t.label)}</a>`
  })
}

function renderCalloutBlockquote(innerHtml: string): string | null {
  const m = /^<p>\[!([a-zA-Z0-9_-]+)\]([+-])?([\s\S]*?)<\/p>([\s\S]*)$/.exec(innerHtml.trim())
  if (!m) return null
  const rawType = m[1].toLowerCase()
  const calloutType = KNOWN_CALLOUT_TYPES.has(rawType) ? rawType : 'note'
  const fold = m[2] ?? ''
  const firstParaTail = m[3] ?? ''
  const restHtml = (m[4] ?? '').trim()

  // 按第一段的首个换行或 <br> 拆分自定义标题与首段正文；标题已由 marked 完成 HTML 转义与行内渲染，不二次 escapeHtml
  const lineBreakMatch = /(?:<br\s*\/?>|\r?\n)/.exec(firstParaTail)
  const rawTitleHtml = (
    lineBreakMatch ? firstParaTail.slice(0, lineBreakMatch.index) : firstParaTail
  ).trim()
  const firstParaRest = (
    lineBreakMatch ? firstParaTail.slice(lineBreakMatch.index + lineBreakMatch[0].length) : ''
  ).trim()

  const titleHtml = rawTitleHtml || escapeHtml(rawType.charAt(0).toUpperCase() + rawType.slice(1))
  const bodyParts: string[] = []
  if (firstParaRest) bodyParts.push(`<p>${firstParaRest}</p>`)
  if (restHtml) bodyParts.push(restHtml)
  const bodyHtml = bodyParts.join('\n')

  if (fold === '-' || fold === '+') {
    const openAttr = fold === '+' ? ' open' : ''
    return (
      `<details class="callout" data-callout="${escapeHtml(calloutType)}"${openAttr}>` +
      `<summary class="callout-title">${titleHtml}</summary>` +
      `<div class="callout-body">${bodyHtml}</div>` +
      `</details>\n`
    )
  }
  return (
    `<div class="callout" data-callout="${escapeHtml(calloutType)}">` +
    `<div class="callout-title">${titleHtml}</div>` +
    `<div class="callout-body">${bodyHtml}</div>` +
    `</div>\n`
  )
}

/**
 * 将 Markdown 渲染为安全 HTML 与对应标题大纲：
 * - 剥离 frontmatter；
 * - 解析 GFM、Obsidian 双链、Obsidian Callout 与按需代码高亮；
 * - 刻意不解析 $...$ 数学公式；
 * - 全量经过 DOMPurify 消毒。
 */
export function renderMarkdown(markdown: string, opts: RenderNoteOptions): RenderNoteOutput {
  const body = stripFrontmatter(markdown)
  const headings: RenderedHeading[] = []
  const usedSlugs = new Map<string, number>()
  const noteIndex = opts.noteIndex ?? createNotePathIndex(opts.notePaths)

  const renderer: RendererObject = {
    heading({ tokens, depth }) {
      const inner = this.parser.parseInline(tokens)
      const plain = htmlToPlainText(inner)
      const id = slugifyHeading(plain, usedSlugs)
      headings.push({ level: depth, text: plain, id })
      return `<h${depth} id="${escapeHtml(id)}">${inner}</h${depth}>\n`
    },
    code({ text, lang }) {
      const rawLang = (lang ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? ''
      let highlighted: string
      let langClass = ''
      if (rawLang && hljs.getLanguage(rawLang)) {
        highlighted = hljs.highlight(text, { language: rawLang, ignoreIllegals: true }).value
        langClass = ` language-${escapeHtml(rawLang)}`
      } else {
        highlighted = escapeHtml(text)
      }
      const displayLang = rawLang || 'text'
      return (
        `<div class="code-block" data-lang="${escapeHtml(displayLang)}">` +
        `<div class="code-block-header">` +
        `<span class="code-lang">${escapeHtml(displayLang)}</span>` +
        `<button type="button" class="copy-code-btn" data-copy-code="1" aria-label="复制代码">复制</button>` +
        `</div>` +
        `<pre><code class="hljs${langClass}">${highlighted}</code></pre>` +
        `</div>\n`
      )
    },
    table(token) {
      let headerCells = ''
      for (const cell of token.header) {
        const align = cell.align ? ` style="text-align:${cell.align}"` : ''
        headerCells += `<th${align}>${this.parser.parseInline(cell.tokens)}</th>`
      }
      let rows = ''
      for (const row of token.rows) {
        let cells = ''
        for (const cell of row) {
          const align = cell.align ? ` style="text-align:${cell.align}"` : ''
          cells += `<td${align}>${this.parser.parseInline(cell.tokens)}</td>`
        }
        rows += `<tr>${cells}</tr>`
      }
      return `<div class="table-wrap"><table><thead><tr>${headerCells}</tr></thead><tbody>${rows}</tbody></table></div>\n`
    },
    blockquote({ tokens }) {
      const inner = this.parser.parse(tokens)
      const callout = renderCalloutBlockquote(inner)
      if (callout) return callout
      return `<blockquote>${inner}</blockquote>\n`
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens)
      const trimmedHref = (href ?? '').trim()
      if (/^(?:javascript|vbscript|data):/i.test(trimmedHref)) {
        return text
      }
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
      if (isExternalHref(trimmedHref) || trimmedHref.startsWith('#')) {
        // 站外链接（含协议相对 //）原样跳转；`#锚点` 是本页导航，交给 NoteView 的点击委托兜底
        const extra = /^(?:https?:)?\/\//i.test(trimmedHref)
          ? ' target="_blank" rel="noopener noreferrer"'
          : ''
        return `<a href="${escapeHtml(trimmedHref)}"${titleAttr}${extra}>${text}</a>`
      }
      if (opts.shareMode) {
        return `<span class="share-wikilink">${text}</span>`
      }
      // 站内相对路径：解析成笔记就转成与双链同类的站内导航，不再让浏览器直接请求 404
      const resolved = resolveNoteHref(trimmedHref, opts.currentPath, noteIndex)
      if (resolved) {
        const headingSlug = resolved.heading ? slugifyHeading(resolved.heading) : ''
        const hrefUrl = `/?note=${encodeURIComponent(resolved.path)}${headingSlug ? `#${encodeURIComponent(headingSlug)}` : ''}`
        const headingAttr = headingSlug ? ` data-note-heading="${escapeHtml(headingSlug)}"` : ''
        return `<a class="wikilink md-link" href="${escapeHtml(hrefUrl)}" data-note-path="${escapeHtml(resolved.path)}"${headingAttr}${titleAttr}>${text}</a>`
      }
      // 指向 .md 却解析不到：标成未解析，避免点了白屏
      if (/\.md$/i.test((trimmedHref.split('#')[0] ?? '').trim())) {
        return `<span class="wikilink is-unresolved" data-unresolved="true" title="未找到笔记: ${escapeHtml(trimmedHref)}">${text}</span>`
      }
      // 其余相对链接（附件、裸域名）保持原样
      return `<a href="${escapeHtml(trimmedHref)}"${titleAttr}>${text}</a>`
    },
    image({ href, title, text }) {
      const trimmed = (href ?? '').trim()
      if (!trimmed) return escapeHtml(text)
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
      // 外部图片仅放行 http(s) 与协议相对 //，拦截 data:/javascript:/vbscript:/file: 等非网页协议
      if (/^(?:https?:)?\/\//i.test(trimmed)) {
        return `<img src="${escapeHtml(trimmed)}" alt="${escapeHtml(text)}"${titleAttr} loading="lazy">`
      }
      if (isExternalHref(trimmed)) return escapeHtml(text)
      if (opts.shareMode) {
        const hashIdx = trimmed.indexOf('#')
        const rawFilePart = (hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx)).trim()
        if (!rawFilePart) return escapeHtml(text)
        const src = `${shareAssetBase(opts.shareMode.token)}kind=md&path=${encodeURIComponent(rawFilePart)}`
        return `<img src="${escapeHtml(src)}" alt="${escapeHtml(text)}"${titleAttr} loading="lazy">`
      }
      // vault 内相对图片：改走 /api/asset，由服务端做路径守卫与白名单校验
      const resolved = resolveVaultAssetPath(trimmed, opts.currentPath)
      if (!resolved) return escapeHtml(text)
      return `<img src="${escapeHtml(assetPathUrl(resolved))}" alt="${escapeHtml(text)}"${titleAttr} loading="lazy">`
    },
  }

  const marked = new Marked({
    gfm: true,
    breaks: false,
  })
  const tagExt = opts.shareMode
    ? createTagExtension(
        (_tag, raw) => `<span class="tag-pill share-tag">${escapeHtml(raw)}</span>`,
      )
    : createTagExtension()
  marked.use({
    extensions: [
      tagExt,
      createWikiEmbedExtensionForNote(noteIndex, opts.currentPath, opts.shareMode),
      createWikiLinkExtensionForNote(noteIndex, opts.currentPath, opts.shareMode),
    ],
    renderer,
    hooks: {
      // 链接文字、强调语法内部的 `#` 不是标签。marked 多数情况下自己就不会在这些位置
      // 产生 tag token，这里显式兜底并与后端共用同一份 stripNestedTags。
      processAllTokens(tokens: Token[]) {
        stripNestedTags(tokens)
        return tokens
      },
    },
  })

  const rawHtml = marked.parse(body) as string
  const sanitize = opts.sanitize
  const sharePrefix = opts.shareMode ? shareAssetBase(opts.shareMode.token) : null
  return {
    html: sanitize ? sanitize(rawHtml) : defaultSanitize(rawHtml, sharePrefix),
    headings,
  }
}
