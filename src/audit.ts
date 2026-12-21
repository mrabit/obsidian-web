import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { extname, join } from 'node:path'

/** 审计日志默认保留天数（按北京时间自然日文件名判定） */
export const DEFAULT_AUDIT_RETENTION_DAYS = 30

/** 审计日志在 SNAPSHOT_DIR 下的子目录名 */
export const AUDIT_SUBDIR = 'audit'

/** 保留天数上限（与 notes_snapshots_prune 的 3650 天保持一致） */
export const MAX_AUDIT_RETENTION_DAYS = 3650

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 86_400_000
const DATE_FILE_RE = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/

const MAX_TOOL_NAME_LEN = 80
const MAX_PATH_LEN = 260
const MAX_SHORT_TOKEN_LEN = 40
const MAX_KEY_LEN = 80
const MAX_KEYS_COUNT = 50
const MAX_QUERY_PREVIEW = 120
const MAX_ERROR_LEN = 500
const MAX_UA_LEN = 200
const MAX_XFF_LEN = 120
const MAX_RPC_METHOD_LEN = 120
const MAX_CONTENT_TYPE_LEN = 120
const MAX_ACCEPT_LEN = 160
const MAX_PROTOCOL_VERSION_LEN = 40
const MAX_PRUNED_IDS_IN_LOG = 20

export type AuditToolKind = 'read' | 'write' | 'destructive'

export type AuditBodyKind = 'empty' | 'invalid_json' | 'object' | 'array' | 'primitive'

const VALID_BODY_KINDS = new Set<AuditBodyKind>([
  'empty',
  'invalid_json',
  'object',
  'array',
  'primitive',
])

export interface AuditHttpErrorDetail {
  rpcMethod?: string
  bodyBytes?: number
  bodyKind?: AuditBodyKind
  protocolVersion?: string
  hasSessionId?: boolean
  contentType?: string
  accept?: string
}

export type AuditEventName =
  | 'tool_call'
  | 'auth_failed'
  | 'bad_request'
  | 'payload_too_large'
  | 'method_not_allowed'
  | 'http_error'

export interface AuditClientInfo {
  ip?: string
  forwardedFor?: string
  userAgent?: string
  clientName?: string
  clientVersion?: string
}

export interface AuditRecord {
  ts: string
  type: 'mcp_audit'
  event: AuditEventName
  ok: boolean
  tool?: string
  kind?: AuditToolKind
  args?: Record<string, unknown>
  result?: Record<string, unknown>
  durationMs?: number
  status?: number
  httpPath?: string
  method?: string
  detail?: AuditHttpErrorDetail
  client?: AuditClientInfo
  error?: string
}

export interface AuditToolCallInput {
  tool: string
  kind?: AuditToolKind
  args?: Record<string, unknown>
  result?: unknown
  ok: boolean
  durationMs: number
  client?: AuditClientInfo
  error?: string
}

export interface AuditHttpErrorInput {
  event: Exclude<AuditEventName, 'tool_call'>
  status: number
  httpPath: string
  method?: string
  detail?: AuditHttpErrorDetail
  client?: AuditClientInfo
  error?: string
}

