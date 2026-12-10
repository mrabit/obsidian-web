import { existsSync, lstatSync, readdirSync, type Dirent, type Stats } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { isExcluded } from './paths.ts'
import type { VaultChangeNotice } from './vault.ts'

export const MAX_SSE_CLIENTS = 50
export const DEFAULT_WATCH_INTERVAL_MS = 1500
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000
export const DEFAULT_DEBOUNCE_MS = 80

export interface VaultChangeEvent extends VaultChangeNotice {
  ts: number
}

export interface SseClient {
  send(event: string, data: unknown): void
  close(): void
}

export interface VaultChangeHubOptions {
  root: string
  watchIntervalMs?: number
  heartbeatIntervalMs?: number
  debounceMs?: number
  maxClients?: number
}

function lstatOrNull(abs: string): Stats | null {
  try {
    return lstatSync(abs)
  } catch {
    return null
  }
}

function fingerprintOf(st: Stats): string {
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
}

/** 轻量扫描 vault 内全部 .md 文件的指纹（ino/size/mtimeMs/ctimeMs），与索引缓存及 listNotes 口径一致 */
function scanVaultFingerprints(root: string): Map<string, string> {
  const map = new Map<string, string>()
  if (!existsSync(root)) return map
  const walk = (absDir: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const name = entry.name
      const abs = join(absDir, name)
      const rel = relative(root, abs).split(sep).join('/')
      if (isExcluded(rel)) continue
      if (entry.isDirectory()) {
        walk(abs)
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
        const st = lstatOrNull(abs)
        if (!st || st.isSymbolicLink() || !st.isFile()) continue
        map.set(rel, fingerprintOf(st))
      } else if (isUnknownType) {
        // 兼容返回 DT_UNKNOWN 的文件系统（部分 XFS / NFS / SMB / FUSE 挂载卷）
        const st = lstatOrNull(abs)
        if (!st || st.isSymbolicLink()) continue
        if (st.isDirectory()) {
          walk(abs)
        } else if (st.isFile() && name.toLowerCase().endsWith('.md')) {
          map.set(rel, fingerprintOf(st))
        }
      }
    }
  }
  walk(root)
  return map
}

/**
 * 进程内 Vault 变更广播中心：
 * - MCP 写入成功后调用 notify() 毫秒级推送给所有订阅者；
 * - 仅当存在活跃订阅者时启用按需轮询兜底，捕获宿主机/外部程序直接改盘；
 * - close() 主动停止所有定时器并断开所有 SSE 客户端，防止 server.close() 挂起。
 */
export class VaultChangeHub {
  private readonly root: string
  private readonly watchIntervalMs: number
  private readonly heartbeatIntervalMs: number
  private readonly debounceMs: number
  private readonly maxClients: number

  private readonly clients = new Set<SseClient>()
  private closed = false
  private watchTimer: ReturnType<typeof setInterval> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private pendingPaths = new Set<string>()
  private pendingStructural = false
  private lastSnapshot: Map<string, string> | null = null

  constructor(opts: VaultChangeHubOptions) {
    this.root = opts.root
    this.watchIntervalMs = opts.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.maxClients = opts.maxClients ?? MAX_SSE_CLIENTS
  }

  clientCount(): number {
    return this.clients.size
  }

  subscribe(client: SseClient): (() => void) | null {
    if (this.closed || this.clients.size >= this.maxClients) return null
    this.clients.add(client)
    try {
      client.send('ready', { ts: Date.now() })
    } catch {
      this.clients.delete(client)
      return null
    }
    if (this.clients.size === 1) {
      this.startBackground()
    }
    let unsubscribed = false
    return () => {
      if (unsubscribed) return
      unsubscribed = true
      this.clients.delete(client)
      if (this.clients.size === 0) {
        this.stopBackground()
      }
    }
  }

  notify(change: VaultChangeNotice): void {
    if (this.closed || this.clients.size === 0) return
    // 仅对本次变更的路径增量刷新基线：既避免同一次进程内写入被下次轮询重复广播，又不吞掉并发发生的其他外部磁盘改动
    if (this.lastSnapshot !== null) {
      for (const rel of change.paths) {
        if (isExcluded(rel) || !rel.toLowerCase().endsWith('.md')) {
          this.lastSnapshot.delete(rel)
          continue
        }
        const st = lstatOrNull(join(this.root, rel))
        if (st && !st.isSymbolicLink() && st.isFile()) {
          this.lastSnapshot.set(rel, fingerprintOf(st))
        } else {
          this.lastSnapshot.delete(rel)
        }
      }
    }
    this.enqueue(change)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stopBackground()
    const snapshot = [...this.clients]
    this.clients.clear()
    for (const client of snapshot) {
      try {
        client.close()
      } catch {
        // 忽略已经断开的连接错误
      }
    }
  }

  private startBackground(): void {
    this.lastSnapshot = scanVaultFingerprints(this.root)
    if (this.watchIntervalMs > 0) {
      this.watchTimer = setInterval(() => this.pollExternalChanges(), this.watchIntervalMs)
      this.watchTimer.unref()
    }
    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(
        () => this.broadcast('ping', { ts: Date.now() }),
        this.heartbeatIntervalMs,
      )
      this.heartbeatTimer.unref()
    }
  }

  private stopBackground(): void {
    if (this.watchTimer) {
      clearInterval(this.watchTimer)
      this.watchTimer = null
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.pendingPaths.clear()
    this.pendingStructural = false
    this.lastSnapshot = null
  }

  private pollExternalChanges(): void {
    if (this.closed || this.clients.size === 0 || this.lastSnapshot === null) return
    const next = scanVaultFingerprints(this.root)
    const prev = this.lastSnapshot
    const changedPaths: string[] = []
    let structural = false

    for (const [path, fp] of next) {
      const oldFp = prev.get(path)
      if (oldFp === undefined) {
        changedPaths.push(path)
        structural = true
      } else if (oldFp !== fp) {
        changedPaths.push(path)
      }
    }
    for (const path of prev.keys()) {
      if (!next.has(path)) {
        changedPaths.push(path)
        structural = true
      }
    }

    this.lastSnapshot = next
    if (changedPaths.length > 0) {
      this.enqueue({ paths: changedPaths, structural })
    }
  }

  private enqueue(change: VaultChangeNotice): void {
    for (const p of change.paths) this.pendingPaths.add(p)
    if (change.structural) this.pendingStructural = true
    if (this.debounceTimer) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      const paths = [...this.pendingPaths]
      const structural = this.pendingStructural
      this.pendingPaths.clear()
      this.pendingStructural = false
      if (paths.length === 0 && !structural) return
      const payload: VaultChangeEvent = { paths, structural, ts: Date.now() }
      this.broadcast('change', payload)
    }, this.debounceMs)
    this.debounceTimer.unref()
  }

  private broadcast(event: string, data: unknown): void {
    for (const client of [...this.clients]) {
      try {
        client.send(event, data)
      } catch {
        this.clients.delete(client)
        try {
          client.close()
        } catch {
          // 忽略关闭异常
        }
      }
    }
    if (this.clients.size === 0) {
      this.stopBackground()
    }
  }
}
