import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Token } from 'marked'
import { parse as parseYaml } from 'yaml'
import { DEFAULT_ARCHIVE_DIR, isArchivedPath } from './archive-paths.ts'
import {
  collectRawLinks,
  createNotePathIndex,
  type NotePathIndex,
  type RawNoteLink,
} from './note-links.ts'
import {
  collectTagsFromTokens,
  createTagMarked,
  normalizeFrontmatterTag,
  splitFrontmatterTagValue,
  stripNestedTags,
} from './tag-syntax.ts'
import { extractFrontmatter, listNotesStat, type VaultCtx } from './vault.ts'

/** frontmatter 里被 Obsidian 当作标签的键（历史版本用过单数 `tag`；键名大小写不敏感） */
const FRONTMATTER_TAG_KEYS = new Set(['tags', 'tag'])

/** 前后端共用的唯一 marked 词法实例（wikilink + wikiembed + tag） */
const sharedLexer = createTagMarked()

export interface ParsedNoteMetadata {
  tags: string[]
  links: RawNoteLink[]
}

function parseFrontmatterYaml(yaml: string): Record<string, unknown> {
  if (yaml.trim() === '') return {}
  try {
    const data: unknown = parseYaml(yaml)
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function frontmatterTagsFromMeta(meta: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const [key, value] of Object.entries(meta)) {
    if (!FRONTMATTER_TAG_KEYS.has(key.toLowerCase())) continue
    for (const item of splitFrontmatterTagValue(value)) {
      const tag = normalizeFrontmatterTag(item)
      if (tag) out.push(tag)
    }
  }
  return out
}

/**
 * 单趟解析单篇笔记的标签与原始链接：
 * 只做一次 frontmatter 剥离、一次 marked 词法分析与一次嵌套标签还原，供标签、反链与图谱共用。
 */
export function parseNoteMetadata(markdown: string): ParsedNoteMetadata {
  const { hasBlock, yaml, rest } = extractFrontmatter(markdown)

  const seenTags = new Map<string, string>()
  const addTag = (tag: string): void => {
    const key = tag.toLowerCase()
    if (!seenTags.has(key)) seenTags.set(key, tag)
  }

  if (hasBlock && yaml.trim() !== '') {
    for (const tag of frontmatterTagsFromMeta(parseFrontmatterYaml(yaml))) {
      addTag(tag)
    }
  }

  const tokens = sharedLexer.lexer(rest) as unknown as Token[]
  stripNestedTags(tokens)
  for (const tag of collectTagsFromTokens(tokens).values()) {
    addTag(tag)
  }
  const links = [...collectRawLinks(tokens).values()]

  return { tags: [...seenTags.values()], links }
}

export interface NoteIndexEntry {
  /** 内容哈希：等字节等 mtime 的改写也能识别（mtime 精度在部分挂载卷上可能被放粗） */
  hash: string
  /** 读盘时的文件元数据快路径：四项都没变就跳过读文件 */
  mtimeMs: number
  size: number
  ino: number
  /** utimesSync 能把 mtime 改回去，ctime 改不回去，所以它是同 mtime 改写的兜底 */
  ctimeMs: number
  tags: string[]
  links: RawNoteLink[]
}

export interface VaultNoteIndexState {
  readonly notes: Map<string, NoteIndexEntry>
  /** 仅在笔记集合或任一笔记内容 hash 变化时递增，供派生视图（标签/反链/图谱）按需缓存 */
  revision: number
  /** 按 revision 缓存的派生对象，各模块按 key 存取 */
  readonly derived: Map<string, { revision: number; value: unknown }>
}

const vaultStates = new Map<string, VaultNoteIndexState>()

function stateOf(root: string): VaultNoteIndexState {
  let state = vaultStates.get(root)
  if (!state) {
    state = { notes: new Map(), revision: 0, derived: new Map() }
    vaultStates.set(root, state)
  }
  return state
}

/**
 * 同步扫描整个 vault 并增量刷新单篇元数据缓存：
 * 一次目录遍历、变动文件一次读盘 + 一次 SHA-256 + 一次 marked.lexer()，消除标签与反链双倍开销。
 */
export function syncVaultNoteIndex(ctx: VaultCtx): VaultNoteIndexState {
  // 索引必须看到全部笔记（含归档目录）：不能沿用 listNotes 的 2000 篇默认上限与默认排除归档
  const listed = listNotesStat(ctx, { limit: Number.POSITIVE_INFINITY, includeArchived: true })
  const state = stateOf(ctx.root)
  const cache = state.notes

  const seenPaths = new Set<string>()
  let mutated = false

  for (const note of listed) {
    seenPaths.add(note.path)
    const cached = cache.get(note.path)
    // 元数据快路径：四项都没变就完全不必读文件
    if (
      cached &&
      cached.ino === note.ino &&
      cached.size === note.bytes &&
      cached.mtimeMs === note.mtimeMs &&
      cached.ctimeMs === note.ctimeMs
    ) {
      continue
    }

    let content: string
    try {
      content = readFileSync(join(ctx.root, note.path), 'utf8')
    } catch {
      if (cache.delete(note.path)) mutated = true
      continue
    }
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 16)
    if (!cached || cached.hash !== hash) {
      const { tags, links } = parseNoteMetadata(content)
      cache.set(note.path, {
        hash,
        mtimeMs: note.mtimeMs,
        ctimeMs: note.ctimeMs,
        size: note.bytes,
        ino: note.ino,
        tags,
        links,
      })
      mutated = true
    } else {
      // 内容没变但元数据变了（touch / chmod / 同内容覆盖）：回写元数据，不失效派生视图
      cached.mtimeMs = note.mtimeMs
      cached.ctimeMs = note.ctimeMs
      cached.size = note.bytes
      cached.ino = note.ino
    }
  }

  // 回收已删除笔记的缓存条目，避免长期运行后无限增长
  for (const cachedPath of cache.keys()) {
    if (!seenPaths.has(cachedPath)) {
      cache.delete(cachedPath)
      mutated = true
    }
  }

  if (mutated || state.revision === 0) {
    state.revision += 1
    state.derived.clear()
  }

  return state
}

