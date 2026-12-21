import { createHash, randomBytes } from 'node:crypto'
import {
  linkSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { link, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, posix, relative, sep } from 'node:path'
import { etagOfBytes } from './hash.ts'
import { resolveDir, resolveWithin, VaultPathError } from './paths.ts'
import type { VaultCtx } from './vault.ts'

/** 附件扩展名白名单：与 Web 预览器 /api/asset 共用同一份定义，严禁绕过笔记护栏写入 .md 或脚本 */
export const ASSET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
}

/** 单文件二进制上限（32 MiB），与 /api/asset 读取上限保持一致 */
export const MAX_ASSET_BYTES = 32 * 1024 * 1024

/** MCP base64 工具单文件解码后上限（5 MiB），留足余量避开 /mcp 默认 10 MiB JSON-RPC 上限 */
export const MAX_BASE64_ASSET_BYTES = 5 * 1024 * 1024

export const DEFAULT_UPLOAD_TICKET_TTL_SECONDS = 600
export const MIN_UPLOAD_TICKET_TTL_SECONDS = 30
export const MAX_UPLOAD_TICKET_TTL_SECONDS = 3600
export const MAX_UPLOAD_BATCH_SIZE = 100
export const MAX_ACTIVE_UPLOAD_TICKETS = 500
/** 单进程最大并发在途上传数，避免批量大文件同时写入压垮低内存容器或文件描述符 */
export const MAX_IN_FLIGHT_UPLOADS = 32

export const UPLOAD_ROUTE_PREFIX = '/mcp/upload/'
export const UPLOAD_TICKET_RE = /^[a-f0-9]{64}$/

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const MAX_RANDOM_NAME_ATTEMPTS = 8
export const RANDOM_ASSET_NAME_RE = /^[a-f0-9]{16}\.[a-z0-9]+$/

export type AssetErrorStatus = 400 | 404 | 409 | 410 | 413 | 503

export class AssetError extends Error {
  readonly status: AssetErrorStatus

  constructor(message: string, status: AssetErrorStatus = 400) {
    super(message)
    this.name = 'AssetError'
    this.status = status
  }
}

export interface ResolvedAssetTarget {
  abs: string
  rel: string
  fileName: string
  ext: string
  contentType: string
  exists: boolean
}

export interface AssetWriteResult {
  path: string
  fileName: string
  embed: string
  size: number
  contentType: string
  etag: string
  overwritten: boolean
}

function allowedExtSummary(): string {
  return Object.keys(ASSET_CONTENT_TYPES).join(', ')
}

/** 将客户端可触发的 fs 错误映射为不泄露绝对路径的 AssetError */
function mapFsError(err: unknown, rel: string): never {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOTDIR') {
    throw new AssetError(`路径的父级不是目录: ${rel}`, 409)
  }
  if (code === 'ENAMETOOLONG') {
    throw new AssetError(`文件路径或目录名过长: ${rel}`, 400)
  }
  if (code === 'EISDIR') {
    throw new AssetError(`目标已存在且不是普通文件: ${rel}`, 409)
  }
  if (code === 'EEXIST') {
    throw new AssetError(`附件已存在，默认不覆盖: ${rel}（确认覆盖请显式传 overwrite=true）`, 409)
  }
  throw err
}

