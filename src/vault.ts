import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
  type Stats,
} from 'node:fs'
import { dirname, join, matchesGlob, relative, sep } from 'node:path'
import { Document, Scalar, YAMLMap, isMap, parse, parseDocument } from 'yaml'
import {
  DEFAULT_ARCHIVE_DIR,
  effectiveIncludeArchived,
  isArchivedPath,
  normalizeArchiveDir,
} from './archive-paths.ts'
import { writeAtomic } from './atomic.ts'
import { etagOf } from './hash.ts'
import { isExcluded, resolveDir, resolveNotePath } from './paths.ts'
import { SnapshotStore, type SnapshotRecord } from './snapshot.ts'

/** 一次写入最多允许缩到原体积的这个比例，超出需显式 allowShrink */
const SHRINK_GUARD_RATIO = 0.5

/** 合法的单行顶层无引号 YAML 键名：禁止换行/制表/冒号/注释符/流式指示符、首尾空白及 YAML 起始指示符 */
export const VALID_YAML_KEY_RE =
  /^(?!\.\.\.$)(?![\s\-?:,[\]{}#&*!|>'"%@`])[^\r\n\t:#[\]{},]+(?<!\s)$/

const YAML_NUMBER_RE =
  /^(?:[+-]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|0[xXoObB][0-9a-fA-F_]+)$/
const YAML_KEYWORD_RE = /^(?:true|false|null|~|yes|no|on|off|y|n|[+-]?\.inf|\.nan)$/i

export type VaultErrorCode = 'NOT_FOUND'

export class VaultError extends Error {
  readonly code?: VaultErrorCode

  constructor(message: string, code?: VaultErrorCode) {
    super(message)
    this.name = 'VaultError'
    this.code = code
  }
}

export interface VaultChangeNotice {
  paths: string[]
  structural: boolean
}

export interface VaultCtx {
  root: string
  snapshots: string
  archiveDir?: string
  onChange?: (event: VaultChangeNotice) => void
}

/** 统一读取并归一化上下文中的归档目录（缺省回退 Archive） */
export function archiveDirOf(ctx: VaultCtx): string {
  if (ctx.archiveDir === undefined) return DEFAULT_ARCHIVE_DIR
  try {
    return normalizeArchiveDir(ctx.archiveDir)
  } catch (err) {
    throw new VaultError(err instanceof Error ? err.message : String(err))
  }
}

export interface Heading {
  level: number
  text: string
  line: number
}

export interface NoteListEntry {
  path: string
  bytes: number
  mtime: string
}

/** 内部用的带 stat 列表：ino/ctime 是廉价变更信号，仅供标签索引，不对外暴露 */
export interface NoteListStatEntry extends NoteListEntry {
  /** inode：原子替换（临时文件 + rename）会换 inode */
  ino: number
  /** ctime：任何元数据/内容改动都会刷新，且 utimesSync 改不回去，是 mtime 的兜底 */
  ctimeMs: number
  /** mtime 的毫秒时间戳：免去调用方对 ISO 字符串反复 Date.parse */
  mtimeMs: number
}

export interface ReadResult {
  path: string
  etag: string
  size: number
  totalLines: number
  archived: boolean
  lineRange?: { start: number; end: number }
  content?: string
  frontmatter?: Record<string, unknown>
  outline: Heading[]
}

function storeOf(ctx: VaultCtx): SnapshotStore {
  return new SnapshotStore(ctx.snapshots, ctx.root)
}

function readText(abs: string): string {
  return readFileSync(abs, 'utf8')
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

export interface ExtractedFrontmatter {
  bom: string
  hasBlock: boolean
  yaml: string
  rest: string
}

/**
 * 提取标准 YAML frontmatter（兼容可选前导 UTF-8 BOM，严格以 `---` 换行起始，拒绝 `---js` 等可执行语言标识）。
 */
export function extractFrontmatter(content: string): ExtractedFrontmatter {
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = bom ? content.slice(1) : content
  const emptyMatch = /^---\r?\n---(?:\r?\n|$)/.exec(body)
  if (emptyMatch) {
    return { bom, hasBlock: true, yaml: '', rest: body.slice(emptyMatch[0].length) }
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)
  if (match) {
    return { bom, hasBlock: true, yaml: match[1], rest: body.slice(match[0].length) }
  }
  return { bom, hasBlock: false, yaml: '', rest: body }
}

/** 解析 frontmatter；仅用纯 YAML 解析器（无 eval），YAML 坏掉时降级为 `{}` 不阻断读写 */
export function parseFrontmatter(content: string): Record<string, unknown> {
  const { hasBlock, yaml } = extractFrontmatter(content)
  if (!hasBlock || yaml.trim() === '') return {}
  try {
    const data: unknown = parse(yaml)
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * 为易被 YAML 1.1 解析器误判的字符串（如 `on`、`yes`、`123`、`---`）显式加双引号，
 * 递归覆盖数组与嵌套对象，同时保留日期与普通词的简洁无引号风格。
 */
function createYamlValueNode(doc: Document, value: unknown): unknown {
  if (typeof value === 'string') {
    const node = doc.createNode(value)
    if (
      node instanceof Scalar &&
      (YAML_KEYWORD_RE.test(value) ||
        YAML_NUMBER_RE.test(value) ||
        value === '---' ||
        value === '...')
    ) {
      node.type = Scalar.QUOTE_DOUBLE
    }
    return node
  }
  if (Array.isArray(value)) {
    return doc.createNode(value.map((item) => createYamlValueNode(doc, item)))
  }
  if (value !== null && typeof value === 'object') {
    const map = new YAMLMap<string, unknown>()
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        map.set(k, createYamlValueNode(doc, v))
      }
    }
    return map
  }
  return doc.createNode(value)
}

function formatYamlComment(raw: string | null | undefined): string[] {
  if (!raw) return []
  return raw.split('\n').map((line) => (line === '' ? '#' : `#${line}`))
}

/**
 * AST 级修改 frontmatter：保留注释、空行、原有日期字面量与未改动字段的格式。
 * 支持同时设置多个字段、删除多个字段；若原有 YAML 已损坏则明确报错拒绝破坏原文件。
 */
function patchFrontmatterContent(
  content: string,
  ops: { set?: Record<string, unknown>; remove?: string[] },
): string {
  const setEntries = Object.entries(ops.set ?? {})
  const removeKeys = ops.remove ?? []
  const { bom, hasBlock, yaml, rest } = extractFrontmatter(content)

  if (!hasBlock && setEntries.length === 0) {
    return content
  }

  let doc: Document
  if (hasBlock && yaml.trim() !== '') {
    doc = parseDocument(yaml)
    if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents))) {
      throw new VaultError('frontmatter 的 YAML 格式已损坏，请先用 notes_replace 修复后再修改字段')
    }
    if (doc.contents === null && setEntries.length > 0) {
      doc.contents = doc.createNode({})
    }
  } else {
    doc = new Document({})
  }

  for (const [k, v] of setEntries) {
    doc.set(k, createYamlValueNode(doc, v))
  }
  if (isMap(doc.contents)) {
    for (const k of removeKeys) {
      doc.delete(k)
    }
  }

  const isEmptyMap =
    doc.contents === null || (isMap(doc.contents) && doc.contents.items.length === 0)
  if (isEmptyMap) {
    const commentLines = [
      ...formatYamlComment(doc.commentBefore),
      ...formatYamlComment(doc.comment),
    ]
    if (commentLines.length > 0) {
      return `${bom}---\n${commentLines.join('\n')}\n---\n${rest}`
    }
    return hasBlock ? `${bom}---\n---\n${rest}` : content
  }
  const rendered = doc.toString({ lineWidth: 0 }).trimEnd()
  return `${bom}---\n${rendered}\n---\n${rest}`
}

