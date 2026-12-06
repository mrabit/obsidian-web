import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  collectTagsFromTokens,
  createTagMarked,
  normalizeFrontmatterTag,
  normalizeTagQuery,
  splitFrontmatterTagValue,
  stripNestedTags,
} from './tag-syntax.ts'
import { extractFrontmatter, listNotesStat, parseFrontmatter, type VaultCtx } from './vault.ts'
import type { Token } from 'marked'

export interface TagEntry {
  tag: string
  count: number
  paths: string[]
}

/** frontmatter 里被 Obsidian 当作标签的键（历史版本用过单数 `tag`；键名大小写不敏感） */
const FRONTMATTER_TAG_KEYS = new Set(['tags', 'tag'])

/**
 * 规范化标签名：去掉前导 `#` 与尾部 `/`。前导 `/` 不是合法标签（`#/etc/nginx` 在 Obsidian
 * 与前端口径下都不算），这里一并拒绝，避免索引出 `etc/nginx` 这种前端永远匹配不到的名字。
 */
function normalizeTag(raw: string): string | null {
  return normalizeFrontmatterTag(raw)
}

function frontmatterTags(meta: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const [key, value] of Object.entries(meta)) {
    if (!FRONTMATTER_TAG_KEYS.has(key.toLowerCase())) continue
    for (const item of splitFrontmatterTagValue(value)) {
      const tag = normalizeTag(item)
      if (tag) out.push(tag)
    }
  }
  return out
}

/** 正文标签收集器：与前端渲染共用同一份 marked 词法，保证两边对同一篇笔记判定一致 */
const bodyTagLexer = createTagMarked()

/**
 * 收集单篇笔记的标签：frontmatter 的 `tags`/`tag` 与正文里的 `#tag`。
 * 正文用 marked 解析后遍历 token 树——代码块、行内代码、HTML、链接文字这些位置
 * marked 本身就不会产出 tag token，不必再手写一套剥离规则去追赶它的语义。
 * 大小写不敏感去重，保留首次出现的写法。
 */
export function collectNoteTags(markdown: string): string[] {
  const seen = new Map<string, string>()
  const add = (tag: string): void => {
    const key = tag.toLowerCase()
    if (!seen.has(key)) seen.set(key, tag)
  }

  for (const tag of frontmatterTags(parseFrontmatter(markdown))) add(tag)

  const { rest } = extractFrontmatter(markdown)
  const tokens = bodyTagLexer.lexer(rest) as unknown as Token[]
  stripNestedTags(tokens)
  for (const tag of collectTagsFromTokens(tokens).values()) add(tag)

  return [...seen.values()]
}

interface NoteTagCacheEntry {
  /** 内容哈希：等字节等 mtime 的改写也能识别（mtime 精度在部分挂载卷上可能被放粗） */
  hash: string
  /** 读盘时的文件元数据快路径：四项都没变就跳过读文件 */
  mtimeMs: number
  size: number
  ino: number
  /** utimesSync 能把 mtime 改回去，ctime 改不回去，所以它是同 mtime 改写的兜底 */
  ctimeMs: number
  tags: string[]
}

/** 按 vault 隔离的按文件缓存：改一篇只重扫一篇，不因任意单文件变动就全库重扫 */
const noteCache = new Map<string, Map<string, NoteTagCacheEntry>>()

function noteCacheOf(root: string): Map<string, NoteTagCacheEntry> {
  let cache = noteCache.get(root)
  if (!cache) {
    cache = new Map()
    noteCache.set(root, cache)
  }
  return cache
}

function pushTagsInto(
  pathsByTag: Map<string, { tag: string; paths: string[] }>,
  notePath: string,
  tags: string[],
): void {
  for (const tag of tags) {
    const key = tag.toLowerCase()
    const bucket = pathsByTag.get(key)
    if (bucket) bucket.paths.push(notePath)
    else pathsByTag.set(key, { tag, paths: [notePath] })
  }
}

/** 扫描整个 vault 得到 tag → 笔记 的倒排索引（按文件增量缓存） */
export function buildTagIndex(ctx: VaultCtx): TagEntry[] {
  // 标签索引必须看到全部笔记：不能沿用 listNotes 的 2000 篇默认上限
  const notes = listNotesStat(ctx, { limit: Number.POSITIVE_INFINITY })
  const cache = noteCacheOf(ctx.root)

  const pathsByTag = new Map<string, { tag: string; paths: string[] }>()
  const seenPaths = new Set<string>()

  for (const note of notes) {
    seenPaths.add(note.path)
    const cached = cache.get(note.path)
    // 元数据快路径：四项都没变就完全不必读文件（绝大多数请求走这里）
    if (
      cached &&
      cached.ino === note.ino &&
      cached.size === note.bytes &&
      cached.mtimeMs === note.mtimeMs &&
      cached.ctimeMs === note.ctimeMs
    ) {
      pushTagsInto(pathsByTag, note.path, cached.tags)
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
      const tags = collectNoteTags(content)
      cache.set(note.path, {
        hash,
        mtimeMs: note.mtimeMs,
        ctimeMs: note.ctimeMs,
        size: note.bytes,
        ino: note.ino,
        tags,
      })
      pushTagsInto(pathsByTag, note.path, tags)
    } else {
      // 内容没变但元数据变了（touch / chmod / 同内容覆盖）：回写元数据，
      // 否则下次请求又会跳过快路径、重复读盘
      entry.mtimeMs = note.mtimeMs
      entry.ctimeMs = note.ctimeMs
      entry.size = note.bytes
      entry.ino = note.ino
      pushTagsInto(pathsByTag, note.path, entry.tags)
    }
  }

  // 回收已删除笔记的缓存条目，避免长期运行后无限增长
  for (const cachedPath of cache.keys()) {
    if (!seenPaths.has(cachedPath)) cache.delete(cachedPath)
  }

  return [...pathsByTag.values()]
    .map(({ tag, paths }) => ({
      tag,
      count: paths.length,
      paths: paths.sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
}

/**
 * 按 Obsidian 搜索语义展开标签：父标签命中自身与所有 `parent/child` 子标签，返回去重排序后的笔记路径。
 */
export function expandTagPaths(entries: TagEntry[], tag: string): string[] {
  const target = normalizeTagQuery(tag)
  if (!target) return []
  const out = new Set<string>()
  for (const entry of entries) {
    const key = entry.tag.toLowerCase()
    if (key === target || key.startsWith(`${target}/`)) {
      for (const path of entry.paths) out.add(path)
    }
  }
  // 与 buildTagIndex / 前端 matchTagPaths 保持同一排序口径
  return [...out].sort((a, b) => a.localeCompare(b))
}

/** 仅供测试：清空标签索引缓存 */
export function resetTagIndexCache(): void {
  noteCache.clear()
}
