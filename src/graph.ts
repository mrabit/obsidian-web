import { extname } from 'node:path'
import { isArchivedPath } from './archive-paths.ts'
import { resolveRawLink } from './backlinks.ts'
import { etagOf } from './hash.ts'
import {
  getDerivedView,
  getVaultPathIndex,
  syncVaultNoteIndex,
  type VaultNoteIndexState,
} from './note-index.ts'
import type { NoteLinkKind } from './note-links.ts'
import { archiveDirOf, type VaultCtx } from './vault.ts'

export type GraphNodeKind = 'note' | 'unresolved' | 'tag'

export type GraphEdgeKind = NoteLinkKind | 'tag'

export interface GraphNode {
  /** 笔记节点为相对路径；悬空双链为 `unresolved:<lower>`；标签为 `tag:<lower>` */
  id: string
  /** 展示名：笔记去掉 `.md`；悬空保留首次出现的原目标名；标签带 `#` 前缀 */
  label: string
  kind: GraphNodeKind
  /** 笔记节点按顶层目录分组（根目录笔记与归档笔记为空串），用于按目录自动着色 */
  group: string
  /** 全图视角下的关联边数（前端过滤后会按可见边动态重算） */
  degree: number
  /** 仅归档笔记节点为 true（活跃节点省略） */
  archived?: boolean
}

export interface GraphEdge {
  source: string
  target: string
  kind: GraphEdgeKind
}

export interface VaultGraph {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

export interface SerializedVaultGraph {
  body: string
  etag: string
}

/** 常见非 Markdown 附件扩展名：未命中笔记时不视为「未创建笔记」悬空节点 */
const NON_NOTE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.ico',
  '.avif',
  '.tif',
  '.tiff',
  '.pdf',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.flac',
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.rar',
  '.csv',
  '.tsv',
  '.xls',
  '.xlsx',
  '.doc',
  '.docx',
  '.ppt',
  '.pptx',
  '.canvas',
])

const EDGE_PRIORITY: Record<GraphEdgeKind, number> = {
  wikilink: 3,
  embed: 2,
  'md-link': 1,
  tag: 0,
}

const NODE_KIND_ORDER: Record<GraphNodeKind, number> = {
  note: 0,
  unresolved: 1,
  tag: 2,
}

function noteLabel(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf('/') + 1).replace(/\.md$/i, '')
}

function topFolderGroup(relPath: string): string {
  const idx = relPath.indexOf('/')
  return idx === -1 ? '' : relPath.slice(0, idx)
}

/**
 * 规整未命中的 wikilink / embed 目标为悬空笔记名；
 * 若为空、纯锚点或已知附件扩展名（如 `![[a.png]]`、`[[spec.pdf]]`），返回 null。
 */
function normalizeUnresolvedTarget(rawTarget: string): string | null {
  const cleaned = rawTarget
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
  if (!cleaned || cleaned.includes('\0')) return null
  const ext = extname(cleaned).toLowerCase()
  if (ext && ext !== '.md' && NON_NOTE_EXTENSIONS.has(ext)) return null
  const withoutMd = cleaned.replace(/\.md$/i, '').trim()
  return withoutMd || null
}

