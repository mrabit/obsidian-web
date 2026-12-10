import { existsSync, lstatSync, realpathSync, type Stats } from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { normalizeArchiveDir } from './archive-paths.ts'

/** 不出现在工具视野里的路径（Obsidian 内部目录 / 回收站 / VCS） */
const EXCLUDED_SEGMENTS = new Set(['.obsidian', '.git', '.trash'])

export class VaultPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VaultPathError'
  }
}

/** 归一化笔记路径：反斜杠转正斜杠、去掉前导 ./、缺省补 .md */
export function normalizeNotePath(input: string): string {
  let p = input.trim().replace(/\\/g, '/')
  while (p.startsWith('./')) p = p.slice(2)
  p = normalize(p).replace(/\\/g, '/')
  if (
    p !== '' &&
    p !== '.' &&
    p !== '..' &&
    !p.startsWith('../') &&
    !p.endsWith('/') &&
    !p.endsWith('/.') &&
    !p.toLowerCase().endsWith('.md')
  ) {
    p += '.md'
  }
  return p
}

export function isExcluded(relPath: string): boolean {
  const segments = relPath.split('/')
  return segments.some((s) => s === '' || EXCLUDED_SEGMENTS.has(s.toLowerCase()))
}

function isRelativeEscape(rel: string): boolean {
  return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)
}

function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

/**
 * 校验目标路径（或最近存在的祖先目录）经符号链接解析后仍留在 root 内；
 * checkExcluded=true 时同时拦截通过符号链接跳进 .obsidian/.git/.trash 的路径。
 */
function assertRealPathWithin(
  root: string,
  abs: string,
  rawInput: string,
  checkExcluded: boolean,
): void {
  if (!existsSync(root)) return
  const realRoot = realpathSync(root)

  let cur = abs
  while (true) {
    const lst = lstatOrNull(cur)
    if (lst !== null) {
      let realCur: string
      try {
        realCur = realpathSync(cur)
      } catch {
        throw new VaultPathError(`路径包含失效的符号链接: ${rawInput}`)
      }
      const rel = relative(realRoot, realCur)
      if (isRelativeEscape(rel)) {
        throw new VaultPathError(`路径经符号链接越出目录: ${rawInput}`)
      }
      if (checkExcluded && rel !== '' && isExcluded(rel.split(sep).join('/'))) {
        throw new VaultPathError(`路径经符号链接指向保留目录: ${rawInput}`)
      }
      return
    }
    const parent = dirname(cur)
    if (parent === cur) return
    cur = parent
  }
}

/**
 * 把相对路径安全地解析到 root 之下，拒绝空路径、NUL、绝对路径、尾斜杠、.. 逃逸与符号链接越界。
 */
export function resolveWithin(
  root: string,
  relPath: string,
  opts: { checkExcluded?: boolean } = {},
): string {
  const cleaned = relPath.trim().replace(/\\/g, '/')
  if (!cleaned || cleaned.includes('\0')) {
    throw new VaultPathError(`非法路径: ${relPath}`)
  }
  if (cleaned.startsWith('/') || isAbsolute(cleaned) || isAbsolute(relPath)) {
    throw new VaultPathError(`拒绝绝对路径: ${relPath}`)
  }
  if (cleaned.endsWith('/')) {
    throw new VaultPathError(`文件路径不能以斜杠结尾: ${relPath}`)
  }
  const abs = join(root, cleaned)
  const rel = relative(root, abs)
  if (rel === '' || isRelativeEscape(rel)) {
    throw new VaultPathError(`路径越出目录: ${relPath}`)
  }
  const posixRel = rel.split(sep).join('/')
  if (opts.checkExcluded && isExcluded(posixRel)) {
    throw new VaultPathError(`路径指向保留目录: ${relPath}`)
  }
  assertRealPathWithin(root, abs, relPath, Boolean(opts.checkExcluded))
  return abs
}

/**
 * 把用户给的相对路径校验并归一化为 vault 内绝对路径和规范相对路径。
 * 必须在 normalizeNotePath 之前先对原始输入做校验，避免 `技术/` 之类尾斜杠被静默补成 `技术/.md`。
 */
export function resolveNotePath(vaultRoot: string, relPath: string): { abs: string; rel: string } {
  const cleaned = relPath.trim().replace(/\\/g, '/')
  if (!cleaned || cleaned.includes('\0')) {
    throw new VaultPathError(`非法路径: ${relPath}`)
  }
  if (cleaned.startsWith('/') || isAbsolute(cleaned) || isAbsolute(relPath)) {
    throw new VaultPathError(`拒绝绝对路径: ${relPath}`)
  }
  if (cleaned.endsWith('/') || cleaned === '.' || cleaned.endsWith('/.')) {
    throw new VaultPathError(`笔记路径不能以斜杠结尾: ${relPath}`)
  }
  const normalized = normalizeNotePath(cleaned)
  if (normalized.endsWith('/')) {
    throw new VaultPathError(`笔记路径不能以斜杠结尾: ${relPath}`)
  }
  const abs = join(vaultRoot, normalized)
  const rel = relative(vaultRoot, abs)
  if (rel === '' || isRelativeEscape(rel)) {
    throw new VaultPathError(`路径越出 vault: ${relPath}`)
  }
  const posixRel = rel.split(sep).join('/')
  if (isExcluded(posixRel)) {
    throw new VaultPathError(`路径指向保留目录: ${relPath}`)
  }
  assertRealPathWithin(vaultRoot, abs, relPath, true)
  return { abs, rel: posixRel }
}

/** 把用户给的相对路径解析为 vault 内绝对路径，越界、命中保留目录或符号链接逃逸时抛错 */
export function resolveNote(vaultRoot: string, relPath: string): string {
  return resolveNotePath(vaultRoot, relPath).abs
}

/** 把用户给的相对目录解析为 vault 内绝对目录路径；`.` 或 `./` 指向 vaultRoot */
export function resolveDir(vaultRoot: string, dirPath: string): string {
  const cleaned = dirPath.trim().replace(/\\/g, '/')
  if (!cleaned || cleaned.includes('\0')) {
    throw new VaultPathError(`非法目录路径: ${dirPath}`)
  }
  if (cleaned.startsWith('/') || isAbsolute(cleaned) || isAbsolute(dirPath)) {
    throw new VaultPathError(`拒绝绝对路径: ${dirPath}`)
  }
  const trimmed = cleaned.replace(/\/+$/, '') || '.'
  const abs = join(vaultRoot, trimmed)
  const rel = relative(vaultRoot, abs)
  if (isRelativeEscape(rel)) {
    throw new VaultPathError(`路径越出 vault: ${dirPath}`)
  }
  if (rel !== '') {
    const posixRel = rel.split(sep).join('/')
    if (isExcluded(posixRel)) {
      throw new VaultPathError(`路径指向保留目录: ${dirPath}`)
    }
  }
  assertRealPathWithin(vaultRoot, abs, dirPath, true)
  return abs
}

/** 校验并归一化归档目录相对路径，同时拦截符号链接越界与指向保留目录 */
export function resolveArchiveDir(vaultRoot: string, raw: string): string {
  let normalized: string
  try {
    normalized = normalizeArchiveDir(raw)
  } catch (err) {
    throw new VaultPathError(err instanceof Error ? err.message : String(err))
  }
  resolveDir(vaultRoot, normalized)
  return normalized
}
