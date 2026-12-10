import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve as resolvePath, sep } from 'node:path'
import { effectiveIncludeArchived, isArchivedPath } from './archive-paths.ts'
import { isExcluded, resolveDir } from './paths.ts'
import { VaultError, archiveDirOf, listNotes, type VaultCtx } from './vault.ts'

/** 正则长度上限，降低复杂模式带来的回溯风险 */
const MAX_REGEX_LENGTH = 500

/** 非正则字面量查询词长度上限，避免传参触发 E2BIG */
const MAX_FIXED_QUERY_LENGTH = 4096

/** 单行回传最大字符数 */
const MAX_LINE_CHARS = 300

/** 上下文行上限 */
export const MAX_CONTEXT_LINES = 5

/** ripgrep 单次搜索默认超时（ms） */
const DEFAULT_RG_TIMEOUT_MS = 30_000

export class SearchAbortedError extends Error {
  constructor() {
    super('搜索已取消')
    this.name = 'SearchAbortedError'
  }
}

export interface SearchHit {
  path: string
  line?: number
  text?: string
  before?: string[]
  after?: string[]
}

export interface SearchOptions {
  query: string
  regex?: boolean
  pathOnly?: boolean
  ignoreCase?: boolean
  contextLines?: number
  limit?: number
  dir?: string
  includeArchived?: boolean
  /** 默认 auto：内容搜索优先走 ripgrep，不可用时回退纯 JS */
  engine?: 'auto' | 'rg' | 'js'
  /** 覆盖 ripgrep 可执行文件路径（主要用于测试） */
  rgBin?: string
  /** 可选取消信号（客户端断连时立即中止后台 ripgrep 子进程） */
  signal?: AbortSignal
  /** ripgrep 子进程超时（ms），默认 30000 */
  timeoutMs?: number
}

/** 缓存本环境 ripgrep 可用性：null=未检测，false=未安装 */
let rgAvailable: boolean | null = null

export function resetRgAvailabilityCache(): void {
  rgAvailable = null
}

function isRepetitionQuantifier(pattern: string, idx: number): boolean {
  const ch = pattern[idx]
  if (ch === '+' || ch === '*') return true
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(idx))
    if (!m) return false
    const min = Number(m[1])
    const max = m[2] === undefined ? min : m[2] === '' ? Infinity : Number(m[2])
    return max > 1
  }
  return false
}

/**
 * 轻量静态检查（JS 回退路径使用）：拦截高风险回溯正则，
 * 避免同步主线程触发指数/高次多项式回溯卡死服务与 /healthz。
 */
export function isUnsafeRegex(pattern: string): boolean {
  interface GroupState {
    hasQuantifier: boolean
    hasAlternation: boolean
  }
  const stack: GroupState[] = []
  let inClass = false
  let unboundedWildcardCount = 0

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (inClass) {
      if (ch === ']') inClass = false
      continue
    }
    if (ch === '[') {
      inClass = true
      continue
    }
    if (ch === '.') {
      if (pattern[i + 1] === '*' || pattern[i + 1] === '+') {
        unboundedWildcardCount++
        if (unboundedWildcardCount >= 3) return true
      }
      continue
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false })
      continue
    }
    if (ch === '|') {
      if (stack.length > 0) stack[stack.length - 1].hasAlternation = true
      continue
    }
    if (ch === ')') {
      const group = stack.pop()
      const outerQuant = isRepetitionQuantifier(pattern, i + 1)
      if (group && outerQuant) {
        if (group.hasQuantifier) return true
        // 重复组内含分支（含嵌套分支组，如 ((a|a))+、(a|aa)+）容易触发指数级重叠回溯
        if (group.hasAlternation) return true
      }
      if (stack.length > 0 && group) {
        const parent = stack[stack.length - 1]
        if (group.hasQuantifier || outerQuant) parent.hasQuantifier = true
        if (group.hasAlternation) parent.hasAlternation = true
      }
      continue
    }
    if (stack.length > 0 && isRepetitionQuantifier(pattern, i)) {
      stack[stack.length - 1].hasQuantifier = true
    }
  }
  return false
}

function compileRegex(pattern: string, ignoreCase: boolean): (s: string) => boolean {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new VaultError(`正则长度超过上限（最多 ${MAX_REGEX_LENGTH} 字符）`)
  }
  if (isUnsafeRegex(pattern)) {
    throw new VaultError('正则包含可能导致回溯卡死的模式，请简化表达式')
  }
  try {
    const re = new RegExp(pattern, ignoreCase ? 'i' : '')
    return (s) => re.test(s)
  } catch (err) {
    throw new VaultError(`正则无效: ${(err as Error).message}`)
  }
}

