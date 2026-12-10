import {
  getDerivedView,
  getVaultPathIndex,
  parseNoteMetadata,
  resetNoteIndexCache,
  syncVaultNoteIndex,
} from './note-index.ts'
import {
  resolveNoteHref,
  resolveWikiTarget,
  type NotePathIndex,
  type RawNoteLink,
} from './note-links.ts'
import { archiveDirOf, type VaultCtx } from './vault.ts'

/** 反链条目：谁（path）通过什么语法（kind）指向了目标笔记 */
export interface BacklinkEntry {
  path: string
  kind: RawNoteLink['kind']
}

/** 收集单篇笔记的原始链接目标（词法级，不含路径解析——解析要等全库路径清单就绪） */
export function collectNoteLinks(markdown: string): RawNoteLink[] {
  return parseNoteMetadata(markdown).links
}

/**
 * 全库原始链接索引（source → raw targets，复用共享按文件增量缓存）。
 * 只做词法与缓存，不做目标解析——解析依赖全库路径清单，放在 findBacklinks 里。
 */
export function buildLinkIndex(ctx: VaultCtx): Map<string, RawNoteLink[]> {
  const state = syncVaultNoteIndex(ctx)
  const out = new Map<string, RawNoteLink[]>()
  for (const [path, entry] of state.notes) {
    out.set(path, entry.links)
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
 * 按 Obsidian 语义大小写不敏感、短名可命中。复用 revision 级反向邻接表缓存，无变动时 O(1) 查询。
 */
export function findBacklinks(
  ctx: VaultCtx,
  targetPath: string,
  opts: { includeArchived?: boolean } = {},
): BacklinkEntry[] {
  const archiveDir = archiveDirOf(ctx)
  const includeArchived = opts.includeArchived ?? false
  const cacheKey = `backlinks:${archiveDir.toLowerCase()}:${includeArchived ? 'all' : 'active'}`
  const state = syncVaultNoteIndex(ctx)
  const backlinksByTarget = getDerivedView<Map<string, BacklinkEntry[]>>(state, cacheKey, (s) => {
    const { sortedPaths, pathIndex } = getVaultPathIndex(s, { archiveDir, includeArchived })
    const buckets = new Map<string, { seen: Set<string>; list: BacklinkEntry[] }>()
    for (const sourcePath of sortedPaths) {
      const entry = s.notes.get(sourcePath)
      if (!entry) continue
      for (const link of entry.links) {
        const resolved = resolveRawLink(link, sourcePath, pathIndex)
        if (resolved === null) continue
        const targetLower = resolved.toLowerCase()
        let bucket = buckets.get(targetLower)
        if (!bucket) {
          bucket = { seen: new Set(), list: [] }
          buckets.set(targetLower, bucket)
        }
        const dedupeKey = `${sourcePath}\0${link.kind}`
        if (!bucket.seen.has(dedupeKey)) {
          bucket.seen.add(dedupeKey)
          bucket.list.push({ path: sourcePath, kind: link.kind })
        }
      }
    }
    const result = new Map<string, BacklinkEntry[]>()
    for (const [targetLower, bucket] of buckets) {
      bucket.list.sort((a, b) => a.path.localeCompare(b.path) || a.kind.localeCompare(b.kind))
      result.set(targetLower, bucket.list)
    }
    return result
  })

  const hits = backlinksByTarget.get(targetPath.toLowerCase())
  return hits ? hits.map((e) => ({ ...e })) : []
}

/** 仅供测试：清空反链与共享索引缓存 */
export function resetBacklinkCache(): void {
  resetNoteIndexCache()
}