function isClosingFence(line: string, fenceChar: '`' | '~', fenceLen: number): boolean {
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ') i++
  let count = 0
  while (i < line.length && line[i] === fenceChar) {
    count++
    i++
  }
  if (count < fenceLen) return false
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++
  return i === line.length
}

function outlineOf(content: string): Heading[] {
  const out: Heading[] = []
  const lines = content.split('\n')
  let startLine = 0
  // 跳过开头 frontmatter 块（兼容可选 BOM），避免把 YAML 里的 `# 注释` 误判成 H1 标题
  const fmMatch = /^\uFEFF?---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/.exec(content)
  if (fmMatch) {
    startLine = fmMatch[0].split('\n').length - (fmMatch[0].endsWith('\n') ? 1 : 0)
  }

  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '')
    if (fenceChar === null) {
      // CommonMark：围栏前最多 3 空格缩进（4+ 空格为缩进代码块）；反引号围栏 info string 不能含反引号
      const open = /^ {0,3}(?:(`{3,})[^`]*$|(~{3,}))/.exec(line)
      if (open) {
        const fence = open[1] ?? open[2]
        fenceChar = fence[0] as '`' | '~'
        fenceLen = fence.length
        continue
      }
    } else {
      if (isClosingFence(line, fenceChar, fenceLen)) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }
    // CommonMark：ATX 标题可选闭合 `#` 前必须有空白，避免 `## C#` 被剥成 `C`
    const m = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line)
    if (m) out.push({ level: m[1].length, text: m[2], line: i + 1 })
  }
  return out
}

