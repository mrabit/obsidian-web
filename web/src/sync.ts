export type SyncStatus = 'live' | 'polling' | 'reconnecting'

export interface SyncChangePayload {
  paths: string[]
  structural: boolean
  ts: number
}

export interface SyncEventSourceLike {
  addEventListener(type: string, fn: (ev: { data?: string }) => void): void
  close(): void
  onerror: (() => void) | null
}

export interface VaultSyncOptions {
  url?: string
  createEventSource?: (url: string) => SyncEventSourceLike
  /** 超过该时间未收到任何 SSE 事件则视为被反代缓冲/卡死，自动降级为短轮询（默认 35s） */
  heartbeatTimeoutMs?: number
  /** 降级轮询周期（默认 2.5s） */
  pollIntervalMs?: number
  onStatusChange: (status: SyncStatus) => void
  onChange: (payload: SyncChangePayload) => void
  onPollTick: () => void
  onReconnect: () => void
}

const DEFAULT_HEARTBEAT_TIMEOUT_MS = 35_000
const DEFAULT_POLL_INTERVAL_MS = 2500

/**
 * 浏览器端实时同步管理器：
 * - 主通道使用 EventSource(/api/events) 接收服务端实时推送；
 * - 若反代网关缓冲响应或提前截断长连接（心跳看门狗超时或 onerror），自动降级短轮询；
 * - 一旦重新收到 ready / ping / change，立刻停掉降级轮询并切回纯 SSE 推送。
 */
export class VaultSyncClient {
  private readonly url: string
  private readonly createEventSource: (url: string) => SyncEventSourceLike
  private readonly heartbeatTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly onStatusChange: (status: SyncStatus) => void
  private readonly onChange: (payload: SyncChangePayload) => void
  private readonly onPollTick: () => void
  private readonly onReconnect: () => void

  private es: SyncEventSourceLike | null = null
  private status: SyncStatus = 'reconnecting'
  private hasConnectedOnce = false
  private stopped = false
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null

  constructor(opts: VaultSyncOptions) {
    this.url = opts.url ?? '/api/events'
    this.createEventSource =
      opts.createEventSource ?? ((u) => new EventSource(u) as unknown as SyncEventSourceLike)
    this.heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.onStatusChange = opts.onStatusChange
    this.onChange = opts.onChange
    this.onPollTick = opts.onPollTick
    this.onReconnect = opts.onReconnect
  }

  getStatus(): SyncStatus {
    return this.status
  }

  start(): void {
    if (this.es || this.stopped) return
    const es = this.createEventSource(this.url)
    this.es = es
    this.resetWatchdog()

    es.addEventListener('ready', () => {
      if (this.stopped) return
      const isReconnect = this.hasConnectedOnce
      this.hasConnectedOnce = true
      this.enterLive()
      if (isReconnect) {
        this.onReconnect()
      }
    })

    es.addEventListener('ping', () => {
      if (this.stopped) return
      this.enterLive()
    })

    es.addEventListener('change', (ev) => {
      if (this.stopped) return
      this.enterLive()
      if (!ev.data) return
      try {
        const parsed = JSON.parse(ev.data) as Partial<SyncChangePayload>
        this.onChange({
          paths: Array.isArray(parsed.paths) ? parsed.paths : [],
          structural: Boolean(parsed.structural),
          ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
        })
      } catch {
        // 忽略非法 JSON 事件
      }
    })

    es.onerror = () => {
      if (this.stopped) return
      this.setStatus('reconnecting')
      this.startFallbackPolling()
    }
  }

  stop(): void {
    this.stopped = true
    this.clearWatchdog()
    this.stopFallbackPolling()
    if (this.es) {
      this.es.close()
      this.es = null
    }
  }

  private setStatus(next: SyncStatus): void {
    if (this.status === next) return
    this.status = next
    this.onStatusChange(next)
  }

  private enterLive(): void {
    this.stopFallbackPolling()
    this.resetWatchdog()
    this.setStatus('live')
  }

  private resetWatchdog(): void {
    this.clearWatchdog()
    this.watchdogTimer = setTimeout(() => {
      if (this.stopped) return
      this.setStatus('polling')
      this.startFallbackPolling()
    }, this.heartbeatTimeoutMs)
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer)
      this.watchdogTimer = null
    }
  }

  private startFallbackPolling(): void {
    if (this.pollTimer !== null || this.stopped) return
    this.pollTimer = setInterval(() => {
      if (this.stopped) return
      this.onPollTick()
    }, this.pollIntervalMs)
  }

  private stopFallbackPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }
}
