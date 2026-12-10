import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { writeAtomic } from './atomic.ts'
import { snapshotId } from './hash.ts'
import { resolveNote, resolveWithin } from './paths.ts'

export interface SnapshotRecord {
  id: string
  path: string
  bytes: number
  createdAt: string
}

/** id 里用 `--` 分隔时间戳与相对路径，路径的斜杠换成 `~`，省掉索引文件 */
const SEP = '--'

/** 合法快照 id 的形状，与 hash.ts 的 snapshotId() 保持一致 */
const ID_RE = /^\d{8}T\d{6}-[0-9a-f]{6}--/

/** 常见文件系统单层文件名上限 255B；减去 `YYYYMMDDTHHMMSS-xxxxxx--`（24B）后留给编码路径 */
const MAX_ENCODED_PATH_BYTES = 255 - 24

/** 超长路径的哈希前缀：`encodeRelPath` 会把 `%` 转成 `%25`，因此 `%h-` 绝不会与普通编码冲突 */
const HASH_PREFIX = '%h-'

/** 每个文件默认保留的快照份数 */
export const DEFAULT_KEEP_PER_NOTE = 30

/** 快照内容预览的字符上限：足够看清 frontmatter 与开头判断该还原哪份，又不至于撑爆回包 */
export const SNAPSHOT_PREVIEW_MAX_CHARS = 20_000

/**
 * 写入前的快照。落在 vault 之外（避免被 Obsidian 索引、被同步工具推送）。
 */
export class SnapshotStore {
  constructor(
    private readonly root: string,
    private readonly vaultRoot: string,
    private readonly keepPerNote: number = DEFAULT_KEEP_PER_NOTE,
  ) {
    mkdirSync(root, { recursive: true })
  }

  /**
   * 备份当前内容，返回快照 id；源文件不存在时返回 null。
   * 只落盘、不截断：写入失败时不能消耗撤销历史，截断由调用方在写成功后调 trim()。
   * 原子写入：中途失败不能留下半截快照冒充有效历史。
   */
  save(absPath: string, relPath: string): string | null {
    if (!existsSync(absPath) || !statSync(absPath).isFile()) return null
    const { key, hash } = pathKeyFor(relPath)
    if (hash) {
      const metaName = `.path-${hash}`
      const metaSt = lstatOrNull(metaName, this.root)
      if (!metaSt || metaSt.isSymbolicLink() || !metaSt.isFile()) {
        writeAtomic(join(this.root, metaName), (tmp) => writeFileSync(tmp, relPath, 'utf8'))
      }
    }
    const id = `${snapshotId()}${SEP}${key}`
    writeAtomic(join(this.root, id), (tmp) => copyFileSync(absPath, tmp))
    return id
  }

  /**
   * 保留最近 keepPerNote 份，删掉更旧的。restore 时传 keepId 保住刚还原的那份。
   * 只看 root 顶层，`trash/` 是目录自然被跳过。
   * 精确比对第一个 `--` 后的完整编码路径（不能用 endsWith，否则文件名含 `--` 的其它笔记会被误伤）。
   */
  trim(relPath: string, keepId?: string): void {
    const { key } = pathKeyFor(relPath)
    const mine = readdirSync(this.root).filter(
      (name) => ID_RE.test(name) && encodedPathOf(name) === key,
    )
    if (mine.length <= this.keepPerNote) return
    // 只有真需要删的时候才 lstat：同一秒内的顺序要靠 mtime 细分（id 里只有整秒 + 随机串）
    const stale = mine
      .map((id) => ({ id, st: lstatOrNull(id, this.root) }))
      .filter((x): x is { id: string; st: Stats } => isRegularFile(x.st))
      .sort(
        (a, b) =>
          createdAtOf(b.id) - createdAtOf(a.id) ||
          b.st.mtimeMs - a.st.mtimeMs ||
          b.id.localeCompare(a.id),
      )
    const excess = stale.length - this.keepPerNote
    const victims: string[] = []
    // 从最旧的开始删，keepId 跳过：刚被还原的那份快照不能被自己顺手截掉
    for (let i = stale.length - 1; i >= 0 && victims.length < excess; i--) {
      if (stale[i].id !== keepId) victims.push(stale[i].id)
    }
    for (const id of victims) unlinkIfExists(join(this.root, id))
    this.cleanupOrphanPathMeta(victims)
  }

