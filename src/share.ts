import { createHash, createHmac } from 'node:crypto'
import type { Token } from 'marked'
import { getDerivedView, syncVaultNoteIndex } from './note-index.ts'
import { resolveVaultAssetPath, resolveWikiAssetPath } from './note-links.ts'
import { EMBED_IMAGE_EXT_RE, createTagMarked, walkMarkedTokens } from './tag-syntax.ts'
import { extractFrontmatter, readNote, type VaultCtx } from './vault.ts'

/** 访客分享令牌格式：HMAC-SHA256 截断前 32 位小写十六进制（与 MD5 同长度） */
export const SHARE_TOKEN_RE = /^[a-f0-9]{32}$/

const shareAssetLexer = createTagMarked()

export interface AllowedShareAssets {
  /** 不含路径的 `![[a.png]]` 嵌入文件名（小写） */
  names: Set<string>
  /** 已按当前笔记目录归一化的 vault 相对图片路径（`![[dir/a.png]]` / `![alt](./a.png)`） */
  paths: Set<string>
}

/**
 * 基于 SHARE_SECRET 与笔记相对路径生成稳定的 32 位 hex 分享令牌。
 * 不落库、无状态，同一路径在同一 secret 下永远生成同一令牌；轮换 secret 即全量失效。
 */
export function shareTokenOf(relPath: string, secret: string): string {
  return createHmac('sha256', secret).update(relPath, 'utf8').digest('hex').slice(0, 32)
}

function secretCacheKey(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 在增量索引上按 token 做 O(1) 反查笔记相对路径（涵盖活跃与归档笔记）。
 * 派生映射随 vault revision 自动重建，缓存键仅存 secret 摘要而不存原文。
 */
export function resolveShareToken(ctx: VaultCtx, secret: string, token: string): string | null {
  if (!SHARE_TOKEN_RE.test(token)) return null
  const state = syncVaultNoteIndex(ctx)
  const key = `shareTokens:${secretCacheKey(secret)}`
  const tokenMap = getDerivedView(state, key, (s) => {
    const map = new Map<string, string>()
    for (const relPath of s.notes.keys()) {
      map.set(shareTokenOf(relPath, secret), relPath)
    }
    return map
  })
  return tokenMap.get(token) ?? null
}

/**
 * 将通过存在性校验的相对路径归一化为索引里的真实大小写路径，
 * 避免大小写不敏感文件系统（如 macOS）下手动传非规范大小写路径生成无法反查的令牌。
 */
export function findCanonicalNotePath(ctx: VaultCtx, relPath: string): string | null {
  const state = syncVaultNoteIndex(ctx)
  if (state.notes.has(relPath)) return relPath
  const lower = relPath.toLowerCase()
  for (const candidate of state.notes.keys()) {
    if (candidate.toLowerCase() === lower) return candidate
  }
  return null
}

/**
 * 提取单篇笔记正文中通过 Markdown/Obsidian 语法显式引用的图片白名单。
 * 与主站共用同一套 marked 词法实例与路径归一化函数，忽略原始 HTML `<img>` 与外链。
 */
export function collectAllowedShareAssets(markdown: string, notePath: string): AllowedShareAssets {
  const names = new Set<string>()
  const paths = new Set<string>()
  const { rest } = extractFrontmatter(markdown)
  const tokens = shareAssetLexer.lexer(rest) as unknown as Token[]

  walkMarkedTokens(tokens, (generic) => {
    if (generic.type === 'wikiembed') {
      const target = String(generic.target ?? '')
        .trim()
        .replace(/\\/g, '/')
      if (!target || !EMBED_IMAGE_EXT_RE.test(target)) return
      if (!target.includes('/')) {
        names.add(target.toLowerCase())
      } else {
        const normalized = resolveWikiAssetPath(target, notePath)
        if (normalized) paths.add(normalized)
      }
      return
    }
    if (generic.type === 'image') {
      const href = typeof generic.href === 'string' ? generic.href : ''
      const normalized = resolveVaultAssetPath(href, notePath)
      if (normalized) paths.add(normalized)
      // 不递归 alt 文本内的伪嵌入语法，与反链收集口径一致
      return false
    }
  })

  return { names, paths }
}

/**
 * 按 note-index 的 revision 懒缓存单篇笔记的图片白名单，
 * 避免多图笔记并发请求 /share/<token>/asset 时重复读盘与词法解析。
 */
export function getAllowedShareAssets(ctx: VaultCtx, notePath: string): AllowedShareAssets | null {
  const state = syncVaultNoteIndex(ctx)
  if (!state.notes.has(notePath)) return null
  const cache = getDerivedView(state, 'shareAssets', () => new Map<string, AllowedShareAssets>())
  const cached = cache.get(notePath)
  if (cached) return cached
  let content: string
  try {
    content = readNote(ctx, notePath).content ?? ''
  } catch {
    return null
  }
  const allowed = collectAllowedShareAssets(content, notePath)
  cache.set(notePath, allowed)
  return allowed
}
