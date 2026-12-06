import type { Token, Tokens } from 'marked'

/**
 * 站内链接解析：前端渲染（markdown 相对链接 / 图片 / 嵌入）与后端反链索引共用同一份，
 * 避免「前端点得开、反链却没记」的两套规则各自演化。
 *
 * 解析口径对齐 Obsidian：
 * - 双链/嵌入目标：先精确完整路径（区分→不区分大小写），再按文件名短名匹配（字典序消歧）；
 * - 标准 Markdown 相对链接：相对当前笔记所在目录解析（`/x/y.md` 视为 vault 根相对路径），
 *   恰好不含 `/` 的裸文件名允许退回全库短名匹配（容忍 Obsidian 导出物里两种写法混用）；
 * - 附件路径只做拼装不做存在性校验（前端没有非 md 文件清单），404 由 /api/asset 负责。
 */

/** 含 scheme 的引用（http/https/mailto/ftp…）不是站内路径；`#` 开头是本页锚点 */
export function hasUrlScheme(href: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)
}

/** 站外引用：带 scheme（http/https/mailto…）或协议相对 URL（//cdn.example.com/...） */
export function isExternalHref(href: string): boolean {
  return hasUrlScheme(href) || href.startsWith('//')
}

function posixDirname(p: string): string {
  const idx = p.lastIndexOf('/')
  return idx === -1 ? '' : p.slice(0, idx)
}

/** POSIX 风格的相对路径归一化：消解 `.`/`..`，越出根（`..` 逃逸）返回 null */
export function normalizePosixPath(input: string): string | null {
  const out: string[] = []
  for (const seg of input.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (out.length === 0) return null
      out.pop()
      continue
    }
    out.push(seg)
  }
  return out.join('/')
}

/** 预建的笔记路径查找索引：批量解析反链 / 渲染多链接文档时避免反复全库扫描与排序 */
export interface NotePathIndex {
  readonly exact: ReadonlySet<string>
  readonly byLower: ReadonlyMap<string, string>
  /** 文件名（去 .md、小写）→ 字典序最靠前的完整路径 */
  readonly byBaseLower: ReadonlyMap<string, string>
}

export type NotePathCollection = readonly string[] | NotePathIndex

function isNotePathIndex(paths: NotePathCollection): paths is NotePathIndex {
  return !Array.isArray(paths)
}

/** 一次性构建全库路径索引：exact / 小写全路径 / 字典序消歧的短名映射 */
export function createNotePathIndex(notePaths: readonly string[]): NotePathIndex {
  const exact = new Set<string>()
  const byLower = new Map<string, string>()
  const byBaseLower = new Map<string, string>()

  for (const p of notePaths) {
    exact.add(p)
    const lower = p.toLowerCase()
    if (!byLower.has(lower)) byLower.set(lower, p)
  }

  const sorted = [...notePaths].sort((a, b) => a.localeCompare(b))
  for (const p of sorted) {
    const fileName = p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/i, '')
    const baseLower = fileName.toLowerCase()
    if (!byBaseLower.has(baseLower)) byBaseLower.set(baseLower, p)
  }

  return { exact, byLower, byBaseLower }
}

/** 按 Obsidian 规则解析双链目标：先精确完整路径，再大小写不敏感文件名匹配 */
export function resolveWikiTarget(rawTarget: string, notePaths: NotePathCollection): string | null {
  const cleaned = rawTarget.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!cleaned) return null
  const withMd = cleaned.toLowerCase().endsWith('.md') ? cleaned : `${cleaned}.md`
  const withMdLower = withMd.toLowerCase()
  const targetBase = cleaned.replace(/\.md$/i, '').toLowerCase()

  if (isNotePathIndex(notePaths)) {
    if (notePaths.exact.has(withMd)) return withMd
    const ci = notePaths.byLower.get(withMdLower)
    if (ci !== undefined) return ci
    return notePaths.byBaseLower.get(targetBase) ?? null
  }

  // 1. 精确路径优先（先区分大小写，再不区分大小写）
  for (const p of notePaths) {
    if (p === withMd) return p
  }
  for (const p of notePaths) {
    if (p.toLowerCase() === withMdLower) return p
  }

  // 2. 短名匹配（按字典序稳定消歧，单次线性扫描不复制排序数组）
  if (targetBase.includes('/')) return null
  let best: string | null = null
  for (const p of notePaths) {
    const fileName = p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/i, '')
    if (fileName.toLowerCase() === targetBase && (best === null || p.localeCompare(best) < 0)) {
      best = p
    }
  }
  return best
}

/** 安全 URL 百分号解码（非法百分号序列原样返回，不抛 URIError） */
function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export interface ResolvedNoteHref {
  path: string
  /** 原始锚点文本（未 slug 化；前端按标题文本 slug 化后跳转） */
  heading: string
}

/**
 * 解析标准 Markdown 链接里的站内笔记目标。
 * 只处理相对路径或 `/` 开头的 vault 根相对路径；带 scheme、协议相对 `//`、空目标或解析失败返回 null。
 */