/** 按 revision 缓存派生视图，全库无变动时直接 O(1) 命中 */
export function getDerivedView<T>(
  state: VaultNoteIndexState,
  key: string,
  compute: (state: VaultNoteIndexState) => T,
): T {
  const cached = state.derived.get(key)
  if (cached && cached.revision === state.revision) {
    return cached.value as T
  }
  const value = compute(state)
  state.derived.set(key, { revision: state.revision, value })
  return value
}

/** 共享的已排序路径清单与 NotePathIndex（按 revision + archiveDir + scope 缓存） */
export function getVaultPathIndex(
  state: VaultNoteIndexState,
  opts: { archiveDir?: string; includeArchived?: boolean } = {},
): {
  sortedPaths: string[]
  pathIndex: NotePathIndex
} {
  const archiveDir = opts.archiveDir ?? DEFAULT_ARCHIVE_DIR
  const includeArchived = opts.includeArchived ?? false
  const cacheKey = `pathIndex:${archiveDir.toLowerCase()}:${includeArchived ? 'all' : 'active'}`
  return getDerivedView(state, cacheKey, (s) => {
    const rawPaths = includeArchived
      ? [...s.notes.keys()]
      : [...s.notes.keys()].filter((p) => !isArchivedPath(p, archiveDir))
    const sortedPaths = rawPaths.sort((a, b) => a.localeCompare(b))
    const pathIndex = createNotePathIndex(sortedPaths, includeArchived ? { archiveDir } : undefined)
    return { sortedPaths, pathIndex }
  })
}

/** 仅供测试：清空共享的按文件元数据与派生视图缓存 */
export function resetNoteIndexCache(): void {
  vaultStates.clear()
}