/** mkdir 竞态下父级若被替换为普通文件，部分平台会抛 EEXIST，单独映射更准确的错误文案 */
function mapMkdirError(err: unknown, rel: string): never {
  if ((err as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') {
    throw new AssetError(`路径的父级不是目录: ${rel}`, 409)
  }
  mapFsError(err, rel)
}

function validateAssetExtension(fileName: string): { ext: string; contentType: string } {
  const ext = extname(fileName).toLowerCase()
  if (ext === '.md') {
    throw new AssetError('不支持用附件工具写入 .md 文件，请改用 notes_write', 400)
  }
  const contentType = ASSET_CONTENT_TYPES[ext]
  if (!contentType) {
    throw new AssetError(
      `不支持的附件类型 "${ext || '(无扩展名)'}"，当前仅允许: ${allowedExtSummary()}`,
      400,
    )
  }
  return { ext, contentType }
}

/**
 * 校验附件写入目标：
 * - 拒绝绝对路径、.. 逃逸、保留目录（.obsidian/.git/.trash）及祖先软链逃逸
 * - 仅允许白名单图片扩展名（明确拒绝 .md 以防绕过文本写入护栏）
 * - 拒绝符号链接目标与目录目标
 * - 默认拒绝覆盖已有文件，需显式 overwrite=true
 */
export function resolveAssetWriteTarget(
  vaultRoot: string,
  relPath: string,
  overwrite = false,
): ResolvedAssetTarget {
  let abs: string
  try {
    abs = resolveWithin(vaultRoot, relPath, { checkExcluded: true })
  } catch (err) {
    throw new AssetError(err instanceof VaultPathError ? err.message : String(err), 400)
  }

  const rel = relative(vaultRoot, abs).split(sep).join('/')
  const fileName = basename(rel)
  if (!fileName || fileName === '.' || fileName === '..') {
    throw new AssetError(`非法附件文件名: ${relPath}`, 400)
  }
  // 常见文件系统（ext4/APFS）单段文件名上限 255 字节；提前拦截，避免 macOS lstat 返回 ENOENT 导致签发票据后才在 PUT 时失败
  if (rel.split('/').some((seg) => Buffer.byteLength(seg, 'utf8') > 255)) {
    throw new AssetError(`文件路径或目录名过长（单段超过 255 字节）: ${rel}`, 400)
  }

  const { ext, contentType } = validateAssetExtension(fileName)

  let st: Stats | null = null
  try {
    st = lstatSync(abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      mapFsError(err, rel)
    }
  }

  if (st !== null) {
    if (st.isSymbolicLink()) {
      throw new AssetError(`拒绝写入符号链接目标: ${rel}`, 400)
    }
    if (!st.isFile()) {
      throw new AssetError(`目标已存在且不是普通文件: ${rel}`, 409)
    }
    if (!overwrite) {
      throw new AssetError(`附件已存在，默认不覆盖: ${rel}（确认覆盖请显式传 overwrite=true）`, 409)
    }
  }

  return { abs, rel, fileName, ext, contentType, exists: st !== null }
}

/**
 * 校验输入提示路径（仅校验父目录安全性与扩展名，不检查会被丢弃的原文件名长度或存在性），
 * 将文件名替换为 16 位随机小写 hex。生成的随机目标仍完整经过 resolveAssetWriteTarget(..., false) 校验。
 */
export function allocateRandomAssetTarget(
  vaultRoot: string,
  relPath: string,
  takenRels?: Set<string>,
): ResolvedAssetTarget {
  const cleaned = relPath.trim().replace(/\\/g, '/')
  if (!cleaned || cleaned.includes('\0')) {
    throw new AssetError(`非法路径: ${relPath}`, 400)
  }
  if (cleaned.startsWith('/') || isAbsolute(cleaned) || isAbsolute(relPath)) {
    throw new AssetError(`拒绝绝对路径: ${relPath}`, 400)
  }
  if (cleaned.endsWith('/') || cleaned === '.' || cleaned.endsWith('/.')) {
    throw new AssetError(`文件路径不能以斜杠结尾: ${relPath}`, 400)
  }

  const rawName = posix.basename(cleaned)
  if (!rawName || rawName === '.' || rawName === '..') {
    throw new AssetError(`非法附件文件名: ${relPath}`, 400)
  }
  const { ext } = validateAssetExtension(rawName)

  const rawDir = posix.dirname(cleaned)
  let dir = ''
  if (rawDir !== '.') {
    let absDir: string
    try {
      absDir = resolveDir(vaultRoot, rawDir)
    } catch (err) {
      throw new AssetError(err instanceof VaultPathError ? err.message : String(err), 400)
    }
    dir = relative(vaultRoot, absDir).split(sep).join('/')
    if (dir && dir.split('/').some((seg) => Buffer.byteLength(seg, 'utf8') > 255)) {
      throw new AssetError(`文件路径或目录名过长（单段超过 255 字节）: ${dir}`, 400)
    }
    try {
      const dirSt = lstatSync(absDir)
      if (!dirSt.isDirectory()) {
        throw new AssetError(`路径的父级不是目录: ${dir}`, 409)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (err instanceof AssetError) throw err
        mapFsError(err, dir)
      }
    }
  }

  for (let i = 0; i < MAX_RANDOM_NAME_ATTEMPTS; i += 1) {
    const candidateName = `${randomBytes(8).toString('hex')}${ext}`
    const candidateRel = dir ? `${dir}/${candidateName}` : candidateName
    if (takenRels?.has(candidateRel)) continue
    try {
      const target = resolveAssetWriteTarget(vaultRoot, candidateRel, false)
      takenRels?.add(target.rel)
      return target
    } catch (err) {
      if (err instanceof AssetError && err.status === 409) continue
      throw err
    }
  }
  throw new AssetError('生成唯一随机附件文件名失败，请重试', 409)
}

/** 严格解码 base64（拒绝非法字符、错误填充与超限负载），可选剥离 ASCII 空白 */
export function decodeBase64Strict(raw: string, maxBytes: number = MAX_BASE64_ASSET_BYTES): Buffer {
  const cleaned = raw.replace(/[\r\n\t ]+/g, '')
  if (!cleaned) {
    throw new AssetError('base64 内容不能为空', 400)
  }
  if (!BASE64_RE.test(cleaned)) {
    throw new AssetError('base64 内容格式非法', 400)
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - padding
  if (estimatedBytes <= 0) {
    throw new AssetError('附件内容不能为空', 400)
  }
  if (estimatedBytes > maxBytes) {
    throw new AssetError(`附件超过上限（${maxBytes} 字节）`, 413)
  }
  const buf = Buffer.from(cleaned, 'base64')
  if (buf.length > maxBytes) {
    throw new AssetError(`附件超过上限（${maxBytes} 字节）`, 413)
  }
  return buf
}

/** 原子写入二进制附件到 vault，完成后触发 onChange 通知 SSE 与缓存失效 */
export function writeAssetBytes(
  ctx: VaultCtx,
  relPath: string,
  bytes: Buffer,
  opts: { overwrite?: boolean; maxBytes?: number } = {},
): AssetWriteResult {
  const maxBytes = opts.maxBytes ?? MAX_ASSET_BYTES
  if (bytes.length === 0) {
    throw new AssetError('附件内容不能为空', 400)
  }
  if (bytes.length > maxBytes) {
    throw new AssetError(`附件超过上限（${maxBytes} 字节）`, 413)
  }

  const overwrite = Boolean(opts.overwrite)
  const target = resolveAssetWriteTarget(ctx.root, relPath, overwrite)
  try {
    mkdirSync(dirname(target.abs), { recursive: true })
  } catch (err) {
    mapMkdirError(err, target.rel)
  }
  // mkdirSync 后再校验一次，缩小并发窗口下祖先目录被替换为软链的风险
  const verified = resolveAssetWriteTarget(ctx.root, target.rel, overwrite)
  const tmp = join(dirname(verified.abs), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    writeFileSync(tmp, bytes, { flag: 'wx' })
    if (overwrite) {
      renameSync(tmp, verified.abs)
    } else {
      // link 原子拒绝目标已存在（EEXIST），避免并发直调时 rename 静默覆盖
      linkSync(tmp, verified.abs)
      unlinkSync(tmp)
    }
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // 临时文件可能尚未创建或已移走
    }
    mapFsError(err, verified.rel)
  }

  const etag = etagOfBytes(bytes)
  ctx.onChange?.({ paths: [verified.rel], structural: true })

  return {
    path: verified.rel,
    fileName: verified.fileName,
    embed: `![[${verified.fileName}]]`,
    size: bytes.length,
    contentType: verified.contentType,
    etag,
    overwritten: verified.exists,
  }
}

/**
 * 异步流式原子写入二进制附件到 vault：
 * - 边写同目录临时文件边统计字节数与增量 SHA-256（无整包内存缓冲，也不阻塞事件循环）
 * - 超限、空体或异常时自动关闭并清理临时文件，目标原文件不受影响
 */
export async function writeAssetStream(
  ctx: VaultCtx,
  relPath: string,
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  opts: { overwrite?: boolean; maxBytes?: number } = {},
): Promise<AssetWriteResult> {
  const maxBytes = opts.maxBytes ?? MAX_ASSET_BYTES
  const overwrite = Boolean(opts.overwrite)
  const target = resolveAssetWriteTarget(ctx.root, relPath, overwrite)

  try {
    await mkdir(dirname(target.abs), { recursive: true })
  } catch (err) {
    mapMkdirError(err, target.rel)
  }
  // mkdir 后再校验一次，缩小并发窗口下祖先目录被替换为软链的风险
  const verified = resolveAssetWriteTarget(ctx.root, target.rel, overwrite)

  const tmp = join(dirname(verified.abs), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  const hash = createHash('sha256')
  let totalBytes = 0
  let fh: FileHandle | null = null
  let committed = false

  try {
    fh = await open(tmp, 'wx')
    for await (const chunk of stream) {
      const buf =
        typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk)
      if (buf.length === 0) continue
      totalBytes += buf.length
      if (totalBytes > maxBytes) {
        throw new AssetError(`附件超过上限（${maxBytes} 字节）`, 413)
      }
      hash.update(buf)
      let offset = 0
      while (offset < buf.length) {
        const { bytesWritten } = await fh.write(buf, offset, buf.length - offset)
        offset += bytesWritten
      }
    }
    if (totalBytes === 0) {
      throw new AssetError('附件内容不能为空', 400)
    }
    await fh.close()
    fh = null
    if (overwrite) {
      await rename(tmp, verified.abs)
    } else {
      await link(tmp, verified.abs)
      committed = true
      await unlink(tmp).catch(() => {})
    }
    committed = true
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {})
    }
    if (!committed) {
      await unlink(tmp).catch(() => {})
    }
    if (err instanceof AssetError) throw err
    mapFsError(err, verified.rel)
  }

  const etag = hash.digest('hex').slice(0, 16)
  ctx.onChange?.({ paths: [verified.rel], structural: true })

  return {
    path: verified.rel,
    fileName: verified.fileName,
    embed: `![[${verified.fileName}]]`,
    size: totalBytes,
    contentType: verified.contentType,
    etag,
    overwritten: verified.exists,
  }
}