/** 写文件前统一走这里：留快照 → 落盘 → 落盘成功才截断旧快照 */
function persist(ctx: VaultCtx, abs: string, rel: string, content: string): string | null {
  const store = storeOf(ctx)
  const id = store.save(abs, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeAtomic(abs, (tmp) => writeFileSync(tmp, content, 'utf8'))
  // 写失败时不能动快照历史：截断放这里而不是 save() 里
  store.trim(rel)
  return id
}

/** 按真实内容行切分（忽略文件末尾终止换行符产生的空元素），保证 readNote 与 replaceLines 行数口径一致 */
function splitContentLines(content: string): { lines: string[]; hasTrailingNewline: boolean } {
  if (content === '') return { lines: [], hasTrailingNewline: false }
  const hasTrailingNewline = content.endsWith('\n')
  const raw = content.split('\n')
  return { lines: hasTrailingNewline ? raw.slice(0, -1) : raw, hasTrailingNewline }
}

export function readNote(
  ctx: VaultCtx,
  path: string,
  opts: { outlineOnly?: boolean; startLine?: number; endLine?: number } = {},
): ReadResult {
  const { abs, rel } = resolveNotePath(ctx.root, path)
  assertExistingFile(abs, rel)
  const content = readText(abs)
  const { lines } = splitContentLines(content)
  const totalLines = lines.length
  const base: ReadResult = {
    path: rel,
    etag: etagOf(content),
    size: Buffer.byteLength(content, 'utf8'),
    totalLines,
    archived: isArchivedPath(rel, archiveDirOf(ctx)),
    outline: outlineOf(content),
  }
  if (opts.outlineOnly) return base
  const frontmatter = parseFrontmatter(content)
  if (opts.startLine !== undefined || opts.endLine !== undefined) {
    const start = opts.startLine ?? 1
    if (
      !Number.isInteger(start) ||
      start < 1 ||
      (opts.endLine !== undefined && (!Number.isInteger(opts.endLine) || opts.endLine < 1))
    ) {
      throw new VaultError(`非法行号区间: ${start}-${opts.endLine ?? totalLines}`)
    }
    if (opts.endLine !== undefined && opts.endLine < start) {
      throw new VaultError(`非法行号区间: ${start}-${opts.endLine}`)
    }
    if (totalLines === 0 || start > totalLines) {
      throw new VaultError(
        `行号越界: 文件共 ${totalLines} 行，请求 ${start}-${opts.endLine ?? totalLines}`,
      )
    }
    const clampedEnd = Math.min(opts.endLine ?? totalLines, totalLines)
    const slice = lines.slice(start - 1, clampedEnd).join('\n')
    return {
      ...base,
      content: slice,
      frontmatter,
      lineRange: { start, end: clampedEnd },
    }
  }
  return { ...base, content, frontmatter }
}

export interface ListNotesOptions {
  dir?: string
  glob?: string
  limit?: number
  includeArchived?: boolean
  onlyArchived?: boolean
}

function isArchiveAncestorDir(relDir: string, archiveDir: string): boolean {
  const dirLower = archiveDir.toLowerCase()
  const relLower = relDir.toLowerCase()
  return dirLower.startsWith(`${relLower}/`)
}

export function listNotes(ctx: VaultCtx, opts: ListNotesOptions = {}): NoteListEntry[] {
  return listNotesStat(ctx, opts).map(({ path, bytes, mtime }) => ({ path, bytes, mtime }))
}

/**
 * 带 stat 元数据的笔记列表。ino/ctimeMs 只用于内部廉价变更检测（标签索引缓存），
 * 不要直接透出到 HTTP/MCP 响应——那会把宿主机文件系统信息暴露给调用方。
 */
export function listNotesStat(ctx: VaultCtx, opts: ListNotesOptions = {}): NoteListStatEntry[] {
  if (opts.onlyArchived && opts.includeArchived === false) {
    throw new VaultError('onlyArchived=true 与 includeArchived=false 不能同时使用')
  }
  const archiveDir = archiveDirOf(ctx)
  const limit = opts.limit ?? 2000
  const start = opts.dir ? resolveDir(ctx.root, opts.dir) : ctx.root
  if (!existsSync(start) || !statSync(start).isDirectory()) {
    throw new VaultError(`目录不存在或不是目录: ${opts.dir ?? '.'}`)
  }
  const startRel = relative(ctx.root, start).split(sep).join('/')
  const includeArchived = effectiveIncludeArchived(
    { includeArchived: opts.includeArchived || opts.onlyArchived, dir: startRel || undefined },
    archiveDir,
  )
  const onlyArchived = Boolean(opts.onlyArchived)
  const shouldEnterDir = (rel: string): boolean => {
    if (!includeArchived && isArchivedPath(rel, archiveDir)) return false
    if (
      onlyArchived &&
      !isArchivedPath(rel, archiveDir) &&
      !isArchiveAncestorDir(rel, archiveDir)
    ) {
      return false
    }
    return true
  }
  const shouldIncludeFile = (rel: string): boolean => {
    const archived = isArchivedPath(rel, archiveDir)
    if (!includeArchived && archived) return false
    if (onlyArchived && !archived) return false
    return true
  }

  const out: NoteListStatEntry[] = []
  const walk = (absDir: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      // 并发删目录或个别子目录无权限时跳过该分支，不让单目录异常拖垮全库列举
      return
    }
    if (Number.isFinite(limit)) {
      entries.sort((a, b) => a.name.localeCompare(b.name))
    }
    for (const entry of entries) {
      if (out.length >= limit) return
      // 跳过符号链接：避免悬空软链崩溃、循环软链死递归及借软链越界扫描
      if (entry.isSymbolicLink()) continue
      const name = entry.name
      const abs = join(absDir, name)
      const rel = relative(ctx.root, abs).split(sep).join('/')
      if (isExcluded(rel)) continue
      if (entry.isDirectory()) {
        if (shouldEnterDir(rel)) walk(abs)
        continue
      }
      const isKnownFile = entry.isFile()
      const isUnknownType =
        !isKnownFile &&
        !entry.isBlockDevice() &&
        !entry.isCharacterDevice() &&
        !entry.isFIFO() &&
        !entry.isSocket()
      if (isKnownFile) {
        if (!name.toLowerCase().endsWith('.md')) continue
        if (!shouldIncludeFile(rel)) continue
        if (opts.glob && !matchesGlob(rel, opts.glob)) continue
        const st = lstatOrNull(abs)
        if (!st || st.isSymbolicLink() || !st.isFile()) continue
        out.push({
          path: rel,
          bytes: st.size,
          mtime: st.mtime.toISOString(),
          ino: st.ino,
          ctimeMs: st.ctimeMs,
          mtimeMs: st.mtimeMs,
        })
      } else if (isUnknownType) {
        // 兼容返回 DT_UNKNOWN 的文件系统（部分 XFS ftype=0 / NFS / SMB / FUSE 挂载卷）
        const st = lstatOrNull(abs)
        if (!st || st.isSymbolicLink()) continue
        if (st.isDirectory()) {
          if (shouldEnterDir(rel)) walk(abs)
        } else if (st.isFile() && name.toLowerCase().endsWith('.md')) {
          if (!shouldIncludeFile(rel)) continue
          if (opts.glob && !matchesGlob(rel, opts.glob)) continue
          out.push({
            path: rel,
            bytes: st.size,
            mtime: st.mtime.toISOString(),
            ino: st.ino,
            ctimeMs: st.ctimeMs,
            mtimeMs: st.mtimeMs,
          })
        }
      }
    }
  }
  walk(start)
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

export interface WriteResult {
  path: string
  etag: string
  size: number
  changedBytes: number
  snapshotId: string | null
  removed?: string
}

export function replaceInNote(
  ctx: VaultCtx,
  path: string,
  opts: { oldStr: string; newStr: string; all?: boolean; etag?: string },
): WriteResult {
  if (opts.oldStr === '') throw new VaultError('oldStr 不能为空')
  const { abs, rel } = resolveNotePath(ctx.root, path)
  assertExistingFile(abs, rel)
  const before = readText(abs)
  if (opts.etag !== undefined && etagOf(before) !== opts.etag) {
    throw new VaultError(`etag 不匹配，文件已被改动；请重新读取后再写`)
  }
  const count = before.split(opts.oldStr).length - 1
  if (count === 0) throw new VaultError(`未命中: 目标串在文件中不存在`)
  if (count > 1 && !opts.all) {
    throw new VaultError(`命中 ${count} 处，替换会有歧义；请给出更长的唯一上下文，或传 all=true`)
  }
  // 用 split/join 而非 String.replace：后者的 newStr 会解释 $&、$' 等替换模式
  const after = opts.all
    ? before.split(opts.oldStr).join(opts.newStr)
    : before.slice(0, before.indexOf(opts.oldStr)) +
      opts.newStr +
      before.slice(before.indexOf(opts.oldStr) + opts.oldStr.length)
  const snapshotId = persist(ctx, abs, rel, after)
  ctx.onChange?.({ paths: [rel], structural: false })
  return {
    path: rel,
    etag: etagOf(after),
    size: Buffer.byteLength(after, 'utf8'),
    changedBytes: Buffer.byteLength(after, 'utf8') - Buffer.byteLength(before, 'utf8'),
    snapshotId,
  }
}

export function replaceLines(
  ctx: VaultCtx,
  path: string,
  opts: { startLine: number; endLine: number; newStr: string; etag?: string },
): WriteResult {
  const { abs, rel } = resolveNotePath(ctx.root, path)
  assertExistingFile(abs, rel)
  const before = readText(abs)
  if (opts.etag !== undefined && etagOf(before) !== opts.etag) {
    throw new VaultError(`etag 不匹配，文件已被改动；请重新读取后再写`)
  }
  const { lines, hasTrailingNewline } = splitContentLines(before)
  if (
    !Number.isInteger(opts.startLine) ||
    !Number.isInteger(opts.endLine) ||
    opts.startLine < 1 ||
    opts.endLine < opts.startLine ||
    opts.endLine > lines.length
  ) {
    throw new VaultError(
      `行号越界: 文件共 ${lines.length} 行，请求 ${opts.startLine}-${opts.endLine}`,
    )
  }
  const removedLines = lines.slice(opts.startLine - 1, opts.endLine)
  const removed = removedLines.join('\n')
  const replacement = opts.newStr === '' ? [] : opts.newStr.replace(/\r?\n$/, '').split('\n')
  const nextLines = [
    ...lines.slice(0, opts.startLine - 1),
    ...replacement,
    ...lines.slice(opts.endLine),
  ]
  const after =
    nextLines.length === 0 ? '' : nextLines.join('\n') + (hasTrailingNewline ? '\n' : '')
  const snapshotId = persist(ctx, abs, rel, after)
  ctx.onChange?.({ paths: [rel], structural: false })
  return {
    path: rel,
    etag: etagOf(after),
    size: Buffer.byteLength(after, 'utf8'),
    changedBytes: Buffer.byteLength(after, 'utf8') - Buffer.byteLength(before, 'utf8'),
    snapshotId,
    removed: removed + (removedLines.length ? '\n' : ''),
  }
}

export function appendNote(
  ctx: VaultCtx,
  path: string,
  opts: { content: string; etag?: string },
): WriteResult {
  const { abs, rel } = resolveNotePath(ctx.root, path)
  const st = statOrNull(abs)
  if (st && !st.isFile()) throw new VaultError(`路径不是普通文件: ${rel}`)
  const before = st ? readText(abs) : ''
  if (opts.etag !== undefined && etagOf(before) !== opts.etag) {
    throw new VaultError(`etag 不匹配，文件已被改动；请重新读取后再写`)
  }
  const sepStr = before === '' || before.endsWith('\n') ? '' : '\n'
  const after = before + sepStr + opts.content
  const snapshotId = persist(ctx, abs, rel, after)
  ctx.onChange?.({ paths: [rel], structural: st === null })
  return {
    path: rel,
    etag: etagOf(after),
    size: Buffer.byteLength(after, 'utf8'),
    changedBytes: Buffer.byteLength(opts.content, 'utf8') + sepStr.length,
    snapshotId,
  }
}

export function writeNote(
  ctx: VaultCtx,
  path: string,
  opts: {
    content: string
    mode: 'create' | 'overwrite'
    etag?: string
    allowShrink?: boolean
  },
): WriteResult {
  const { abs, rel } = resolveNotePath(ctx.root, path)
  const st = statOrNull(abs)
  const exists = st !== null
  if (opts.mode === 'create' && exists) throw new VaultError(`文件已存在: ${rel}`)
  if (opts.mode === 'overwrite' && !exists) throw new VaultError(`文件不存在: ${rel}`)
  if (st && !st.isFile()) throw new VaultError(`路径不是普通文件: ${rel}`)

  let before = ''
  if (exists) {
    before = readText(abs)
    if (!opts.etag) {
      throw new VaultError(`覆盖已有文件必须带 etag（先用 notes_read 读取）`)
    }
    if (etagOf(before) !== opts.etag) {
      throw new VaultError(`etag 不匹配，文件已被改动；请重新读取后再写`)
    }
    const beforeBytes = Buffer.byteLength(before, 'utf8')
    const afterBytes = Buffer.byteLength(opts.content, 'utf8')
    if (!opts.allowShrink && beforeBytes > 0 && afterBytes < beforeBytes * SHRINK_GUARD_RATIO) {
      throw new VaultError(
        `拒绝写入: 体积缩小到原文件的 ${Math.round((afterBytes / beforeBytes) * 100)}%` +
          `（${afterBytes}B / ${beforeBytes}B）。` +
          `这是整篇内容被误覆盖的典型信号；确认无误请显式传 allowShrink=true`,
      )
    }
  }
  const snapshotId = persist(ctx, abs, rel, opts.content)
  ctx.onChange?.({ paths: [rel], structural: opts.mode === 'create' })
  return {
    path: rel,
    etag: etagOf(opts.content),
    size: Buffer.byteLength(opts.content, 'utf8'),
    changedBytes: Buffer.byteLength(opts.content, 'utf8') - Buffer.byteLength(before, 'utf8'),
    snapshotId,
  }
}

export function patchFrontmatter(
  ctx: VaultCtx,
  path: string,
  opts: { set?: Record<string, unknown>; remove?: string[]; etag?: string },
): WriteResult {
  const setEntries = Object.entries(opts.set ?? {})
  const removeKeys = opts.remove ?? []
  if (setEntries.length === 0 && removeKeys.length === 0) {
    throw new VaultError('至少需要提供一个要设置或删除的 frontmatter 字段')
  }
  const setKeySet = new Set<string>()
  for (const [k, v] of setEntries) {
    if (!VALID_YAML_KEY_RE.test(k)) {
      throw new VaultError(`非法的 frontmatter 键名: ${k}`)
    }
    if (v === undefined) {
      throw new VaultError(`frontmatter 字段 ${k} 的 value 不能为空`)
    }
    setKeySet.add(k)
  }
  const conflicts: string[] = []
  for (const k of removeKeys) {
    if (!VALID_YAML_KEY_RE.test(k)) {
      throw new VaultError(`非法的 frontmatter 键名: ${k}`)
    }
    if (setKeySet.has(k)) conflicts.push(k)
  }
  if (conflicts.length > 0) {
    throw new VaultError(`frontmatter 字段不能同时设置和删除: ${conflicts.join(', ')}`)
  }
  const { abs, rel } = resolveNotePath(ctx.root, path)
  assertExistingFile(abs, rel)
  const before = readText(abs)
  if (opts.etag !== undefined && etagOf(before) !== opts.etag) {
    throw new VaultError(`etag 不匹配，文件已被改动；请重新读取后再写`)
  }
  const after = patchFrontmatterContent(before, { set: opts.set, remove: removeKeys })
  if (after === before) {
    return {
      path: rel,
      etag: etagOf(before),
      size: Buffer.byteLength(before, 'utf8'),
      changedBytes: 0,
      snapshotId: null,
    }
  }
  const snapshotId = persist(ctx, abs, rel, after)
  ctx.onChange?.({ paths: [rel], structural: false })
  return {
    path: rel,
    etag: etagOf(after),
    size: Buffer.byteLength(after, 'utf8'),
    changedBytes: Buffer.byteLength(after, 'utf8') - Buffer.byteLength(before, 'utf8'),
    snapshotId,
  }
}

export function setFrontmatterKey(
  ctx: VaultCtx,
  path: string,
  opts: { key: string; value: unknown; etag?: string },
): WriteResult {
  const set = Object.create(null) as Record<string, unknown>
  set[opts.key] = opts.value
  return patchFrontmatter(ctx, path, { set, etag: opts.etag })
}

export function moveNote(ctx: VaultCtx, from: string, to: string): { from: string; to: string } {
  const { abs: absFrom, rel: relFrom } = resolveNotePath(ctx.root, from)
  const { abs: absTo, rel: relTo } = resolveNotePath(ctx.root, to)
  assertExistingFile(absFrom, relFrom)
  if (existsSync(absTo)) throw new VaultError(`目标已存在: ${relTo}`)
  mkdirSync(dirname(absTo), { recursive: true })
  renameSync(absFrom, absTo)
  ctx.onChange?.({ paths: [relFrom, relTo], structural: true })
  return { from: relFrom, to: relTo }
}

export function deleteNote(ctx: VaultCtx, path: string): { path: string; trashPath: string } {
  const { abs, rel } = resolveNotePath(ctx.root, path)
  assertExistingFile(abs, rel)
  storeOf(ctx).moveToTrash(abs, rel)
  unlinkSync(abs)
  ctx.onChange?.({ paths: [rel], structural: true })
  // 返回相对回收站路径，避免透出容器/宿主机绝对路径，且可直接传给 notes_trash
  return { path: rel, trashPath: rel }
}

/** 列出快照，最新在前。传 path 时只返回这一篇的；走路径安全校验与归一化，与 pruneSnapshots 一致 */
export function listSnapshots(ctx: VaultCtx, path?: string): SnapshotRecord[] {
  const rel = path === undefined ? undefined : resolveNotePath(ctx.root, path).rel
  return storeOf(ctx).list(rel)
}

/** 删掉超过 days 天的快照本体，返回被删的 id。传 path 时只清理这一篇。回收站不在 `root` 顶层，不受影响 */
export function pruneSnapshots(ctx: VaultCtx, days: number, path?: string): string[] {
  const rel = path === undefined ? undefined : resolveNotePath(ctx.root, path).rel
  return storeOf(ctx).prune(days, rel)
}

export function restoreSnapshot(ctx: VaultCtx, id: string): { restored: string } {
  const restored = storeOf(ctx).restore(id)
  ctx.onChange?.({ paths: [restored], structural: true })
  return { restored }
}

/** 只读预览某份快照的内容（还原前先看清里面是什么），不写盘、不消耗历史 */
export function previewSnapshot(
  ctx: VaultCtx,
  id: string,
): { snapshot: SnapshotRecord; content: string; truncated: boolean; totalChars: number } {
  const { record, ...rest } = storeOf(ctx).preview(id)
  return { snapshot: record, ...rest }
}