function buildMatcher(query: string, regex: boolean, ignoreCase: boolean): (s: string) => boolean {
  if (regex) return compileRegex(query, ignoreCase)
  if (ignoreCase) {
    const needle = query.toLowerCase()
    return (s) => s.toLowerCase().includes(needle)
  }
  return (s) => s.includes(query)
}

function trimLine(line: string): string {
  return line
    .replace(/\r?\n$/, '')
    .replace(/\r$/, '')
    .slice(0, MAX_LINE_CHARS)
}

function searchWithJs(
  ctx: VaultCtx,
  opts: {
    query: string
    regex: boolean
    pathOnly: boolean
    ignoreCase: boolean
    contextLines: number
    limit: number
    dir?: string
    includeArchived: boolean
  },
): SearchHit[] {
  const matcher = buildMatcher(opts.query, opts.regex, opts.ignoreCase)
  const hits: SearchHit[] = []

  for (const note of listNotes(ctx, {
    dir: opts.dir,
    includeArchived: opts.includeArchived,
    limit: 50_000,
  })) {
    if (hits.length >= opts.limit) break
    if (opts.pathOnly) {
      if (matcher(note.path)) hits.push({ path: note.path })
      continue
    }
    const abs = join(ctx.root, note.path)
    let text: string
    try {
      text = readFileSync(abs, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    const lines = text.split('\n')
    const effectiveLen = text === '' ? 0 : text.endsWith('\n') ? lines.length - 1 : lines.length
    for (let i = 0; i < effectiveLen && hits.length < opts.limit; i++) {
      const line = lines[i].replace(/\r$/, '')
      if (matcher(line)) {
        const hit: SearchHit = { path: note.path, line: i + 1, text: line.slice(0, MAX_LINE_CHARS) }
        if (opts.contextLines > 0) {
          const beforeStart = Math.max(0, i - opts.contextLines)
          const clampedAfterEnd = Math.min(effectiveLen, i + 1 + opts.contextLines)
          hit.before = lines
            .slice(beforeStart, i)
            .map((l) => l.replace(/\r$/, '').slice(0, MAX_LINE_CHARS))
          hit.after = lines
            .slice(i + 1, Math.max(i + 1, clampedAfterEnd))
            .map((l) => l.replace(/\r$/, '').slice(0, MAX_LINE_CHARS))
        }
        hits.push(hit)
      }
    }
  }
  return hits
}

interface RgLineData {
  line_number: number
  lines?: { text?: string }
}

interface RgEvent {
  type: 'begin' | 'match' | 'context' | 'end' | 'summary'
  data?: {
    path?: { text?: string }
    line_number?: number
    lines?: { text?: string }
  }
}

class RgUnavailableError extends Error {
  constructor() {
    super('ripgrep 不可用')
    this.name = 'RgUnavailableError'
  }
}

/**
 * 解析 ripgrep `--json` 的事件流并按文件聚合上下文行，保证与纯 JS 引擎输出一致。
 */
export function createRgCollector(opts: {
  vaultRoot: string
  contextLines: number
  limit: number
  excludeArchiveDir?: string
  onLimitReached?: () => void
}) {
  const vaultRootAbs = resolvePath(opts.vaultRoot)
  const hits: SearchHit[] = []
  let currentRel: string | null = null
  let currentExcluded = false
  let fileLines = new Map<number, string>()
  let fileMatches: number[] = []
  let stopAfterLine: number | null = null
  let limitReached = false

  const flush = (): void => {
    stopAfterLine = null
    if (currentRel === null || currentExcluded || fileMatches.length === 0) {
      fileLines = new Map()
      fileMatches = []
      return
    }
    for (const ln of fileMatches) {
      if (hits.length >= opts.limit) break
      const hit: SearchHit = {
        path: currentRel,
        line: ln,
        text: fileLines.get(ln) ?? '',
      }
      if (opts.contextLines > 0) {
        const before: string[] = []
        for (let k = Math.max(1, ln - opts.contextLines); k < ln; k++) {
          const v = fileLines.get(k)
          if (v !== undefined) before.push(v)
        }
        const after: string[] = []
        for (let k = ln + 1; k <= ln + opts.contextLines; k++) {
          const v = fileLines.get(k)
          if (v !== undefined) after.push(v)
        }
        hit.before = before
        hit.after = after
      }
      hits.push(hit)
    }
    fileLines = new Map()
    fileMatches = []
    if (hits.length >= opts.limit && !limitReached) {
      limitReached = true
      opts.onLimitReached?.()
    }
  }

  const pushLine = (rawLine: string): void => {
    if (!rawLine || limitReached) return
    let ev: RgEvent
    try {
      ev = JSON.parse(rawLine) as RgEvent
    } catch {
      return
    }
    if (ev.type === 'begin') {
      flush()
      const rawPath = ev.data?.path?.text ?? ''
      const resolvedPath = rawPath ? resolvePath(vaultRootAbs, rawPath) : ''
      const rel = resolvedPath ? relative(vaultRootAbs, resolvedPath).split(sep).join('/') : ''
      currentRel = rel
      // 二次兜底校验：防止区分大小写文件系统上 .OBSIDIAN 等目录或含元字符的归档目录绕过 glob
      currentExcluded =
        !rel ||
        rel.startsWith('../') ||
        isExcluded(rel) ||
        (opts.excludeArchiveDir !== undefined && isArchivedPath(rel, opts.excludeArchiveDir))
      return
    }
    if (ev.type === 'end') {
      flush()
      currentRel = null
      currentExcluded = false
      return
    }
    if (currentExcluded || currentRel === null) return
    if (ev.type === 'match' || ev.type === 'context') {
      const data = ev.data as RgLineData | undefined
      if (!data || typeof data.line_number !== 'number' || typeof data.lines?.text !== 'string') {
        return
      }
      // 已攒够 limit 且后文上下文行全部收齐后，遇到更大行号直接冲刷并早停，不再读完整篇大文件
      if (stopAfterLine !== null && data.line_number > stopAfterLine) {
        flush()
        return
      }
      fileLines.set(data.line_number, trimLine(data.lines.text))
      if (ev.type === 'match') {
        fileMatches.push(data.line_number)
        if (hits.length + fileMatches.length >= opts.limit) {
          if (opts.contextLines === 0) {
            flush()
            return
          } else if (stopAfterLine === null) {
            stopAfterLine = data.line_number + opts.contextLines
          }
        }
      }
      // ripgrep 单文件内行号严格递增：收齐第 limit 条命中的最后一行后文即可立刻早停
      if (stopAfterLine !== null && data.line_number >= stopAfterLine) {
        flush()
      }
    }
  }

  return {
    pushLine,
    flush,
    get hits() {
      return hits
    },
    get limitReached() {
      return limitReached
    },
  }
}

function searchWithRg(
  ctx: VaultCtx,
  startDir: string,
  opts: {
    query: string
    regex: boolean
    ignoreCase: boolean
    contextLines: number
    limit: number
    rgBin?: string
    signal?: AbortSignal
    timeoutMs?: number
    excludeArchiveDir?: string
  },
): Promise<SearchHit[]> {
  if (opts.regex && opts.query.length > MAX_REGEX_LENGTH) {
    throw new VaultError(`正则长度超过上限（最多 ${MAX_REGEX_LENGTH} 字符）`)
  }
  if (opts.signal?.aborted) {
    throw new SearchAbortedError()
  }

  const vaultRootAbs = resolvePath(ctx.root)
  const startTarget = relative(vaultRootAbs, resolvePath(startDir)).split(sep).join('/') || '.'
  const rawBin = opts.rgBin ?? 'rg'
  const bin = rawBin.includes('/') || rawBin.includes('\\') ? resolvePath(rawBin) : rawBin
  const args: string[] = [
    '--json',
    '--no-config',
    '--no-ignore',
    '--hidden',
    '--crlf',
    '--sort',
    'path',
    '--iglob',
    '*.md',
    '--iglob',
    '!**/.obsidian/**',
    '--iglob',
    '!**/.git/**',
    '--iglob',
    '!**/.trash/**',
  ]
  if (opts.excludeArchiveDir && !/[*?[\]{}!]/.test(opts.excludeArchiveDir)) {
    args.push('--iglob', `!${opts.excludeArchiveDir}/**`)
  }
  if (!opts.regex) args.push('-F')
  if (opts.ignoreCase) args.push('-i')
  if (opts.contextLines > 0) args.push('-C', String(opts.contextLines))
  args.push('-e', opts.query, '--', startTarget)

  return new Promise<SearchHit[]>((resolve, reject) => {
    const child = spawn(bin, args, { cwd: vaultRootAbs, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdoutBuf = ''
    let stderr = ''
    let settled = false

    const timeoutMs = opts.timeoutMs ?? DEFAULT_RG_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | null = null

    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      child.kill('SIGTERM')
      reject(new SearchAbortedError())
    }

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      opts.signal?.removeEventListener('abort', onAbort)
    }

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort()
        return
      }
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        child.kill('SIGTERM')
        reject(new VaultError(`搜索超时（超过 ${timeoutMs}ms）`))
      }, timeoutMs)
      timer.unref()
    }

    const collector = createRgCollector({
      vaultRoot: vaultRootAbs,
      contextLines: opts.contextLines,
      limit: opts.limit,
      excludeArchiveDir: opts.excludeArchiveDir,
      onLimitReached: () => {
        child.kill('SIGTERM')
      },
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (collector.limitReached) return
      stdoutBuf += chunk
      let start = 0
      let nl = stdoutBuf.indexOf('\n', start)
      while (nl !== -1) {
        collector.pushLine(stdoutBuf.slice(start, nl))
        start = nl + 1
        if (collector.limitReached) break
        nl = stdoutBuf.indexOf('\n', start)
      }
      stdoutBuf = start > 0 ? stdoutBuf.slice(start) : stdoutBuf
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      cleanup()
      if (err.code === 'ENOENT') {
        if (!opts.rgBin) rgAvailable = false
        reject(new RgUnavailableError())
      } else {
        reject(err)
      }
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (stdoutBuf.trim() && !collector.limitReached) collector.pushLine(stdoutBuf.trim())
      collector.flush()
      if (collector.limitReached || code === 0 || code === 1) {
        if (!opts.rgBin) rgAvailable = true
        resolve(collector.hits)
        return
      }
      reject(new VaultError(`搜索失败: ${stderr.trim() || `rg 退出码 ${code}`}`))
    })
  })
}

