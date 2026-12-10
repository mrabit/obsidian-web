import { lstatSync, mkdirSync, renameSync, rmdirSync, statSync, type Stats } from 'node:fs'
import { dirname, relative, sep } from 'node:path'
import { fromArchivePath, isArchivedPath, toArchivePath } from './archive-paths.ts'
import { findBacklinks, type BacklinkEntry } from './backlinks.ts'
import { resolveNotePath } from './paths.ts'
import { VaultError, archiveDirOf, type VaultCtx } from './vault.ts'

export interface ArchiveResult {
  action: 'archive' | 'unarchive'
  from: string
  to: string
  backlinks: BacklinkEntry[]
}

function lstatOrNull(abs: string): Stats | null {
  try {
    return lstatSync(abs)
  } catch {
    return null
  }
}

function statOrNull(abs: string): Stats | null {
  try {
    return statSync(abs)
  } catch {
    return null
  }
}

function assertExistingFile(abs: string, rel: string): void {
  const st = statOrNull(abs)
  if (!st) throw new VaultError(`笔记不存在: ${rel}`, 'NOT_FOUND')
  if (!st.isFile()) throw new VaultError(`路径不是普通文件: ${rel}`)
}

function assertTargetAvailable(abs: string, rel: string): void {
  // 使用 lstatSync 而非 existsSync：连悬空符号链接也视为冲突，绝不静默覆盖
  if (lstatOrNull(abs) !== null) {
    throw new VaultError(`目标已存在: ${rel}`)
  }
}

/** 自底向上清理归档目录内变空的中间子目录，大小写不敏感匹配并停在归档根目录本身（绝不删除归档根目录） */
function cleanupEmptyArchiveSubdirs(startDir: string, vaultRoot: string, archiveDir: string): void {
  const archiveDirLower = archiveDir.toLowerCase()
  let cur = startDir
  while (true) {
    const rel = relative(vaultRoot, cur).split(sep).join('/')
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith('../') ||
      !isArchivedPath(rel, archiveDir) ||
      rel.toLowerCase() === archiveDirLower
    ) {
      break
    }
    try {
      rmdirSync(cur)
    } catch {
      break
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
}

/** 将活跃笔记纯移动到 `<ARCHIVE_DIR>/<原路径>`，不动内容、不删原父目录，返回受影响的活跃反链 */
export function archiveNote(ctx: VaultCtx, path: string): ArchiveResult {
  const { abs: absFrom, rel: relFrom } = resolveNotePath(ctx.root, path)
  assertExistingFile(absFrom, relFrom)

  const archiveDir = archiveDirOf(ctx)
  let rawTo: string
  try {
    rawTo = toArchivePath(relFrom, archiveDir)
  } catch (err) {
    throw new VaultError(err instanceof Error ? err.message : String(err))
  }
  const { abs: absTo, rel: relTo } = resolveNotePath(ctx.root, rawTo)
  assertTargetAvailable(absTo, relTo)

  const backlinks = findBacklinks(ctx, relFrom, { includeArchived: false })
  mkdirSync(dirname(absTo), { recursive: true })
  renameSync(absFrom, absTo)
  ctx.onChange?.({ paths: [relFrom, relTo], structural: true })

  return { action: 'archive', from: relFrom, to: relTo, backlinks }
}

/** 将归档目录内的笔记还原回原相对路径，并清理归档目录内变空的中间子目录 */
export function unarchiveNote(ctx: VaultCtx, path: string): ArchiveResult {
  const { abs: absFrom, rel: relFrom } = resolveNotePath(ctx.root, path)
  assertExistingFile(absFrom, relFrom)

  const archiveDir = archiveDirOf(ctx)
  let rawTo: string
  try {
    rawTo = fromArchivePath(relFrom, archiveDir)
  } catch (err) {
    throw new VaultError(err instanceof Error ? err.message : String(err))
  }
  const { abs: absTo, rel: relTo } = resolveNotePath(ctx.root, rawTo)
  assertTargetAvailable(absTo, relTo)

  const backlinks = findBacklinks(ctx, relFrom, { includeArchived: true })
  mkdirSync(dirname(absTo), { recursive: true })
  renameSync(absFrom, absTo)
  cleanupEmptyArchiveSubdirs(dirname(absFrom), ctx.root, archiveDir)
  ctx.onChange?.({ paths: [relFrom, relTo], structural: true })

  return { action: 'unarchive', from: relFrom, to: relTo, backlinks }
}