function computeVaultGraph(
  state: VaultNoteIndexState,
  archiveDir: string,
  includeArchived: boolean,
): VaultGraph {
  const { sortedPaths: allNotePaths, pathIndex } = getVaultPathIndex(state, {
    archiveDir,
    includeArchived,
  })

  const nodeMap = new Map<string, GraphNode>()
  for (const relPath of allNotePaths) {
    const archived = includeArchived && isArchivedPath(relPath, archiveDir)
    nodeMap.set(relPath, {
      id: relPath,
      label: noteLabel(relPath),
      kind: 'note',
      // 归档节点 group 固定置空，避免开启「显示归档」时把 Archive 插入目录色板导致活跃目录整体换色
      group: archived ? '' : topFolderGroup(relPath),
      degree: 0,
      ...(archived ? { archived: true } : {}),
    })
  }

  // 同向重复边去重（wikilink > embed > md-link），自环忽略
  const edgeMap = new Map<string, GraphEdge>()
  const addEdge = (source: string, target: string, kind: GraphEdgeKind): void => {
    if (source === target) return
    const key = `${source}\0${target}`
    const prev = edgeMap.get(key)
    if (!prev || EDGE_PRIORITY[kind] > EDGE_PRIORITY[prev.kind]) {
      edgeMap.set(key, { source, target, kind })
    }
  }

  // 按排序后的路径单趟汇总链接边、悬空节点与标签边（同一份快照，无跨扫描窗口不一致）
  for (const sourcePath of allNotePaths) {
    const entry = state.notes.get(sourcePath)
    if (!entry) continue

    for (const link of entry.links) {
      const resolved = resolveRawLink(link, sourcePath, pathIndex)
      if (resolved !== null) {
        addEdge(sourcePath, resolved, link.kind)
        continue
      }
      // 标准 markdown 链接未命中可能是站外/附件/无效相对路径，不生成悬空笔记节点
      if (link.kind === 'md-link') continue
      const targetName = normalizeUnresolvedTarget(link.target)
      if (!targetName) continue
      const unresolvedId = `unresolved:${targetName.toLowerCase()}`
      if (!nodeMap.has(unresolvedId)) {
        nodeMap.set(unresolvedId, {
          id: unresolvedId,
          label: targetName.slice(targetName.lastIndexOf('/') + 1),
          kind: 'unresolved',
          group: '',
          degree: 0,
        })
      }
      addEdge(sourcePath, unresolvedId, link.kind)
    }

    for (const tag of entry.tags) {
      const tagId = `tag:${tag.toLowerCase()}`
      if (!nodeMap.has(tagId)) {
        nodeMap.set(tagId, {
          id: tagId,
          label: `#${tag}`,
          kind: 'tag',
          group: '',
          degree: 0,
        })
      }
      addEdge(sourcePath, tagId, 'tag')
    }
  }

  const edges = [...edgeMap.values()].sort(
    (a, b) =>
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target) ||
      a.kind.localeCompare(b.kind),
  )

  for (const edge of edges) {
    const src = nodeMap.get(edge.source)
    const dst = nodeMap.get(edge.target)
    if (src) src.degree += 1
    if (dst) dst.degree += 1
  }

  const nodes = [...nodeMap.values()].sort(
    (a, b) => NODE_KIND_ORDER[a.kind] - NODE_KIND_ORDER[b.kind] || a.id.localeCompare(b.id),
  )

  return { nodes, edges }
}

/**
 * 构建整个 vault 的关系图谱数据（笔记节点 + 悬空双链节点 + 标签节点 + 有向边）。
 * 复用 `note-index.ts` 的单一按文件增量缓存与 revision 派生缓存，节点与边均确定性排序以保证 ETag 稳定。
 */
export function buildVaultGraph(
  ctx: VaultCtx,
  opts: { includeArchived?: boolean } = {},
): VaultGraph {
  const archiveDir = archiveDirOf(ctx)
  const includeArchived = opts.includeArchived ?? false
  const cacheKey = `graph:${archiveDir.toLowerCase()}:${includeArchived ? 'all' : 'active'}`
  const state = syncVaultNoteIndex(ctx)
  const cached = getDerivedView<VaultGraph>(state, cacheKey, (s) =>
    computeVaultGraph(s, archiveDir, includeArchived),
  )
  return {
    nodes: cached.nodes.map((n) => ({ ...n })),
    edges: cached.edges.map((e) => ({ ...e })),
  }
}

/**
 * 构建并缓存序列化后的图谱 JSON 与 ETag，供 `/api/graph` 在无变动时 O(1) 完成 304 协商。
 */
export function buildVaultGraphSerialized(
  ctx: VaultCtx,
  opts: { includeArchived?: boolean } = {},
): SerializedVaultGraph {
  const archiveDir = archiveDirOf(ctx)
  const includeArchived = opts.includeArchived ?? false
  const scope = includeArchived ? 'all' : 'active'
  const graphKey = `graph:${archiveDir.toLowerCase()}:${scope}`
  const serKey = `graphSerialized:${archiveDir.toLowerCase()}:${scope}`
  const state = syncVaultNoteIndex(ctx)
  return getDerivedView<SerializedVaultGraph>(state, serKey, (s) => {
    const graph = getDerivedView<VaultGraph>(s, graphKey, (st) =>
      computeVaultGraph(st, archiveDir, includeArchived),
    )
    const body = JSON.stringify(graph)
    return { body, etag: etagOf(body) }
  })
}