export async function searchNotes(ctx: VaultCtx, opts: SearchOptions): Promise<SearchHit[]> {
  if (opts.query.includes('\0')) {
    throw new VaultError('查询词不能包含空字节 (NUL)')
  }
  const limit = opts.limit ?? 50
  const contextLines = opts.contextLines ?? 0
  if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > MAX_CONTEXT_LINES) {
    throw new VaultError(`contextLines 必须为 0 到 ${MAX_CONTEXT_LINES} 之间的整数`)
  }
  const regex = Boolean(opts.regex)
  if (!regex && opts.query.length > MAX_FIXED_QUERY_LENGTH) {
    throw new VaultError(`查询词长度超过上限（最多 ${MAX_FIXED_QUERY_LENGTH} 字符）`)
  }
  const pathOnly = Boolean(opts.pathOnly)
  const ignoreCase = Boolean(opts.ignoreCase)
  const engine = opts.engine ?? 'auto'
  const archiveDir = archiveDirOf(ctx)

  const startDir = opts.dir ? resolveDir(ctx.root, opts.dir) : ctx.root
  const startRel = relative(ctx.root, startDir).split(sep).join('/')
  const includeArchived = effectiveIncludeArchived(
    { includeArchived: opts.includeArchived, dir: startRel || undefined },
    archiveDir,
  )

  if (pathOnly || engine === 'js') {
    if (opts.signal?.aborted) throw new SearchAbortedError()
    return searchWithJs(ctx, {
      query: opts.query,
      regex,
      pathOnly,
      ignoreCase,
      contextLines,
      limit,
      dir: opts.dir,
      includeArchived,
    })
  }

  if (!existsSync(startDir) || !statSync(startDir).isDirectory()) {
    throw new VaultError(`目录不存在或不是目录: ${opts.dir ?? '.'}`)
  }

  if (engine === 'auto' && !opts.rgBin && rgAvailable === false) {
    if (opts.signal?.aborted) throw new SearchAbortedError()
    return searchWithJs(ctx, {
      query: opts.query,
      regex,
      pathOnly: false,
      ignoreCase,
      contextLines,
      limit,
      dir: opts.dir,
      includeArchived,
    })
  }

  try {
    return await searchWithRg(ctx, startDir, {
      query: opts.query,
      regex,
      ignoreCase,
      contextLines,
      limit,
      rgBin: opts.rgBin,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      excludeArchiveDir: includeArchived ? undefined : archiveDir,
    })
  } catch (err) {
    if (err instanceof RgUnavailableError && engine === 'auto') {
      if (opts.signal?.aborted) throw new SearchAbortedError()
      return searchWithJs(ctx, {
        query: opts.query,
        regex,
        pathOnly: false,
        ignoreCase,
        contextLines,
        limit,
        dir: opts.dir,
        includeArchived,
      })
    }
    throw err
  }
}
