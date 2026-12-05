import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { isExcluded, resolveDir } from './paths.ts'
import { VaultError, listNotes, type VaultCtx } from './vault.ts'

/** 正则长度上限，降低复杂模式带来的回溯风险 */
const MAX_REGEX_LENGTH = 500

/** 单行回传最大字符数 */
const MAX_LINE_CHARS = 300

/** 上下文行上限 */
export const MAX_CONTEXT_LINES = 5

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
  /** 默认 auto：内容搜索优先走 ripgrep，不可用时回退纯 JS */
  engine?: 'auto' | 'rg' | 'js'
  /** 覆盖 ripgrep 可执行文件路径（主要用于测试） */
  rgBin?: string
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
    hasWildcardOrClass: boolean
  }
  const stack: GroupState[] = []
  let inClass = false
  let unboundedWildcardCount = 0

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      const next = pattern[i + 1]
      if (next && 'dDwWsS'.includes(next) && stack.length > 0) {
        stack[stack.length - 1].hasWildcardOrClass = true
      }
      i++
      continue
    }
    if (inClass) {
      if (ch === ']') inClass = false
      continue
    }
    if (ch === '[') {
      inClass = true
      if (stack.length > 0) stack[stack.length - 1].hasWildcardOrClass = true
      continue
    }
    if (ch === '.') {
      if (stack.length > 0) stack[stack.length - 1].hasWildcardOrClass = true
      if (pattern[i + 1] === '*' || pattern[i + 1] === '+') {
        unboundedWildcardCount++
        if (unboundedWildcardCount >= 3) return true
      }
      continue
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false, hasWildcardOrClass: false })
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
        // 带分支且含字符类/通配符的重复组极易重叠回溯，如 (\w|[a-z])+ / (.|\n)+
        if (group.hasAlternation && group.hasWildcardOrClass) return true
      }
      if (stack.length > 0 && group) {
        const parent = stack[stack.length - 1]
        if (group.hasQuantifier || outerQuant) parent.hasQuantifier = true
        if (group.hasWildcardOrClass) parent.hasWildcardOrClass = true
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
  },
): SearchHit[] {
  const matcher = buildMatcher(opts.query, opts.regex, opts.ignoreCase)
  const hits: SearchHit[] = []

  for (const note of listNotes(ctx, { dir: opts.dir, limit: 50_000 })) {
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
  onLimitReached?: () => void
}) {
  const hits: SearchHit[] = []
  let currentRel: string | null = null
  let currentExcluded = false
  let fileLines = new Map<number, string>()
  let fileMatches: number[] = []
  let limitReached = false

  const flush = (): void => {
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
      const rel = relative(opts.vaultRoot, rawPath).split(sep).join('/')
      currentRel = rel
      // 二次兜底校验：防止区分大小写文件系统上 .OBSIDIAN 等目录绕过 glob
      currentExcluded = !rel || rel.startsWith('../') || isExcluded(rel)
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
      fileLines.set(data.line_number, trimLine(data.lines.text))
      if (ev.type === 'match') {
        fileMatches.push(data.line_number)
        // 无上下文行且已攒够 limit 时直接冲刷并提前中止 rg
        if (opts.contextLines === 0 && hits.length + fileMatches.length >= opts.limit) {
          flush()
        }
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
  },
): Promise<SearchHit[]> {
  if (opts.regex && opts.query.length > MAX_REGEX_LENGTH) {
    throw new VaultError(`正则长度超过上限（最多 ${MAX_REGEX_LENGTH} 字符）`)
  }

  const bin = opts.rgBin ?? 'rg'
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
  if (!opts.regex) args.push('-F')
  if (opts.ignoreCase) args.push('-i')
  if (opts.contextLines > 0) args.push('-C', String(opts.contextLines))
  args.push('-e', opts.query, '--', startDir)

  return new Promise<SearchHit[]>((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdoutBuf = ''
    let stderr = ''
    let settled = false

    const collector = createRgCollector({
      vaultRoot: ctx.root,
      contextLines: opts.contextLines,
      limit: opts.limit,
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
  const limit = opts.limit ?? 50
  const contextLines = opts.contextLines ?? 0
  if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > MAX_CONTEXT_LINES) {
    throw new VaultError(`contextLines 必须为 0 到 ${MAX_CONTEXT_LINES} 之间的整数`)
  }
  const regex = Boolean(opts.regex)
  const pathOnly = Boolean(opts.pathOnly)
  const ignoreCase = Boolean(opts.ignoreCase)
  const engine = opts.engine ?? 'auto'

  if (pathOnly || engine === 'js') {
    return searchWithJs(ctx, {
      query: opts.query,
      regex,
      pathOnly,
      ignoreCase,
      contextLines,
      limit,
      dir: opts.dir,
    })
  }

  const startDir = opts.dir ? resolveDir(ctx.root, opts.dir) : ctx.root
  if (!existsSync(startDir) || !statSync(startDir).isDirectory()) {
    throw new VaultError(`目录不存在或不是目录: ${opts.dir ?? '.'}`)
  }

  if (engine === 'auto' && !opts.rgBin && rgAvailable === false) {
    return searchWithJs(ctx, {
      query: opts.query,
      regex,
      pathOnly: false,
      ignoreCase,
      contextLines,
      limit,
      dir: opts.dir,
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
    })
  } catch (err) {
    if (err instanceof RgUnavailableError && engine === 'auto') {
      return searchWithJs(ctx, {
        query: opts.query,
        regex,
        pathOnly: false,
        ignoreCase,
        contextLines,
        limit,
        dir: opts.dir,
      })
    }
    throw err
  }
}