export function resolveNoteHref(
  href: string,
  currentPath: string | undefined,
  notePaths: NotePathCollection,
): ResolvedNoteHref | null {
  const trimmed = href.trim()
  if (!trimmed || trimmed.startsWith('#') || isExternalHref(trimmed)) return null

  const hashIdx = trimmed.indexOf('#')
  const rawFilePart = (hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx)).trim()
  if (!rawFilePart) return null
  // CommonMark 不允许未编码空格，Obsidian 导出/粘贴的标准链接会对空格与非 ASCII 做百分号编码
  const filePart = safeDecodeUriComponent(rawFilePart).replace(/\\/g, '/')
  const heading = hashIdx === -1 ? '' : safeDecodeUriComponent(trimmed.slice(hashIdx + 1))

  const isRootRelative = rawFilePart.startsWith('/') || filePart.startsWith('/')
  const base =
    isRootRelative || !currentPath ? filePart : `${posixDirname(currentPath)}/${filePart}`
  const normalized = normalizePosixPath(base)
  if (!normalized) return null

  const withMd = normalized.toLowerCase().endsWith('.md') ? normalized : `${normalized}.md`
  const withMdLower = withMd.toLowerCase()
  if (isNotePathIndex(notePaths)) {
    if (notePaths.exact.has(withMd)) return { path: withMd, heading }
    const ci = notePaths.byLower.get(withMdLower)
    if (ci !== undefined) return { path: ci, heading }
  } else {
    for (const p of notePaths) {
      if (p === withMd) return { path: p, heading }
    }
    for (const p of notePaths) {
      if (p.toLowerCase() === withMdLower) return { path: p, heading }
    }
  }
  // 裸文件名允许全库短名匹配（`[x](foo.md)` 在 Obsidian 里也能命中任何位置的 foo.md）
  if (!filePart.includes('/')) {
    const byName = resolveWikiTarget(filePart, notePaths)
    if (byName) return { path: byName, heading }
  }
  return null
}

/**
 * 解析标准 Markdown 站内附件（图片等）的 vault 相对路径：`/` 开头视为根相对，其余相对当前笔记目录。
 * 解码百分号编码后再归一化；只拼路径不做存在性校验，带 scheme / `//` / `..` 逃逸返回 null。
 */
export function resolveVaultAssetPath(
  href: string,
  currentPath: string | undefined,
): string | null {
  const trimmed = href.trim()
  if (!trimmed || trimmed.startsWith('#') || isExternalHref(trimmed)) return null
  const hashIdx = trimmed.indexOf('#')
  const rawFilePart = (hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx)).trim()
  if (!rawFilePart) return null
  const filePart = safeDecodeUriComponent(rawFilePart).replace(/\\/g, '/')

  const isRootRelative = rawFilePart.startsWith('/') || filePart.startsWith('/')
  const base =
    isRootRelative || !currentPath ? filePart : `${posixDirname(currentPath)}/${filePart}`
  const normalized = normalizePosixPath(base)
  return normalized || null
}

/**
 * 解析 `![[...]]` 嵌入图片中带 `/` 的路径：
 * `./` 或 `../` 开头相对当前笔记目录解析，其余（含前导 `/`）按 vault 根归一化；越界或为空返回 null。
 */
export function resolveWikiAssetPath(
  target: string,
  currentPath: string | undefined,
): string | null {
  const cleaned = target.trim().replace(/\\/g, '/')
  if (!cleaned) return null
  const base =
    (cleaned.startsWith('./') || cleaned.startsWith('../')) && currentPath
      ? `${posixDirname(currentPath)}/${cleaned}`
      : cleaned
  const normalized = normalizePosixPath(base)
  return normalized || null
}

/** 链接的来源语法，反链展示与跳转提示用 */
export type NoteLinkKind = 'wikilink' | 'embed' | 'md-link'

export interface RawNoteLink {
  kind: NoteLinkKind
  /** wikilink/embed 为目标名；md-link 为原始 href（解析时再过滤 scheme 与锚点） */
  target: string
}

function pushLink(out: Map<string, RawNoteLink>, kind: NoteLinkKind, target: string): void {
  const key = `${kind}\0${target}`
  if (target && !out.has(key)) out.set(key, { kind, target })
}

/**
 * 从 marked token 树收集原始链接目标（wikilink / wikiembed / 标准 link 的 href）。
 * 与 collectTagsFromTokens 同一风格的遍历；link 的 href 是否指向站内笔记由调用方解析判定。
 */
export function collectRawLinks(
  tokens: Token[],
  out: Map<string, RawNoteLink> = new Map(),
): Map<string, RawNoteLink> {
  for (const token of tokens) {
    const generic = token as Tokens.Generic
    // 图片 alt 文本在前端只作为纯文本属性输出，不递归其子 token，避免 `![see [[target]]](a.png)` 误计反链
    if (generic.type === 'image') continue
    if (generic.type === 'wikilink') {
      pushLink(out, 'wikilink', String(generic.target ?? ''))
    } else if (generic.type === 'wikiembed') {
      pushLink(out, 'embed', String(generic.target ?? ''))
    } else if (generic.type === 'link' && typeof generic.href === 'string') {
      pushLink(out, 'md-link', generic.href)
    }
    if (Array.isArray(generic.tokens)) collectRawLinks(generic.tokens as Token[], out)
    if (Array.isArray(generic.items)) {
      for (const item of generic.items as Tokens.Generic[]) {
        if (Array.isArray(item.tokens)) collectRawLinks(item.tokens as Token[], out)
      }
    }
    if (Array.isArray(generic.header)) {
      for (const cell of generic.header as Tokens.Generic[]) {
        if (Array.isArray(cell.tokens)) collectRawLinks(cell.tokens as Token[], out)
      }
    }
    if (Array.isArray(generic.rows)) {
      for (const row of generic.rows as Tokens.Generic[][]) {
        for (const cell of row) {
          if (Array.isArray(cell.tokens)) collectRawLinks(cell.tokens as Token[], out)
        }
      }
    }
  }
  return out
}