export interface UploadTicketRequestItem {
  path: string
  maxBytes?: number
}

export interface UploadTicket {
  ticket: string
  path: string
  fileName: string
  embed: string
  contentType: string
  maxBytes: number
  overwrite: boolean
  expiresAtMs: number
  inFlight: boolean
}

export interface UploadTicketIssueOptions {
  ttlSeconds?: number
}

export interface UploadTicketIssueResult {
  tickets: UploadTicket[]
  ttlSeconds: number
  expiresAt: string
}

/**
 * 进程内短时一次性上传票据仓库（单容器部署，与 VaultChangeHub 同类内存状态）：
 * - 签发时校验全部路径、扩展名与容量，任一失败整批不签发
 * - 票据绑定精确 path/maxBytes/overwrite/过期时间，成功写入后才消费删除（失败可在 TTL 内重试）
 * - 上传期间标记 inFlight，防同一票据并发写入竞争
 */
export class UploadTicketStore {
  private readonly tickets = new Map<string, UploadTicket>()
  private readonly now: () => number
  private readonly maxInFlight: number
  private inFlightCount = 0

  constructor(opts: { now?: () => number; maxInFlight?: number } = {}) {
    this.now = opts.now ?? (() => Date.now())
    this.maxInFlight = opts.maxInFlight ?? MAX_IN_FLIGHT_UPLOADS
  }