  /**
   * 删掉 createdAt 早于 now - days 的快照，返回实际被删的 id。
   * 传 relPath 时只清理这篇笔记的，不传则全局清理。
   */
  prune(days: number, relPath?: string): string[] {
    const cutoff = Date.now() - days * 86_400_000
    const stale = this.list(relPath).filter((s) => new Date(s.createdAt).getTime() < cutoff)
    const removed: string[] = []
    for (const s of stale) {
      if (unlinkIfExists(join(this.root, s.id))) removed.push(s.id)
    }
    this.cleanupOrphanPathMeta(removed)
    return removed
  }

  /** 还原到原始路径，还原前先给当前状态留一份快照 */
  restore(id: string): string {
    const rec = this.record(id)
    const dest = resolveNote(this.vaultRoot, rec.path)
    // 目标路径若已被外部换成目录或非常规文件，提前以相对路径报错，避免 renameSync 抛出含宿主机绝对路径的 EISDIR
    let destStat: Stats | null = null
    try {
      destStat = lstatSync(dest)
    } catch {
      // 目标尚不存在，允许直接还原
    }
    if (destStat && (destStat.isSymbolicLink() || !destStat.isFile())) {
      throw new Error(`还原目标不是普通文件: ${rec.path}`)
    }
    this.save(dest, rec.path)
    mkdirSync(dirname(dest), { recursive: true })
    // 原子还原：先拷到临时文件再 rename，失败时笔记不受影响；copyFileSync 保留权限位
    writeAtomic(dest, (tmp) => copyFileSync(join(this.root, rec.id), tmp))
    // 与 persist 一致：写成功后才截断；keepId 保住刚还原的这份，不被自己顺手删掉
    this.trim(rec.path, rec.id)
    return rec.path
  }

  /** 只读预览快照内容（不写盘、不消耗历史），超过 maxChars 截断并标注总长度 */
  preview(
    id: string,
    maxChars: number = SNAPSHOT_PREVIEW_MAX_CHARS,
  ): { record: SnapshotRecord; content: string; truncated: boolean; totalChars: number } {
    const rec = this.record(id)
    const full = readFileSync(join(this.root, id), 'utf8')
    const truncated = full.length > maxChars
    return {
      record: rec,
      content: truncated ? full.slice(0, maxChars) : full,
      truncated,
      totalChars: full.length,
    }
  }

  /** O(1) 直取单条快照记录，避免全目录扫描 */
  record(id: string): SnapshotRecord {
    if (!ID_RE.test(id) || id.includes('/') || id.includes('\\') || id.includes('\0')) {
      throw new Error(`快照不存在: ${id}`)
    }
    const st = lstatOrNull(id, this.root)
    if (!isRegularFile(st)) throw new Error(`快照不存在: ${id}`)
    const path = decodeRelPath(id, this.root)
    if (path === null) throw new Error(`快照不存在: ${id}`)
    return {
      id,
      path,
      bytes: st.size,
      createdAt: new Date(createdAtOf(id)).toISOString(),
    }
  }

  list(relPath?: string): SnapshotRecord[] {
    if (!existsSync(this.root)) return []
    const filterKey = relPath === undefined ? undefined : pathKeyFor(relPath).key
    return (
      readdirSync(this.root)
        // 只认 snapshotId() 产出的形状：`20261126T110457-3aefd1--路径`。
        // 目录里其它文件（.DS_Store、.path-*、手动放的备份）不是快照，不能参与 prune / restore
        .filter(
          (name) =>
            ID_RE.test(name) && (filterKey === undefined || encodedPathOf(name) === filterKey),
        )
        // 用 lstat 拒绝符号链接，同时跳过 readdir 与 lstat 之间被外部删掉的文件
        .map((id) => ({ id, st: lstatOrNull(id, this.root) }))
        .filter((x): x is { id: string; st: Stats } => isRegularFile(x.st))
        // 新旧以 id 里的时间戳为准（创建时刻，外部改动不了）；同一秒内再用 mtime 的亚毫秒精度细分
        .sort(
          (a, b) =>
            createdAtOf(b.id) - createdAtOf(a.id) ||
            b.st.mtimeMs - a.st.mtimeMs ||
            b.id.localeCompare(a.id),
        )
        .flatMap(({ id, st }) => {
          const path = decodeRelPath(id, this.root)
          if (path === null) return []
          return [
            {
              id,
              path,
              bytes: st.size,
              createdAt: new Date(createdAtOf(id)).toISOString(),
            },
          ]
        })
    )
  }

