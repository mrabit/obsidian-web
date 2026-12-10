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
  /** 降级轮询基础周期（默认 2.5s；连续失败时指数退避） */
  pollIntervalMs?: number
  /** 降级轮询退避上限（默认 30s） */
  maxPollIntervalMs?: number
  onStatusChange: (status: SyncStatus) => void
  onChange: (payload: SyncChangePayload) => void
  onPollTick: () => void | Promise<void>
  onReconnect: () => void
}

const DEFAULT_HEARTBEAT_TIMEOUT_MS = 35_000
const DEFAULT_POLL_INTERVAL_MS = 2500
const DEFAULT_MAX_POLL_INTERVAL_MS = 30_000

function isPageHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

/**
 * 浏览器端实时同步管理器：
 * - 主通道使用 EventSource(/api/events) 接收服务端实时推送；
 * - 若反代网关缓冲响应或提前截断长连接（心跳看门狗超时或 onerror），自动降级短轮询；
 * - 降级轮询串行防重入（等上一轮完成再排下一轮）、失败指数退避、后台标签页自动暂停；
 * - 一旦重新收到 ready / ping / change，立刻停掉降级轮询并切回纯 SSE 推送。
 */
export class VaultSyncClient {
  private readonly url: string
  private readonly createEventSource: (url: string) => SyncEventSourceLike
  private readonly heartbeatTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly maxPollIntervalMs: number
  private readonly onStatusChange: (status: SyncStatus) => void
  private readonly onChange: (payload: SyncChangePayload) => void
  private readonly onPollTick: () => void | Promise<void>
  private readonly onReconnect: () => void

  private es: SyncEventSourceLike | null = null
  private status: SyncStatus = 'reconnecting'
  private hasConnectedOnce = false
  private stopped = false
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private pollingActive = false
  private pollInFlight = false
  private consecutivePollFailures = 0
  private pollEpoch = 0
  private readonly handleVisibilityChange = () => {
    if (this.stopped || !this.pollingActive) return
    if (isPageHidden()) {
      this.clearPollTimer()
      return
    }
    // 回到前台且当前不在飞行中：立刻补一次拉取并恢复调度
    if (!this.pollInFlight && this.pollTimer === null) {
      this.executePollTick(this.pollEpoch)
    }
  }

  constructor(opts: VaultSyncOptions) {
    this.url = opts.url ?? '/api/events'
    this.createEventSource =
      opts.createEventSource ?? ((u) => new EventSource(u) as unknown as SyncEventSourceLike)
    this.heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.maxPollIntervalMs = Math.max(
      this.pollIntervalMs,
      opts.maxPollIntervalMs ?? DEFAULT_MAX_POLL_INTERVAL_MS,
    )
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
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange)
    }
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
      this.clearWatchdog()
      this.setStatus('reconnecting')
      this.startFallbackPolling()
    }
  }

  stop(): void {
    this.stopped = true
    this.clearWatchdog()
    this.stopFallbackPolling()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange)
    }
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

  private currentPollDelay(): number {
    if (this.consecutivePollFailures === 0) return this.pollIntervalMs
    const factor = 2 ** Math.min(this.consecutivePollFailures, 4)
    return Math.min(this.pollIntervalMs * factor, this.maxPollIntervalMs)
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }

  private scheduleNextPoll(epoch: number): void {
    if (this.stopped || !this.pollingActive || epoch !== this.pollEpoch) return
    if (isPageHidden()) return
    this.clearPollTimer()
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      this.executePollTick(epoch)
    }, this.currentPollDelay())
  }

  private executePollTick(epoch: number): void {
    if (this.stopped || !this.pollingActive || epoch !== this.pollEpoch || this.pollInFlight) {
      return
    }
    if (isPageHidden()) return
    this.pollInFlight = true
    const finishPoll = (failed: boolean): void => {
      this.pollInFlight = false
      // 仅当前活跃 epoch 才更新退避计数，避免过期的旧 epoch 污染新周期
      if (epoch === this.pollEpoch) {
        this.consecutivePollFailures = failed ? this.consecutivePollFailures + 1 : 0
      }
      // 若期间经历了 stop+start 切入新 epoch 且新 epoch 因 pollInFlight 跳过未排定时器，这里立即续上
      if (!this.stopped && this.pollingActive && this.pollTimer === null) {
        this.scheduleNextPoll(this.pollEpoch)
      }
    }

    let ret: void | Promise<void>
    try {
      ret = this.onPollTick()
    } catch {
      finishPoll(true)
      return
    }
    if (ret && typeof (ret as PromiseLike<void>).then === 'function') {
      void Promise.resolve(ret).then(
        () => finishPoll(false),
        () => finishPoll(true),
      )
    } else {
      finishPoll(false)
    }
  }

  private startFallbackPolling(): void {
    if (this.pollingActive || this.stopped) return
    this.pollingActive = true
    this.consecutivePollFailures = 0
    this.pollEpoch += 1
    this.scheduleNextPoll(this.pollEpoch)
  }

  private stopFallbackPolling(): void {
    this.pollingActive = false
    this.consecutivePollFailures = 0
    this.pollEpoch += 1
    this.clearPollTimer()
  }
}