  size(): number {
    this.pruneExpired()
    return this.tickets.size
  }

  issue(
    vaultRoot: string,
    items: readonly UploadTicketRequestItem[],
    opts: UploadTicketIssueOptions = {},
  ): UploadTicketIssueResult {
    if (items.length === 0) {
      throw new AssetError('至少需要提供一个待上传文件路径', 400)
    }
    if (items.length > MAX_UPLOAD_BATCH_SIZE) {
      throw new AssetError(`单批最多签发 ${MAX_UPLOAD_BATCH_SIZE} 个上传地址`, 400)
    }

    const ttlSeconds = opts.ttlSeconds ?? DEFAULT_UPLOAD_TICKET_TTL_SECONDS
    if (
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds < MIN_UPLOAD_TICKET_TTL_SECONDS ||
      ttlSeconds > MAX_UPLOAD_TICKET_TTL_SECONDS
    ) {
      throw new AssetError(
        `ttlSeconds 须为 ${MIN_UPLOAD_TICKET_TTL_SECONDS}-${MAX_UPLOAD_TICKET_TTL_SECONDS} 的整数`,
        400,
      )
    }

    this.pruneExpired()
    if (this.tickets.size + items.length > MAX_ACTIVE_UPLOAD_TICKETS) {
      throw new AssetError(
        `当前待上传票据已达上限（${MAX_ACTIVE_UPLOAD_TICKETS}），请先完成或等待过期`,
        409,
      )
    }

    const seenPaths = new Set<string>()
    const validated: Array<{
      target: ResolvedAssetTarget
      maxBytes: number
    }> = []

    for (const item of items) {
      const maxBytes = item.maxBytes ?? MAX_ASSET_BYTES
      if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ASSET_BYTES) {
        throw new AssetError(`maxBytes 须为 1-${MAX_ASSET_BYTES} 的整数`, 400)
      }
      const target = allocateRandomAssetTarget(vaultRoot, item.path, seenPaths)
      validated.push({ target, maxBytes })
    }