  /** 删除超长路径快照后，若该 hash 已无任何存活快照，顺手回收 .path-<hash> 侧车文件 */
  private cleanupOrphanPathMeta(removedIds: string[]): void {
    const candidateHashes = new Set<string>()
    for (const id of removedIds) {
      const hash = hashOfId(id)
      if (hash) candidateHashes.add(hash)
    }
    if (candidateHashes.size === 0 || !existsSync(this.root)) return

    const liveHashes = new Set<string>()
    for (const name of readdirSync(this.root)) {
      if (!ID_RE.test(name)) continue
      const hash = hashOfId(name)
      if (hash && candidateHashes.has(hash)) liveHashes.add(hash)
    }
    for (const hash of candidateHashes) {
      if (!liveHashes.has(hash)) {
        unlinkIfExists(join(this.root, `.path-${hash}`))
      }
    }
  }

  moveToTrash(absPath: string, relPath: string): string {
    const trashRoot = join(this.root, 'trash')
    const dest = resolveWithin(trashRoot, relPath)
    mkdirSync(dirname(dest), { recursive: true })
    // 若回收站里已有同名旧版本，先留一份快照再原子覆盖，避免多次删除同名笔记静默丢掉旧版
    const backedUpOld = existsSync(dest) ? this.save(dest, relPath) : null
    writeAtomic(dest, (tmp) => copyFileSync(absPath, tmp))
    if (backedUpOld) this.trim(relPath)
    return dest
  }
}

/**
 * 路径编码必须可逆：文件名本身可能含 ~、-、% 等字符。
 * 编码斜杠为 ~，再各自转义 ~ 与 % 自身，保证 decode 唯一。
 */
function encodeRelPath(relPath: string): string {
  return relPath.replace(/%/g, '%25').replace(/~/g, '%7E').replace(/[\\/]/g, '~')
}

function pathKeyFor(relPath: string): { key: string; hash?: string } {
  const encoded = encodeRelPath(relPath)
  if (Buffer.byteLength(encoded, 'utf8') <= MAX_ENCODED_PATH_BYTES) {
    return { key: encoded }
  }
  const hash = createHash('sha256').update(relPath, 'utf8').digest('hex').slice(0, 32)
  return { key: `${HASH_PREFIX}${hash}`, hash }
}

function encodedPathOf(id: string): string {
  const idx = id.indexOf(SEP)
  return idx === -1 ? '' : id.slice(idx + SEP.length)
}

function hashOfId(id: string): string | null {
  const raw = encodedPathOf(id)
  if (!raw.startsWith(HASH_PREFIX)) return null
  const hash = raw.slice(HASH_PREFIX.length)
  return /^[0-9a-f]{32}$/.test(hash) ? hash : null
}

function unlinkIfExists(absPath: string): boolean {
  try {
    unlinkSync(absPath)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

function isRegularFile(st: Stats | null): st is Stats {
  return st !== null && !st.isSymbolicLink() && st.isFile()
}

/** 文件在 readdir 与 lstat 之间被外部删掉时返回 null，调用方跳过即可 */
function lstatOrNull(name: string, dir: string): Stats | null {
  try {
    return lstatSync(join(dir, name))
  } catch {
    return null
  }
}

/**
 * id 前缀 `20261126T110457` 是 UTC 创建时刻，精确到秒。
 * 新旧判断以它为准：文件 mtime 会被备份回灌、`cp` 之类改写，id 不会。
 */
function createdAtOf(id: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(id)
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0
}

function decodeRelPath(id: string, root: string): string | null {
  const idx = id.indexOf(SEP)
  if (idx === -1) return id
  const raw = id.slice(idx + SEP.length)
  if (raw.startsWith(HASH_PREFIX)) {
    const hash = raw.slice(HASH_PREFIX.length)
    if (!/^[0-9a-f]{32}$/.test(hash)) return null
    const metaName = `.path-${hash}`
    if (!isRegularFile(lstatOrNull(metaName, root))) return null
    try {
      return readFileSync(join(root, metaName), 'utf8')
    } catch {
      return null
    }
  }
  return raw.replace(/~/g, '/').replace(/%7E/gi, '~').replace(/%25/g, '%')
}
