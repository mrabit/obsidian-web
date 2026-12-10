/** 默认归档目录名（相对 vault 根目录） */
export const DEFAULT_ARCHIVE_DIR = 'Archive'

/** 保留目录段（与 src/paths.ts 保持同一集合，不依赖 node:path 以便前后端共用） */
const EXCLUDED_SEGMENTS = new Set(['.obsidian', '.git', '.trash'])

/**
 * 词法归一化并校验归档目录相对路径（前后端共用，无 Node 内置依赖）：
 * - 去除首尾空白、反斜杠转正斜杠、剥离前导 `./` 与首尾 `/`
 * - 拒绝空串、`.`、`..`、NUL、绝对路径及 `.obsidian`/`.git`/`.trash`
 */
export function normalizeArchiveDir(raw: string): string {
  if (raw.includes('\0')) {
    throw new Error(`非法归档目录: ${raw}`)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('归档目录不能为空')
  }
  const slashNorm = trimmed.replace(/\\/g, '/')
  if (slashNorm.startsWith('/') || /^[a-zA-Z]:/.test(slashNorm)) {
    throw new Error(`归档目录不能是绝对路径: ${raw}`)
  }
  let stripped = slashNorm
  while (stripped.startsWith('./')) stripped = stripped.slice(2)
  stripped = stripped.replace(/\/+$/, '')
  if (!stripped || stripped === '.') {
    throw new Error(`非法归档目录: ${raw}`)
  }
  const segments = stripped.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(`非法归档目录: ${raw}`)
    }
    if (EXCLUDED_SEGMENTS.has(seg.toLowerCase())) {
      throw new Error(`归档目录不能包含保留目录: ${raw}`)
    }
  }
  return segments.join('/')
}

/** 轻量清洗相对路径前缀与分隔符（用于前缀判定，不修改业务路径） */
function cleanRelForPrefix(relPath: string): string {
  let p = relPath.trim().replace(/\\/g, '/')
  while (p.startsWith('./')) p = p.slice(2)
  return p.replace(/^\/+/, '').replace(/\/+$/, '')
}

/** 判定给定 vault 相对路径是否等于归档目录或位于其内部（大小写不敏感按目录段匹配） */
export function isArchivedPath(relPath: string, archiveDir = DEFAULT_ARCHIVE_DIR): boolean {
  const dirLower = normalizeArchiveDir(archiveDir).toLowerCase()
  const relLower = cleanRelForPrefix(relPath).toLowerCase()
  if (!relLower) return false
  return relLower === dirLower || relLower.startsWith(`${dirLower}/`)
}

/** 将活跃笔记相对路径映射为归档目录内相对路径；若已在归档目录内则抛错 */
export function toArchivePath(relPath: string, archiveDir = DEFAULT_ARCHIVE_DIR): string {
  const dir = normalizeArchiveDir(archiveDir)
  const rel = cleanRelForPrefix(relPath)
  if (!rel) {
    throw new Error(`非法笔记路径: ${relPath}`)
  }
  if (isArchivedPath(rel, dir)) {
    throw new Error(`笔记已在归档目录中: ${rel}`)
  }
  return `${dir}/${rel}`
}

/** 将归档目录内的笔记相对路径还原为原相对路径；若不在归档目录内或缺少子路径则抛错 */
export function fromArchivePath(relPath: string, archiveDir = DEFAULT_ARCHIVE_DIR): string {
  const dir = normalizeArchiveDir(archiveDir)
  const rel = cleanRelForPrefix(relPath)
  const dirLower = dir.toLowerCase()
  const relLower = rel.toLowerCase()
  if (!relLower.startsWith(`${dirLower}/`)) {
    throw new Error(`笔记不在归档目录中（请传入归档目录内的完整路径）: ${relPath}`)
  }
  const dirSegmentCount = dir.split('/').length
  const restored = rel.split('/').slice(dirSegmentCount).join('/')
  if (!restored) {
    throw new Error(`笔记不在归档目录中（请传入归档目录内的完整路径）: ${relPath}`)
  }
  return restored
}

/**
 * 统一的归档可见性判定（供 listNotes / searchNotes / ripgrep 共用）：
 * 若显式传入的 `dir` 等于归档目录或位于其内部，无论 `includeArchived` 省略还是为 `false`，一律视为包含归档。
 */
export function effectiveIncludeArchived(
  opts: { includeArchived?: boolean; dir?: string },
  archiveDir = DEFAULT_ARCHIVE_DIR,
): boolean {
  if (opts.includeArchived) return true
  if (opts.dir !== undefined && isArchivedPath(opts.dir, archiveDir)) return true
  return false
}