    const expiresAtMs = this.now() + ttlSeconds * 1000
    const created: UploadTicket[] = []
    for (const { target, maxBytes } of validated) {
      const ticket = randomBytes(32).toString('hex')
      const entry: UploadTicket = {
        ticket,
        path: target.rel,
        fileName: target.fileName,
        embed: `![[${target.fileName}]]`,
        contentType: target.contentType,
        maxBytes,
        overwrite: false,
        expiresAtMs,
        inFlight: false,
      }
      this.tickets.set(ticket, entry)
      created.push(entry)
    }

    return {
      tickets: created,
      ttlSeconds,
      expiresAt: new Date(expiresAtMs).toISOString(),
    }
  }

  claim(ticket: string): UploadTicket {
    if (!UPLOAD_TICKET_RE.test(ticket)) {
      throw new AssetError('上传票据不存在或已失效', 404)
    }
    const entry = this.tickets.get(ticket)
    if (!entry) {
      throw new AssetError('上传票据不存在或已失效', 404)
    }
    if (this.now() >= entry.expiresAtMs) {
      this.tickets.delete(ticket)
      throw new AssetError('上传票据已过期，请重新申请', 410)
    }
    if (entry.inFlight) {
      throw new AssetError('该上传票据正在使用中，请勿并发上传', 409)
    }
    if (this.inFlightCount >= this.maxInFlight) {
      throw new AssetError(`当前并发上传数已达上限（${this.maxInFlight}），请稍后重试`, 503)
    }
    entry.inFlight = true
    this.inFlightCount += 1
    return entry
  }

  complete(ticket: string): void {
    const entry = this.tickets.get(ticket)
    if (!entry) return
    if (entry.inFlight) {
      entry.inFlight = false
      this.inFlightCount = Math.max(0, this.inFlightCount - 1)
    }
    this.tickets.delete(ticket)
  }

  release(ticket: string): void {
    const entry = this.tickets.get(ticket)
    if (entry && entry.inFlight) {
      entry.inFlight = false
      this.inFlightCount = Math.max(0, this.inFlightCount - 1)
    }
  }

  clear(): void {
    this.tickets.clear()
    this.inFlightCount = 0
  }

  private pruneExpired(): void {
    const nowMs = this.now()
    for (const [id, entry] of this.tickets) {
      if (!entry.inFlight && nowMs >= entry.expiresAtMs) {
        this.tickets.delete(id)
      }
    }
  }
}