export interface AuditLoggerOptions {
  /** 落盘目录（一般为 SNAPSHOT_DIR/audit）；未设置或 retentionDays=0 时不落盘 */
  dir?: string
  /** 保留天数（含当天）；默认 30，设为 0 仅输出 stdout 不写盘 */
  retentionDays?: number
  /** 是否输出到 stdout（单行 JSON），默认 true */
  stdout?: boolean
  /** 注入时钟函数（仅用于测试） */
  now?: () => number
  /** 注入 stdout 写入函数（仅用于测试） */
  writeStdout?: (line: string) => void
  /** 注入 stderr 写入函数（仅用于测试） */
  writeStderr?: (line: string) => void
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function pad3(n: number): string {
  return String(n).padStart(3, '0')
}

/** 格式化为北京时间（UTC+8）ISO 时间戳，避免依赖容器 TZ 或系统 ICU 数据 */
export function formatShanghaiTimestamp(nowMs: number): string {
  const d = new Date(nowMs + SHANGHAI_OFFSET_MS)
  return (
    `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}` +
    `.${pad3(d.getUTCMilliseconds())}+08:00`
  )
}

/** 格式化为北京时间日期 YYYY-MM-DD，用于按天分文件与保留期比较 */
export function formatShanghaiDate(nowMs: number): string {
  const d = new Date(nowMs + SHANGHAI_OFFSET_MS)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

function parseDateFileUtcMs(fileName: string): number | null {
  const m = DATE_FILE_RE.exec(fileName)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const ms = Date.UTC(y, mo - 1, d)
  // 校验日期未发生日历回绕（如 2026-02-31 回绕到 3 月 3 日）
  const check = new Date(ms)
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return null
  }
  return ms
}

function truncate(s: string, maxLen: number): string {
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s
}

function cleanObject(obj: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function cleanClient(client?: AuditClientInfo): AuditClientInfo | undefined {
  if (!client) return undefined
  const out: AuditClientInfo = {}
  if (client.ip) out.ip = client.ip
  if (client.forwardedFor) out.forwardedFor = truncate(client.forwardedFor, MAX_XFF_LEN)
  if (client.userAgent) out.userAgent = truncate(client.userAgent, MAX_UA_LEN)
  if (client.clientName) out.clientName = truncate(client.clientName, 80)
  if (client.clientVersion) out.clientVersion = truncate(client.clientVersion, 40)
  return Object.keys(out).length > 0 ? out : undefined
}

function cleanHttpErrorDetail(detail?: AuditHttpErrorDetail): AuditHttpErrorDetail | undefined {
  if (!detail) return undefined
  const out: AuditHttpErrorDetail = {}
  if (typeof detail.rpcMethod === 'string' && detail.rpcMethod.length > 0) {
    out.rpcMethod = truncate(detail.rpcMethod, MAX_RPC_METHOD_LEN)
  }
  if (
    typeof detail.bodyBytes === 'number' &&
    Number.isFinite(detail.bodyBytes) &&
    detail.bodyBytes >= 0
  ) {
    out.bodyBytes = Math.round(detail.bodyBytes)
  }
  if (detail.bodyKind && VALID_BODY_KINDS.has(detail.bodyKind)) {
    out.bodyKind = detail.bodyKind
  }
  if (typeof detail.protocolVersion === 'string' && detail.protocolVersion.length > 0) {
    out.protocolVersion = truncate(detail.protocolVersion, MAX_PROTOCOL_VERSION_LEN)
  }
  if (detail.hasSessionId === true) {
    out.hasSessionId = true
  }
  if (typeof detail.contentType === 'string' && detail.contentType.length > 0) {
    out.contentType = truncate(detail.contentType, MAX_CONTENT_TYPE_LEN)
  }
  if (typeof detail.accept === 'string' && detail.accept.length > 0) {
    out.accept = truncate(detail.accept, MAX_ACCEPT_LEN)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function strOf(v: unknown, maxLen: number = MAX_PATH_LEN): string | undefined {
  return typeof v === 'string' ? truncate(v, maxLen) : undefined
}

function boundedKeys(keys: string[]): string[] | undefined {
  if (keys.length === 0) return undefined
  const unique = [...new Set(keys)]
  return unique.slice(0, MAX_KEYS_COUNT).map((k) => truncate(k, MAX_KEY_LEN))
}

function numOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function boolOf(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

function strLenOf(v: unknown): number | undefined {
  return typeof v === 'string' ? v.length : undefined
}

/**
 * 白名单摘要工具参数：绝不记录笔记正文（content/oldStr/newStr）和 frontmatter 字段值，
 * 避免日志膨胀或将个人笔记原文写入容器日志。
 */
export function summarizeToolArgs(
  tool: string,
  args?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!args || typeof args !== 'object') return undefined

  switch (tool) {
    case 'notes_list':
      return cleanObject({
        dir: strOf(args.dir),
        glob: strOf(args.glob),
        limit: numOf(args.limit),
        includeArchived: boolOf(args.includeArchived),
        onlyArchived: boolOf(args.onlyArchived),
      })
    case 'notes_read':
      return cleanObject({
        path: strOf(args.path),
        startLine: numOf(args.startLine),
        endLine: numOf(args.endLine),
      })
    case 'notes_map':
    case 'notes_delete':
      return cleanObject({ path: strOf(args.path) })
    case 'notes_backlinks':
      return cleanObject({
        path: strOf(args.path),
        includeArchived: boolOf(args.includeArchived),
      })
    case 'notes_search':
      return cleanObject({
        query: strOf(args.query, MAX_QUERY_PREVIEW),
        regex: boolOf(args.regex),
        pathOnly: boolOf(args.pathOnly),
        ignoreCase: boolOf(args.ignoreCase),
        contextLines: numOf(args.contextLines),
        dir: strOf(args.dir),
        limit: numOf(args.limit),
        includeArchived: boolOf(args.includeArchived),
      })
    case 'notes_tags':
      return cleanObject({
        tag: strOf(args.tag),
        includeArchived: boolOf(args.includeArchived),
      })
    case 'notes_replace':
      return cleanObject({
        path: strOf(args.path),
        oldStrLen: strLenOf(args.oldStr),
        newStrLen: strLenOf(args.newStr),
        all: boolOf(args.all),
        hasEtag: args.etag !== undefined ? Boolean(args.etag) : undefined,
      })
    case 'notes_replace_lines':
      return cleanObject({
        path: strOf(args.path),
        startLine: numOf(args.startLine),
        endLine: numOf(args.endLine),
        newStrLen: strLenOf(args.newStr),
        hasEtag: args.etag !== undefined ? Boolean(args.etag) : undefined,
      })
    case 'notes_append':
      return cleanObject({
        path: strOf(args.path),
        contentLen: strLenOf(args.content),
        hasEtag: args.etag !== undefined ? Boolean(args.etag) : undefined,
      })
    case 'notes_write':
      return cleanObject({
        path: strOf(args.path),
        mode: strOf(args.mode, MAX_SHORT_TOKEN_LEN),
        contentLen: strLenOf(args.content),
        allowShrink: boolOf(args.allowShrink),
        hasEtag: args.etag !== undefined ? Boolean(args.etag) : undefined,
      })
    case 'notes_frontmatter_set': {
      const setKeys: string[] = []
      const removeKeys: string[] = []
      if (args.fields && typeof args.fields === 'object' && !Array.isArray(args.fields)) {
        setKeys.push(...Object.keys(args.fields as Record<string, unknown>))
      }
      if (Array.isArray(args.remove)) {
        for (const k of args.remove) {
          if (typeof k === 'string') removeKeys.push(k)
        }
      }
      const singleKey = strOf(args.key, MAX_KEY_LEN)
      if (singleKey) {
        if (args.delete === true) removeKeys.push(singleKey)
        else setKeys.push(singleKey)
      }
      return cleanObject({
        path: strOf(args.path),
        setKeys: boundedKeys(setKeys),
        removeKeys: boundedKeys(removeKeys),
        hasEtag: args.etag !== undefined ? Boolean(args.etag) : undefined,
      })
    }
    case 'notes_move':
      return cleanObject({
        from: strOf(args.from),
        to: strOf(args.to),
      })
    case 'notes_archive':
      return cleanObject({
        path: strOf(args.path),
        action: strOf(args.action, MAX_SHORT_TOKEN_LEN),
      })
    case 'notes_snapshots':
      return cleanObject({
        path: strOf(args.path),
        limit: numOf(args.limit),
        snapshotId: strOf(args.snapshotId),
      })
    case 'notes_snapshots_prune':
      return cleanObject({
        days: numOf(args.days),
        path: strOf(args.path),
      })
    case 'notes_restore':
      return cleanObject({ snapshotId: strOf(args.snapshotId) })
    case 'notes_trash':
      return cleanObject({
        path: strOf(args.path),
        action: strOf(args.action, MAX_SHORT_TOKEN_LEN),
      })
    case 'assets_write': {
      const path = strOf(args.path)
      return cleanObject({
        path,
        ext:
          typeof args.path === 'string' ? strOf(extname(args.path).toLowerCase(), 16) : undefined,
        base64Len: strLenOf(args.dataBase64),
      })
    }
    case 'assets_upload_url': {
      const files = Array.isArray(args.files) ? args.files : []
      const paths = files
        .slice(0, 10)
        .map((item) =>
          item && typeof item === 'object' && !Array.isArray(item)
            ? strOf((item as Record<string, unknown>).path)
            : undefined,
        )
        .filter((p): p is string => p !== undefined)
      return cleanObject({
        count: files.length > 0 ? files.length : undefined,
        paths: paths.length > 0 ? paths : undefined,
        ttlSeconds: numOf(args.ttlSeconds),
      })
    }
    case 'assets_upload_put':
      return cleanObject({
        path: strOf(args.path),
        sizeBytes: numOf(args.sizeBytes),
      })
    default: {
      // 未知工具走严格白名单兜底：只记录参数名（限条数与单键长度），不透出参数值
      const keys = boundedKeys(Object.keys(args))
      return keys ? { argKeys: keys } : undefined
    }
  }
}

/**
 * 白名单摘要工具返回值：仅保留排障关键元信息（如 snapshotId、路径、命中数），绝不记录正文/预览内容。
 */
export function summarizeToolResult(
  tool: string,
  result: unknown,
): Record<string, unknown> | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined
  const r = result as Record<string, unknown>

  switch (tool) {
    case 'notes_list':
      return Array.isArray(r.notes) ? { count: r.notes.length } : undefined
    case 'notes_read':
    case 'notes_map': {
      let lineRange: Record<string, unknown> | undefined
      if (r.lineRange && typeof r.lineRange === 'object' && !Array.isArray(r.lineRange)) {
        const lr = r.lineRange as Record<string, unknown>
        lineRange = cleanObject({ start: numOf(lr.start), end: numOf(lr.end) })
      }
      return cleanObject({
        path: strOf(r.path),
        size: numOf(r.size),
        totalLines: numOf(r.totalLines),
        lineRange,
      })
    }
    case 'notes_search':
      return Array.isArray(r.hits) ? { hits: r.hits.length } : undefined
    case 'notes_tags':
      if (Array.isArray(r.paths)) return { count: r.paths.length }
      return cleanObject({ total: numOf(r.total) })
    case 'notes_backlinks':
      return cleanObject({
        path: strOf(r.path),
        count: Array.isArray(r.backlinks) ? r.backlinks.length : undefined,
      })
    case 'notes_replace':
    case 'notes_replace_lines':
    case 'notes_append':
    case 'notes_write':
    case 'notes_frontmatter_set':
      return cleanObject({
        path: strOf(r.path),
        size: numOf(r.size),
        changedBytes: numOf(r.changedBytes),
        snapshotId: r.snapshotId === null ? null : strOf(r.snapshotId),
      })
    case 'notes_move':
      return cleanObject({ from: strOf(r.from), to: strOf(r.to) })
    case 'notes_archive':
      return cleanObject({
        action: strOf(r.action, MAX_SHORT_TOKEN_LEN),
        from: strOf(r.from),
        to: strOf(r.to),
        backlinksCount: Array.isArray(r.backlinks) ? r.backlinks.length : undefined,
      })
    case 'notes_delete':
      return cleanObject({ path: strOf(r.path), trashPath: strOf(r.trashPath) })
    case 'notes_snapshots':
      if (Array.isArray(r.snapshots)) return { count: r.snapshots.length }
      if (r.snapshot && typeof r.snapshot === 'object') {
        const snap = r.snapshot as Record<string, unknown>
        return cleanObject({
          snapshotId: strOf(snap.id),
          path: strOf(snap.path),
          truncated: boolOf(r.truncated),
          totalChars: numOf(r.totalChars),
        })
      }
      return undefined
    case 'notes_snapshots_prune':
      if (Array.isArray(r.pruned)) {
        const ids = r.pruned.filter((x): x is string => typeof x === 'string')
        return cleanObject({
          prunedCount: ids.length,
          pruned: ids.length > 0 ? ids.slice(0, MAX_PRUNED_IDS_IN_LOG) : undefined,
        })
      }
      return undefined
    case 'notes_restore':
      return cleanObject({ restored: strOf(r.restored) })
    case 'notes_trash':
      if (Array.isArray(r.entries)) return { count: r.entries.length }
      return cleanObject({
        path: strOf(r.path),
        restored: boolOf(r.restored),
        truncated: boolOf(r.truncated),
        totalChars: numOf(r.totalChars),
      })
    case 'assets_write':
    case 'assets_upload_put':
      return cleanObject({
        path: strOf(r.path),
        size: numOf(r.size),
        overwritten: boolOf(r.overwritten),
      })
    case 'assets_upload_url':
      return cleanObject({
        count: Array.isArray(r.uploads) ? r.uploads.length : undefined,
        ttlSeconds: numOf(r.ttlSeconds),
        expiresAt: strOf(r.expiresAt, MAX_SHORT_TOKEN_LEN),
      })
    default:
      return undefined
  }
}

/**
 * MCP 审计日志记录器：
 * - 单行 NDJSON 输出到 stdout（方便 docker logs / jq）
 * - 可选同步落盘到 SNAPSHOT_DIR/audit/YYYY-MM-DD.jsonl（跨容器重建保留）
 * - 无后台定时器：仅在首次写入及跨北京时间自然日时顺带清理过期日志文件
 * - 故障隔离：落盘失败只打 stderr 警告，绝不阻断 MCP 请求
 */
export class AuditLogger {
  private readonly dir?: string
  private readonly retentionDays: number
  private readonly stdout: boolean
  private readonly now: () => number
  private readonly writeStdout: (line: string) => void
  private readonly writeStderr: (line: string) => void
  private lastCleanupDate: string | null = null

  constructor(opts: AuditLoggerOptions = {}) {
    this.dir = opts.dir
    this.retentionDays = opts.retentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS
    this.stdout = opts.stdout ?? true
    this.now = opts.now ?? (() => Date.now())
    this.writeStdout = opts.writeStdout ?? ((line) => process.stdout.write(line))
    this.writeStderr = opts.writeStderr ?? ((line) => process.stderr.write(line))
  }

  logToolCall(input: AuditToolCallInput): AuditRecord {
    const nowMs = this.now()
    const record: AuditRecord = {
      ts: formatShanghaiTimestamp(nowMs),
      type: 'mcp_audit',
      event: 'tool_call',
      ok: input.ok,
      tool: truncate(input.tool, MAX_TOOL_NAME_LEN),
      ...(input.kind ? { kind: input.kind } : {}),
      durationMs: Math.max(0, Math.round(input.durationMs)),
    }
    const args = summarizeToolArgs(input.tool, input.args)
    if (args) record.args = args
    if (input.ok) {
      const result = summarizeToolResult(input.tool, input.result)
      if (result) record.result = result
    } else if (input.error) {
      record.error = truncate(input.error, MAX_ERROR_LEN)
    }
    const client = cleanClient(input.client)
    if (client) record.client = client

    this.emit(record, nowMs)
    return record
  }

  logHttpError(input: AuditHttpErrorInput): AuditRecord {
    const nowMs = this.now()
    const record: AuditRecord = {
      ts: formatShanghaiTimestamp(nowMs),
      type: 'mcp_audit',
      event: input.event,
      ok: false,
      status: input.status,
      httpPath: input.httpPath,
      ...(input.method ? { method: input.method } : {}),
    }
    if (input.error) record.error = truncate(input.error, MAX_ERROR_LEN)
    const detail = cleanHttpErrorDetail(input.detail)
    if (detail) record.detail = detail
    const client = cleanClient(input.client)
    if (client) record.client = client

    this.emit(record, nowMs)
    return record
  }

  private emit(record: AuditRecord, nowMs: number): void {
    let line: string
    try {
      line = `${JSON.stringify(record)}\n`
    } catch (err) {
      this.reportWriteError('serialize', err)
      return
    }

    if (this.stdout) {
      try {
        this.writeStdout(line)
      } catch (err) {
        this.reportWriteError('stdout', err)
      }
    }

    if (this.dir && this.retentionDays > 0) {
      const dateStr = formatShanghaiDate(nowMs)
      let wroteFile = false
      try {
        mkdirSync(this.dir, { recursive: true })
        appendFileSync(join(this.dir, `${dateStr}.jsonl`), line, 'utf8')
        wroteFile = true
      } catch (err) {
        this.reportWriteError('file', err)
      }
      if (wroteFile && this.lastCleanupDate !== dateStr) {
        this.lastCleanupDate = dateStr
        this.cleanupExpired(this.dir, dateStr)
      }
    }
  }

  /** 按文件名中的北京时间日期清理超过 retentionDays 天的 .jsonl 文件 */
  private cleanupExpired(dir: string, todayDateStr: string): void {
    if (!existsSync(dir)) return
    const todayUtcMs = parseDateFileUtcMs(`${todayDateStr}.jsonl`)
    if (todayUtcMs === null) return

    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch (err) {
      this.reportWriteError('cleanup', err)
      return
    }

    for (const name of entries) {
      const fileUtcMs = parseDateFileUtcMs(name)
      if (fileUtcMs === null) continue
      const ageDays = Math.floor((todayUtcMs - fileUtcMs) / DAY_MS)
      if (ageDays < this.retentionDays) continue

      const abs = join(dir, name)
      try {
        const st = lstatSync(abs)
        if (!st.isSymbolicLink() && st.isFile()) {
          unlinkSync(abs)
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.reportWriteError('cleanup', err)
        }
      }
    }
  }

  private reportWriteError(target: string, err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err)
    try {
      this.writeStderr(`[obsidian-web] audit ${target} error: ${msg}\n`)
    } catch {
      // stderr 本身不可写时静默忽略，确保不崩业务请求
    }
  }
}
