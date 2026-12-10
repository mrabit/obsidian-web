import { isArchivedPath } from './archive-paths.ts'
import {
  getDerivedView,
  parseNoteMetadata,
  resetNoteIndexCache,
  syncVaultNoteIndex,
} from './note-index.ts'
import { normalizeTagQuery } from './tag-syntax.ts'
import { archiveDirOf, type VaultCtx } from './vault.ts'

export interface TagEntry {
  tag: string
  count: number
  paths: string[]
}

/**
 * 收集单篇笔记的标签：frontmatter 的 `tags`/`tag` 与正文里的 `#tag`。
 * 与反链/图谱共用 `parseNoteMetadata`（单一 frontmatter 提取与 marked 词法分析）。
 */
export function collectNoteTags(markdown: string): string[] {
  return parseNoteMetadata(markdown).tags
}

/** 扫描整个 vault 得到 tag → 笔记 的倒排索引（共享按文件增量缓存 + revision 级派生缓存） */
export function buildTagIndex(ctx: VaultCtx, opts: { includeArchived?: boolean } = {}): TagEntry[] {
  const archiveDir = archiveDirOf(ctx)
  const includeArchived = opts.includeArchived ?? false
  const cacheKey = `tags:${archiveDir.toLowerCase()}:${includeArchived ? 'all' : 'active'}`
  const state = syncVaultNoteIndex(ctx)
  const cached = getDerivedView<TagEntry[]>(state, cacheKey, (s) => {
    const pathsByTag = new Map<string, { tag: string; paths: string[] }>()
    // 按字典序遍历笔记，保证同一标签首次出现的展示大小写与历史行为一致
    const sortedPaths = [...s.notes.keys()]
      .filter((p) => includeArchived || !isArchivedPath(p, archiveDir))
      .sort((a, b) => a.localeCompare(b))
    for (const notePath of sortedPaths) {
      const entry = s.notes.get(notePath)
      if (!entry) continue
      for (const tag of entry.tags) {
        const key = tag.toLowerCase()
        const bucket = pathsByTag.get(key)
        if (bucket) bucket.paths.push(notePath)
        else pathsByTag.set(key, { tag, paths: [notePath] })
      }
    }
    return [...pathsByTag.values()]
      .map(({ tag, paths }) => ({
        tag,
        count: paths.length,
        paths: paths.sort((a, b) => a.localeCompare(b)),
      }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
  })
  // 返回浅拷贝防止调用方意外原地修改缓存数组
  return cached.map((entry) => ({
    tag: entry.tag,
    count: entry.count,
    paths: [...entry.paths],
  }))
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

/** 仅供测试：清空标签与共享索引缓存 */
export function resetTagIndexCache(): void {
  resetNoteIndexCache()
}
