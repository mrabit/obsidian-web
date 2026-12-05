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
  Marked,
  type RendererObject,
  type Token,
  type TokenizerAndRendererExtension,
  type Tokens,
} from 'marked'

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

export interface RenderNoteOptions {
  notePaths: string[]
  currentPath?: string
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
  ],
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

/** 按 Obsidian 规则解析双链目标：先精确完整路径，再大小写不敏感文件名匹配 */
export function resolveWikiTarget(rawTarget: string, notePaths: string[]): string | null {
  const cleaned = rawTarget.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!cleaned) return null
  const withMd = cleaned.toLowerCase().endsWith('.md') ? cleaned : `${cleaned}.md`
  const withMdLower = withMd.toLowerCase()

  // 1. 精确路径优先（先区分大小写，再不区分大小写）
  for (const p of notePaths) {
    if (p === withMd) return p
  }
  for (const p of notePaths) {
    if (p.toLowerCase() === withMdLower) return p
  }

  // 2. 短名匹配（按字典序稳定消歧）
  const targetBase = cleaned.replace(/\.md$/i, '').toLowerCase()
  const sorted = [...notePaths].sort((a, b) => a.localeCompare(b))
  for (const p of sorted) {
    const fileName = p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/i, '')
    if (fileName.toLowerCase() === targetBase) return p
  }
  return null
}

interface WikiLinkToken extends Tokens.Generic {
  type: 'wikilink'
  raw: string
  target: string
  heading: string
  label: string
}

function createWikiLinkExtension(
  notePaths: string[],
  currentPath?: string,
): TokenizerAndRendererExtension {
  return {
    name: 'wikilink',
    level: 'inline',
    start(src: string) {
      const idx = src.indexOf('[[')
      return idx === -1 ? undefined : idx
    },
    tokenizer(src: string): WikiLinkToken | undefined {
      const m = /^\[\[([^\]\r\n]+)\]\]/.exec(src)
      if (!m) return undefined
      const inner = m[1]
      const pipeIdx = inner.indexOf('|')
      const targetPart = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim()
      const aliasPart = pipeIdx === -1 ? '' : inner.slice(pipeIdx + 1).trim()
      const hashIdx = targetPart.indexOf('#')
      const target = (hashIdx === -1 ? targetPart : targetPart.slice(0, hashIdx)).trim()
      const heading = hashIdx === -1 ? '' : targetPart.slice(hashIdx + 1).trim()
      const label = aliasPart || (target ? targetPart : heading || inner)
      return {
        type: 'wikilink',
        raw: m[0],
        target,
        heading,
        label,
      }
    },
    renderer(token: Token) {
      const t = token as WikiLinkToken
      const resolved = t.target ? resolveWikiTarget(t.target, notePaths) : (currentPath ?? null)
      const headingSlug = t.heading ? slugifyHeading(t.heading) : ''
      if (!resolved) {
        return `<span class="wikilink is-unresolved" data-unresolved="true" title="未找到笔记: ${escapeHtml(t.target)}">${escapeHtml(t.label)}</span>`
      }
      const href = `/?note=${encodeURIComponent(resolved)}${headingSlug ? `#${encodeURIComponent(headingSlug)}` : ''}`
      const headingAttr = headingSlug ? ` data-note-heading="${escapeHtml(headingSlug)}"` : ''
      return `<a class="wikilink" href="${escapeHtml(href)}" data-note-path="${escapeHtml(resolved)}"${headingAttr}>${escapeHtml(t.label)}</a>`
    },
  }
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

function defaultSanitize(html: string): string {
  return DOMPurify.sanitize(html, SANITIZE_CONFIG)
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
      const isExternal = /^https?:\/\//i.test(trimmedHref)
      const extra = isExternal ? ' target="_blank" rel="noopener noreferrer"' : ''
      return `<a href="${escapeHtml(trimmedHref)}"${titleAttr}${extra}>${text}</a>`
    },
  }

  const marked = new Marked({
    gfm: true,
    breaks: false,
  })
  marked.use({
    extensions: [createWikiLinkExtension(opts.notePaths, opts.currentPath)],
    renderer,
  })

  const rawHtml = marked.parse(body) as string
  const sanitize = opts.sanitize ?? defaultSanitize
  return {
    html: sanitize(rawHtml),
    headings,
  }
}
