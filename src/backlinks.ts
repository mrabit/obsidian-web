import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  collectRawLinks,
  createNotePathIndex,
  resolveNoteHref,
  resolveWikiTarget,
  type NotePathIndex,
  type RawNoteLink,
} from './note-links.ts'
import { createTagMarked } from './tag-syntax.ts'
import { extractFrontmatter, listNotesStat, type VaultCtx } from './vault.ts'

/** 反链条目：谁（path）通过什么语法（kind）指向了目标笔记 */
export interface BacklinkEntry {
  path: string
  kind: RawNoteLink['kind']
}

/** 与标签索引共用同一份 marked 词法（wikilink + wikiembed + tag 扩展） */
const linkLexer = createTagMarked()

/** 收集单篇笔记的原始链接目标（词法级，不含路径解析——解析要等全库路径清单就绪） */
export function collectNoteLinks(markdown: string): RawNoteLink[] {
  const { rest } = extractFrontmatter(markdown)
  const tokens = linkLexer.lexer(rest)
  return [...collectRawLinks(tokens).values()]
}

interface NoteLinkCacheEntry {
  hash: string
  mtimeMs: number
  size: number
  ino: number
  ctimeMs: number
  links: RawNoteLink[]
}

/** 按 vault 隔离的按文件缓存：改一篇只重扫一篇（与标签索引同一模式） */
const noteCache = new Map<string, Map<string, NoteLinkCacheEntry>>()

function noteCacheOf(root: string): Map<string, NoteLinkCacheEntry> {
  let cache = noteCache.get(root)
  if (!cache) {
    cache = new Map()
    noteCache.set(root, cache)
  }
  return cache
}

/**
 * 全库原始链接索引（source → raw targets，按文件增量缓存）。
 * 只做词法与缓存，不做目标解析——解析依赖全库路径清单，放在 findBacklinks 里。
 */
export function buildLinkIndex(ctx: VaultCtx): Map<string, RawNoteLink[]> {
  // 反链索引必须看到全部笔记：不能沿用 listNotes 的 2000 篇默认上限
  const notes = listNotesStat(ctx, { limit: Number.POSITIVE_INFINITY })
  const cache = noteCacheOf(ctx.root)

  const out = new Map<string, RawNoteLink[]>()
  const seenPaths = new Set<string>()
  for (const note of notes) {
    seenPaths.add(note.path)
    const cached = cache.get(note.path)
    if (
      cached &&
      cached.ino === note.ino &&
      cached.size === note.bytes &&
      cached.mtimeMs === note.mtimeMs &&
      cached.ctimeMs === note.ctimeMs
    ) {
      out.set(note.path, cached.links)
      continue
    }

    let content: string
    try {
      content = readFileSync(join(ctx.root, note.path), 'utf8')
    } catch {
      cache.delete(note.path)
      continue
    }
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 16)
    const entry = cache.get(note.path)
    if (!entry || entry.hash !== hash) {
      const links = collectNoteLinks(content)
      cache.set(note.path, {
        hash,
        mtimeMs: note.mtimeMs,
        ctimeMs: note.ctimeMs,
        size: note.bytes,
        ino: note.ino,
        links,
      })
      out.set(note.path, links)
    } else {
      entry.mtimeMs = note.mtimeMs
      entry.ctimeMs = note.ctimeMs
      entry.size = note.bytes
      entry.ino = note.ino
      out.set(note.path, entry.links)
    }
  }

  // 回收已删除笔记的缓存条目，避免长期运行后无限增长
  for (const cachedPath of cache.keys()) {
    if (!seenPaths.has(cachedPath)) cache.delete(cachedPath)
  }
  return out
}

/** 把原始链接目标解析到 vault 笔记路径；解析不了（站外、锚点、目标不存在）返回 null */
export function resolveRawLink(
  link: RawNoteLink,
  sourcePath: string,
  pathIndex: NotePathIndex,
): string | null {
  if (link.kind === 'md-link') {
    return resolveNoteHref(link.target, sourcePath, pathIndex)?.path ?? null
  }
  return resolveWikiTarget(link.target, pathIndex)
}

/**
 * 找出所有指向 targetPath 的笔记。`[[双链]]`、`![[嵌入]]` 与站内 markdown 相对链接都算，
 * 按 Obsidian 语义大小写不敏感、短名可命中。移动/删除前用它评估引用影响面。
 */
export function findBacklinks(ctx: VaultCtx, targetPath: string): BacklinkEntry[] {
  const linkIndex = buildLinkIndex(ctx)
  const pathIndex = createNotePathIndex([...linkIndex.keys()])
  const targetLower = targetPath.toLowerCase()

  const out: BacklinkEntry[] = []
  const seen = new Set<string>()
  for (const [sourcePath, links] of linkIndex) {
    for (const link of links) {
      const resolved = resolveRawLink(link, sourcePath, pathIndex)
      if (resolved === null || resolved.toLowerCase() !== targetLower) continue
      const key = `${sourcePath}\0${link.kind}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push({ path: sourcePath, kind: link.kind })
      }
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.kind.localeCompare(b.kind))
}

/** 仅供测试：清空反链索引缓存 */
export function resetBacklinkCache(): void {
  noteCache.clear()
}
