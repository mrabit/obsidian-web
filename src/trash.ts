import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  type Stats,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { writeAtomic } from './atomic.ts'
import { VaultPathError, normalizeNotePath, resolveWithin } from './paths.ts'
import { VaultError, type VaultCtx } from './vault.ts'

function trashDirOf(ctx: VaultCtx): string {
  return join(ctx.snapshots, 'trash')
}

function lstatOrNull(abs: string): Stats | null {
  try {
    return lstatSync(abs)
  } catch {
    return null
  }
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const abs = join(dir, name)
    const st = lstatOrNull(abs)
    if (!st || st.isSymbolicLink()) return []
    if (st.isDirectory()) return walk(abs)
    return st.isFile() ? [abs] : []
  })
}

export function listTrash(ctx: VaultCtx): string[] {
  const dir = trashDirOf(ctx)
  return walk(dir)
    .map((abs) => relative(dir, abs).split(sep).join('/'))
    .sort()
}

/** 回收站和 vault 都只接受站内相对路径，越界、保留目录或符号链接逃逸直接拒绝 */
function safeJoin(root: string, relPath: string, checkExcluded = false): string {
  try {
    return resolveWithin(root, relPath, { checkExcluded })
  } catch (err) {
    if (err instanceof VaultPathError) throw new VaultError(err.message)
    throw err
  }
}

const PREVIEW_MAX_CHARS = 2000

export interface TrashEntry {
  path: string
  preview?: string
  truncated?: boolean
  totalChars?: number
  restored?: boolean
}

function resolveTrashTarget(trashDir: string, relPath: string): { rel: string; src: string } {
  const src = safeJoin(trashDir, relPath)
  const st = lstatOrNull(src)
  if (st && !st.isSymbolicLink() && st.isFile()) {
    return { rel: relative(trashDir, src).split(sep).join('/'), src }
  }
  const normalized = normalizeNotePath(relPath)
  if (normalized !== relPath) {
    const altSrc = safeJoin(trashDir, normalized)
    const altSt = lstatOrNull(altSrc)
    if (altSt && !altSt.isSymbolicLink() && altSt.isFile()) {
      return { rel: relative(trashDir, altSrc).split(sep).join('/'), src: altSrc }
    }
  }
  throw new VaultError(`回收站里没有: ${relPath}`)
}

/**
 * preview 与 restore 互斥且必须显式选择：默认动作含糊会导致「以为还原了其实只预览」。
 */
export function readTrash(ctx: VaultCtx, relPath: string, opts: { preview: boolean }): TrashEntry {
  const { rel, src } = resolveTrashTarget(trashDirOf(ctx), relPath)

  if (opts.preview) {
    const full = readFileSync(src, 'utf8')
    const truncated = full.length > PREVIEW_MAX_CHARS
    return {
      path: rel,
      preview: truncated ? full.slice(0, PREVIEW_MAX_CHARS) : full,
      ...(truncated ? { truncated: true, totalChars: full.length } : {}),
    }
  }

  const dest = safeJoin(ctx.root, rel, true)
  if (existsSync(dest)) throw new VaultError(`目标位置已有同名文件，先移走: ${rel}`)
  mkdirSync(dirname(dest), { recursive: true })
  // 原子还原：临时文件 + rename；copyFileSync 保留权限位
  writeAtomic(dest, (tmp) => copyFileSync(src, tmp))
  unlinkSync(src)
  ctx.onChange?.({ paths: [rel], structural: true })
  return { path: rel, restored: true }
}
