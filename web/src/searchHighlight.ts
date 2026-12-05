export interface HighlightTarget {
  markdown: string
  line?: number
  snippet?: string
  query?: string
  caseSensitive?: boolean
}

export interface FrontmatterHighlight {
  key?: string
  query: string
  caseSensitive: boolean
}

export interface HighlightResult {
  matched: boolean
  element: HTMLElement | null
}

const SHOW_TEXT = 4
const NESTED_BLOCK_TAGS = new Set(['UL', 'OL', 'PRE', 'BLOCKQUOTE', 'TABLE', 'P'])

interface TextSlice {
  node: Text
  start: number
  end: number
}

/** 计算标准 YAML frontmatter 的闭合行号（1-based）；无 frontmatter 返回 0 */
export function frontmatterEndLineOf(markdown: string): number {
  const body = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown
  const emptyMatch = /^---\r?\n---(?:\r?\n|$)/.exec(body)
  if (emptyMatch) return 2
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)
  if (!match) return 0
  return match[1].split('\n').length + 2
}

/**
 * 解析命中行是否在 YAML frontmatter 区间内，返回供 React 声明式渲染的高亮目标。
 * 绝不直接篡改 React 托管的 #frontmatter-panel DOM 节点。
 */
export function resolveFrontmatterHighlight(target: HighlightTarget): FrontmatterHighlight | null {
  const fmEndLine = frontmatterEndLineOf(target.markdown)
  if (
    target.line === undefined ||
    fmEndLine === 0 ||
    target.line <= 1 ||
    target.line >= fmEndLine
  ) {
    return null
  }
  const body = target.markdown.startsWith('\uFEFF') ? target.markdown.slice(1) : target.markdown
  const lines = body.split('\n')
  let key: string | undefined
  for (let i = Math.min(target.line - 1, lines.length - 1); i >= 1; i--) {
    const raw = lines[i].replace(/\r$/, '')
    const quotedKey = /^(['"])((?:\\.|(?!\1).)*)\1\s*:/.exec(raw)
    if (quotedKey) {
      key = quotedKey[2]
      break
    }
    const plainKey = /^([^\s:#][^:]*):/.exec(raw)
    if (plainKey) {
      key = plainKey[1].trim()
      break
    }
  }
  const cleanQuery = (target.query ?? '').trim()
  const fallbackVal = target.snippet ? extractYamlLineValue(target.snippet) : ''
  const query = cleanQuery || fallbackVal
  if (!query) return null
  return {
    key,
    query,
    caseSensitive: Boolean(target.caseSensitive),
  }
}

/** 清理正文（dangerouslySetInnerHTML 容器）内上一次留下的搜索高亮 */
export function clearSearchHighlights(...containers: Array<HTMLElement | null | undefined>): void {
  for (const container of containers) {
    if (!container) continue
    const doc = container.ownerDocument
    for (const mark of container.querySelectorAll('mark.search-hit-mark')) {
      const parent = mark.parentNode
      if (!parent) continue
      parent.replaceChild(doc.createTextNode(mark.textContent ?? ''), mark)
      parent.normalize()
    }
    for (const el of container.querySelectorAll('.search-hit-block')) {
      el.classList.remove('search-hit-block')
    }
  }
}

/** 剥离行首和行内常见 Markdown 语法符号（保留标识符中的下划线 _ 与通配符 *） */
function stripMarkdownInline(raw: string): string {
  return raw
    .trim()
    .replace(/^>+\s*/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[\s*#([^\]]+)\]\]/g, '$1')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function isInsideNestedBlock(node: Node, stopAt: HTMLElement): boolean {
  let cur = node.parentElement
  while (cur && cur !== stopAt) {
    if (NESTED_BLOCK_TAGS.has(cur.tagName)) return true
    cur = cur.parentElement
  }
  return false
}

function collectTextSlices(
  root: HTMLElement,
  opts: { skipNestedBlocks?: boolean } = {},
): { fullText: string; slices: TextSlice[] } {
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, SHOW_TEXT)
  const slices: TextSlice[] = []
  let fullText = ''
  let node = walker.nextNode()
  while (node) {
    const textNode = node as Text
    const parentEl = textNode.parentElement
    if (
      parentEl &&
      !parentEl.closest('.code-block-header') &&
      (!opts.skipNestedBlocks || !isInsideNestedBlock(textNode, root))
    ) {
      const val = textNode.nodeValue ?? ''
      if (val.length > 0) {
        const start = fullText.length
        fullText += val
        slices.push({ node: textNode, start, end: fullText.length })
      }
    }
    node = walker.nextNode()
  }
  return { fullText, slices }
}

/**
 * 在元素内按跨节点字符区间 [rangeStart, rangeEnd) 包裹 <mark class="search-hit-mark">。
 * 支持跨越 highlight.js 的多个 <span> 或行内格式标签，并返回首个高亮元素用于滚动定位。
 */
function wrapCharRange(
  root: HTMLElement,
  slices: TextSlice[],
  rangeStart: number,
  rangeEnd: number,
): HTMLElement | null {
  const doc = root.ownerDocument
  const affected = slices.filter((s) => s.end > rangeStart && s.start < rangeEnd)
  let firstMark: HTMLElement | null = null
  for (let i = affected.length - 1; i >= 0; i--) {
    const slice = affected[i]
    const localStart = Math.max(0, rangeStart - slice.start)
    const localEnd = Math.min(slice.node.length, rangeEnd - slice.start)
    if (localEnd <= localStart) continue
    const range = doc.createRange()
    range.setStart(slice.node, localStart)
    range.setEnd(slice.node, localEnd)
    const mark = doc.createElement('mark')
    mark.className = 'search-hit-mark'
    range.surroundContents(mark)
    firstMark = mark
  }
  return firstMark
}

function findIndexOfQuery(haystack: string, query: string, caseSensitive: boolean): number {
  if (caseSensitive) return haystack.indexOf(query)
  return haystack.toLowerCase().indexOf(query.toLowerCase())
}

function expandAncestorDetails(el: HTMLElement | null): void {
  let cur: HTMLElement | null = el
  while (cur) {
    if (cur.tagName === 'DETAILS') {
      ;(cur as HTMLDetailsElement).open = true
    }
    cur = cur.parentElement
  }
}

function highlightQueryInElement(
  root: HTMLElement,
  query: string,
  caseSensitive: boolean,
): HTMLElement | null {
  const clean = query.trim()
  if (!clean) return null
  const { fullText, slices } = collectTextSlices(root)
  const idx = findIndexOfQuery(fullText, clean, caseSensitive)
  if (idx === -1) return null
  return wrapCharRange(root, slices, idx, idx + clean.length)
}

/** 统计目标行之前在正文里已出现过多少次相同（去首尾空白）的行，用于消歧重复行 */
function computeLineOccurrence(
  markdown: string,
  line: number | undefined,
  fmEndLine: number,
  ignoreCase: boolean,
): number {
  if (line === undefined || line <= fmEndLine) return 0
  const lines = markdown.split('\n')
  const rawTarget = (lines[line - 1] ?? '').replace(/\r$/, '').trim()
  if (!rawTarget) return 0
  const targetLine = ignoreCase ? rawTarget.toLowerCase() : rawTarget
  let count = 0
  const startIdx = Math.max(0, fmEndLine)
  for (let i = startIdx; i < Math.min(line - 1, lines.length); i++) {
    const cur = lines[i].replace(/\r$/, '').trim()
    if ((ignoreCase ? cur.toLowerCase() : cur) === targetLine) {
      count += 1
    }
  }
  return count
}

/** 反引号感知的 Markdown 表格列拆分：行内代码里的 | 与转义 \| 不拆列 */
function parseTableCells(rawSnippet: string): string[] | null {
  const line = rawSnippet.trim().replace(/^>+\s*/, '')
  if (!line.startsWith('|')) return null

  const rawCells: string[] = []
  let current = ''
  let inCode = false
  let endsWithUnescapedPipe = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '`') {
      inCode = !inCode
      current += ch
      endsWithUnescapedPipe = false
    } else if (ch === '\\' && i + 1 < line.length && line[i + 1] === '|') {
      current += '|'
      i += 1
      endsWithUnescapedPipe = false
    } else if (ch === '|' && !inCode) {
      rawCells.push(current)
      current = ''
      endsWithUnescapedPipe = i === line.length - 1
    } else {
      current += ch
      endsWithUnescapedPipe = false
    }
  }
  rawCells.push(current)

  if (rawCells.length < 3) return null
  const inner = rawCells.slice(1, endsWithUnescapedPipe ? -1 : rawCells.length)
  const cells = inner.map((c) => stripMarkdownInline(c))
  return cells.some((c) => c.length > 0) ? cells : null
}

function extractYamlLineValue(rawSnippet: string): string {
  const trimmed = rawSnippet.trim()
  if (trimmed.startsWith('- ')) {
    return trimmed
      .slice(2)
      .trim()
      .replace(/^['"]|['"]$/g, '')
  }
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx !== -1) {
    const val = trimmed
      .slice(colonIdx + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '')
    if (val) return val
  }
  return trimmed
}

function findAllOccurrences(haystack: string, needle: string, ignoreCase: boolean): number[] {
  const out: number[] = []
  if (!needle) return out
  const hay = ignoreCase ? haystack.toLowerCase() : haystack
  const ndl = ignoreCase ? needle.toLowerCase() : needle
  let pos = 0
  let idx = hay.indexOf(ndl, pos)
  while (idx !== -1) {
    out.push(idx)
    pos = idx + Math.max(1, ndl.length)
    idx = hay.indexOf(ndl, pos)
  }
  return out
}

function findLineRanges(
  fullText: string,
  needle: string,
  opts: { exactOnly: boolean; ignoreCase: boolean; collapseSpaces?: boolean },
): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = []
  const target = opts.ignoreCase ? needle.toLowerCase() : needle
  if (!target) return out
  let lineStart = 0
  while (lineStart <= fullText.length) {
    const nl = fullText.indexOf('\n', lineStart)
    const lineEnd = nl === -1 ? fullText.length : nl
    const rawLine = fullText.slice(lineStart, lineEnd)
    const leadingWs = rawLine.length - rawLine.trimStart().length
    const trimmed = rawLine.trim()
    const normalized = opts.collapseSpaces ? trimmed.replace(/\s+/g, ' ') : trimmed
    const compared = opts.ignoreCase ? normalized.toLowerCase() : normalized
    if (opts.exactOnly) {
      if (compared === target) {
        out.push({ start: lineStart + leadingWs, end: lineStart + leadingWs + trimmed.length })
      }
    } else {
      const hay = opts.ignoreCase ? trimmed.toLowerCase() : trimmed
      const idx = hay.indexOf(target)
      if (idx !== -1) {
        out.push({
          start: lineStart + leadingWs + idx,
          end: lineStart + leadingWs + idx + needle.length,
        })
      }
    }
    if (nl === -1) break
    lineStart = nl + 1
  }
  return out
}

interface BlockMatch {
  block: HTMLElement
  slices: TextSlice[]
  fullText: string
  start: number
  end: number
}

function matchTableRows(
  rows: HTMLElement[],
  tableCells: string[],
  opts: { exactCols: boolean; ignoreCase: boolean },
): HTMLElement[] {
  const norm = (s: string) => (opts.ignoreCase ? s.toLowerCase() : s)
  const expectedCells = tableCells.map(norm)
  if (opts.exactCols) {
    return rows.filter((tr) => {
      const cellTexts = [...tr.querySelectorAll('th, td')].map((c) =>
        norm((c.textContent ?? '').replace(/\s+/g, ' ').trim()),
      )
      if (cellTexts.length !== expectedCells.length) return false
      return expectedCells.every(
        (exp, idx) => exp === '' || cellTexts[idx] === exp || cellTexts[idx].includes(exp),
      )
    })
  }
  const nonEmpty = expectedCells.filter((c) => c.length > 0)
  return rows.filter((tr) => {
    const combined = [...tr.querySelectorAll('th, td')]
      .map((c) => norm((c.textContent ?? '').replace(/\s+/g, ' ').trim()))
      .join(' ')
    return nonEmpty.every((c) => combined.includes(c))
  })
}

/**
 * 在正文区域（dangerouslySetInnerHTML）精准定位并高亮搜索命中行：
 * 1. Markdown 表格行：反引号与转义 \| 感知分列，按区分大小写精确列数 → 忽略大小写精确列数 → 组合匹配分级；
 * 2. 正文叶子块：代码块与普通块统一优先「区分大小写整行精确匹配」，依次降级到忽略大小写整行与子串匹配；
 * 3. 结合对应大小写语义算出的行号出现次序消歧重复行，并自动展开祖先 <details>；
 * 4. 仅在无 snippet 或上述均未命中时，才回退到按 query 匹配正文。
 */
export function locateAndHighlightMatch(opts: {
  articleEl: HTMLElement
  target: HighlightTarget
  doc?: Document
}): HighlightResult {
  const { articleEl, target } = opts
  clearSearchHighlights(articleEl)

  const fmEndLine = frontmatterEndLineOf(target.markdown)
  const rawSnippet = (target.snippet ?? '').trim()
  const cleanQuery = (target.query ?? '').trim()
  const caseSensitive = Boolean(target.caseSensitive)
  const occSensitive = computeLineOccurrence(target.markdown, target.line, fmEndLine, false)
  const occInsensitive = computeLineOccurrence(target.markdown, target.line, fmEndLine, true)

  // 1. Markdown 表格行匹配（支持引用块内表格、转义 \| 与大小写消歧）
  if (rawSnippet) {
    const tableCells = parseTableCells(rawSnippet)
    if (tableCells) {
      const rows = [...articleEl.querySelectorAll<HTMLElement>('tr')]
      const tiers: Array<{ matched: HTMLElement[]; occ: number }> = [
        {
          matched: matchTableRows(rows, tableCells, { exactCols: true, ignoreCase: false }),
          occ: occSensitive,
        },
        {
          matched: matchTableRows(rows, tableCells, { exactCols: true, ignoreCase: true }),
          occ: occInsensitive,
        },
        {
          matched: matchTableRows(rows, tableCells, { exactCols: false, ignoreCase: false }),
          occ: occSensitive,
        },
        {
          matched: matchTableRows(rows, tableCells, { exactCols: false, ignoreCase: true }),
          occ: occInsensitive,
        },
      ]
      const hitTier = tiers.find((t) => t.matched.length > 0)
      if (hitTier) {
        const pickedRow = hitTier.matched[Math.min(hitTier.occ, hitTier.matched.length - 1)]
        const mark = cleanQuery
          ? highlightQueryInElement(pickedRow, cleanQuery, caseSensitive)
          : null
        if (!mark) pickedRow.classList.add('search-hit-block')
        const el = mark ?? pickedRow
        expandAncestorDetails(el)
        return { matched: true, element: el }
      }
    }
  }

  // 2. 正文叶子块跨节点精确行匹配（整行优先于子串，区分大小写优先于忽略大小写）
  if (rawSnippet) {
    const cleanSnippet = stripMarkdownInline(rawSnippet)
    const snippetCandidates = [rawSnippet, cleanSnippet].filter(
      (s, i, arr) => s.length > 0 && arr.indexOf(s) === i,
    )
    const blocks = [
      ...articleEl.querySelectorAll<HTMLElement>('pre code, h1, h2, h3, h4, h5, h6, p, li, td, th'),
    ]
    const blockSnapshots = blocks
      .filter((block) => !(block.tagName === 'LI' && block.querySelector(':scope > p')))
      .map((block) => ({
        block,
        isCodeBlock: block.tagName === 'CODE' && block.parentElement?.tagName === 'PRE',
        ...collectTextSlices(block, { skipNestedBlocks: block.tagName === 'LI' }),
      }))

    const exactSensitive: BlockMatch[] = []
    const exactInsensitive: BlockMatch[] = []
    const fallbackSensitive: BlockMatch[] = []
    const fallbackInsensitive: BlockMatch[] = []

    for (const candidate of snippetCandidates) {
      const candExactS: BlockMatch[] = []
      const candExactI: BlockMatch[] = []
      const candSubS: BlockMatch[] = []
      const candSubI: BlockMatch[] = []

      for (const snap of blockSnapshots) {
        const { block, isCodeBlock, fullText, slices } = snap
        const lineOptsBase = { collapseSpaces: !isCodeBlock }

        for (const r of findLineRanges(fullText, candidate, {
          ...lineOptsBase,
          exactOnly: true,
          ignoreCase: false,
        })) {
          candExactS.push({ block, slices, fullText, start: r.start, end: r.end })
        }
        for (const r of findLineRanges(fullText, candidate, {
          ...lineOptsBase,
          exactOnly: true,
          ignoreCase: true,
        })) {
          candExactI.push({ block, slices, fullText, start: r.start, end: r.end })
        }

        if (isCodeBlock) {
          for (const r of findLineRanges(fullText, candidate, {
            exactOnly: false,
            ignoreCase: false,
          })) {
            candSubS.push({ block, slices, fullText, start: r.start, end: r.end })
          }
          for (const r of findLineRanges(fullText, candidate, {
            exactOnly: false,
            ignoreCase: true,
          })) {
            candSubI.push({ block, slices, fullText, start: r.start, end: r.end })
          }
        } else {
          for (const idx of findAllOccurrences(fullText, candidate, false)) {
            candSubS.push({
              block,
              slices,
              fullText,
              start: idx,
              end: idx + candidate.length,
            })
          }
          for (const idx of findAllOccurrences(fullText, candidate, true)) {
            candSubI.push({
              block,
              slices,
              fullText,
              start: idx,
              end: idx + candidate.length,
            })
          }
        }
      }

      if (exactSensitive.length === 0 && candExactS.length > 0) exactSensitive.push(...candExactS)
      if (exactInsensitive.length === 0 && candExactI.length > 0)
        exactInsensitive.push(...candExactI)
      if (fallbackSensitive.length === 0 && candSubS.length > 0) fallbackSensitive.push(...candSubS)
      if (fallbackInsensitive.length === 0 && candSubI.length > 0)
        fallbackInsensitive.push(...candSubI)
      if (exactSensitive.length > 0) break
    }

    const tiers: Array<{ matched: BlockMatch[]; occ: number }> = [
      { matched: exactSensitive, occ: occSensitive },
      { matched: exactInsensitive, occ: occInsensitive },
      { matched: fallbackSensitive, occ: occSensitive },
      { matched: fallbackInsensitive, occ: occInsensitive },
    ]
    const hitTier = tiers.find((t) => t.matched.length > 0)
    if (hitTier) {
      const picked = hitTier.matched[Math.min(hitTier.occ, hitTier.matched.length - 1)]
      const sliceText = picked.fullText.slice(picked.start, picked.end)
      const qIdx = cleanQuery ? findIndexOfQuery(sliceText, cleanQuery, caseSensitive) : -1
      const mark =
        qIdx !== -1
          ? wrapCharRange(
              picked.block,
              picked.slices,
              picked.start + qIdx,
              picked.start + qIdx + cleanQuery.length,
            )
          : wrapCharRange(picked.block, picked.slices, picked.start, picked.end)
      if (!mark) picked.block.classList.add('search-hit-block')
      const el = mark ?? picked.block
      expandAncestorDetails(el)
      return { matched: true, element: el }
    }
  }

  // 3. 最终兜底：仅当无 snippet 或 snippet 实在未命中时，按 query 匹配正文
  if (cleanQuery) {
    const articleMark = highlightQueryInElement(articleEl, cleanQuery, caseSensitive)
    if (articleMark) {
      expandAncestorDetails(articleMark)
      return { matched: true, element: articleMark }
    }
  }

  return { matched: false, element: null }
}
