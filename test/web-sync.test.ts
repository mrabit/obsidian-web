import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createLatestRequestGuard,
  createNoteNavigationGate,
  fetchGraph,
  fetchNote,
  fetchNotes,
  isAbortError,
  safeDecodeHash,
  searchVault,
} from '../web/src/api.ts'
import { VaultSyncClient, type SyncEventSourceLike, type SyncStatus } from '../web/src/sync.ts'

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

class FakeEventSource implements SyncEventSourceLike {
  onerror: (() => void) | null = null
  closed = false
  private readonly listeners = new Map<string, Array<(ev: { data?: string }) => void>>()

  addEventListener(type: string, fn: (ev: { data?: string }) => void): void {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }

  emit(type: string, data?: unknown): void {
    const payload = data === undefined ? undefined : JSON.stringify(data)
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ data: payload })
    }
  }

  triggerError(): void {
    this.onerror?.()
  }

  close(): void {
    this.closed = true
  }
}

test('VaultSyncClient 正常接收 ready/change，并在非首次 ready 时触发重连校准', () => {
  const es = new FakeEventSource()
  const statuses: SyncStatus[] = []
  const changes: Array<{ paths: string[]; structural: boolean; ts: number }> = []
  let reconnects = 0

  const client = new VaultSyncClient({
    createEventSource: () => es,
    heartbeatTimeoutMs: 5000,
    pollIntervalMs: 500,
    onStatusChange: (s) => statuses.push(s),
    onChange: (c) => changes.push(c),
    onPollTick: () => {},
    onReconnect: () => {
      reconnects++
    },
  })

  try {
    client.start()
    es.emit('ready', { ts: 1 })
    assert.equal(client.getStatus(), 'live')
    assert.equal(reconnects, 0)

    es.emit('change', { paths: ['a.md'], structural: false, ts: 2 })
    assert.deepEqual(changes, [{ paths: ['a.md'], structural: false, ts: 2 }])

    // 模拟断线重连后收到第二次 ready
    es.emit('ready', { ts: 3 })
    assert.equal(reconnects, 1)
    assert.equal(statuses.includes('live'), true)
  } finally {
    client.stop()
    assert.equal(es.closed, true)
  }
})

test('VaultSyncClient 在心跳超时时自动降级为轮询，收到 ping 后自动恢复 live 并停表', async () => {
  const es = new FakeEventSource()
  const statuses: SyncStatus[] = []
  let pollTicks = 0

  const client = new VaultSyncClient({
    createEventSource: () => es,
    heartbeatTimeoutMs: 80,
    pollIntervalMs: 30,
    onStatusChange: (s) => statuses.push(s),
    onChange: () => {},
    onPollTick: () => {
      pollTicks++
    },
    onReconnect: () => {},
  })

  try {
    client.start()
    es.emit('ready', { ts: 1 })
    assert.equal(client.getStatus(), 'live')

    // 超过 heartbeatTimeoutMs 无事件，进入 polling 并产生轮询 tick
    await wait(160)
    assert.equal(client.getStatus(), 'polling')
    assert.ok(pollTicks >= 1, `应已触发降级轮询，实际 pollTicks=${pollTicks}`)

    // 收到 ping 恢复 live，停止继续轮询
    es.emit('ping', { ts: 2 })
    assert.equal(client.getStatus(), 'live')
    const ticksAfterRecover = pollTicks
    await wait(50)
    assert.equal(pollTicks, ticksAfterRecover)
  } finally {
    client.stop()
  }
})

test('VaultSyncClient 在 onerror 后清理看门狗，不再被过期看门狗误覆写为 polling', async () => {
  const es = new FakeEventSource()
  const statuses: SyncStatus[] = []
  const client = new VaultSyncClient({
    createEventSource: () => es,
    heartbeatTimeoutMs: 50,
    pollIntervalMs: 40,
    onStatusChange: (s) => statuses.push(s),
    onChange: () => {},
    onPollTick: () => {},
    onReconnect: () => {},
  })

  try {
    client.start()
    es.emit('ready', { ts: 1 })
    es.triggerError()
    assert.equal(client.getStatus(), 'reconnecting')
    await wait(90)
    assert.equal(client.getStatus(), 'reconnecting', 'onerror 后不得被旧看门狗覆写为 polling')
    assert.ok(!statuses.includes('polling'))
  } finally {
    client.stop()
  }
})

test('VaultSyncClient 降级轮询异步串行防重入，连续失败按指数退避', async () => {
  const es = new FakeEventSource()
  let concurrent = 0
  let maxConcurrent = 0
  let calls = 0
  const callTimes: number[] = []
  let failOnce = true

  const client = new VaultSyncClient({
    createEventSource: () => es,
    heartbeatTimeoutMs: 5000,
    pollIntervalMs: 25,
    maxPollIntervalMs: 120,
    onStatusChange: () => {},
    onChange: () => {},
    onPollTick: async () => {
      calls++
      callTimes.push(Date.now())
      concurrent++
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      await wait(45)
      concurrent--
      if (failOnce) {
        failOnce = false
        throw new Error('transient network error')
      }
    },
    onReconnect: () => {},
  })

  try {
    client.start()
    es.triggerError()
    await wait(240)
    assert.equal(maxConcurrent, 1, '上一轮异步轮询未完成前绝不重入')
    assert.ok(calls >= 2)
    // 第 1 次失败后，下一次间隔应退避到 >= 45ms（含执行耗时，两次起始间隔 >= 85ms）
    assert.ok(
      callTimes[1] - callTimes[0] >= 75,
      `失败后应退避，实际间隔 ${callTimes[1] - callTimes[0]}ms`,
    )
  } finally {
    client.stop()
  }
})

test('VaultSyncClient 降级轮询 stop+start 与在途异步 tick 重叠后不永久停摆', async () => {
  const es = new FakeEventSource()
  let calls = 0
  let resolveFirst: (() => void) | null = null

  const client = new VaultSyncClient({
    createEventSource: () => es,
    heartbeatTimeoutMs: 5000,
    pollIntervalMs: 20,
    onStatusChange: () => {},
    onChange: () => {},
    onPollTick: async () => {
      calls++
      if (calls === 1) {
        await new Promise<void>((r) => {
          resolveFirst = r
        })
      }
    },
    onReconnect: () => {},
  })

  try {
    client.start()
    // epoch 1：开始第 1 次异步轮询并挂起
    es.triggerError()
    await wait(40)
    assert.equal(calls, 1)
    assert.ok(resolveFirst)

    // 在第 1 次尚未结束时恢复 live（stop）再断连（start 新 epoch），并等新 epoch 定时器越过一次
    es.emit('ping', { ts: 2 })
    es.triggerError()
    await wait(40)
    assert.equal(calls, 1, '第 1 次仍在飞时不得并发重入')

    // 释放第 1 次，必须自动续上新 epoch 调度，不能永久停摆
    ;(resolveFirst as () => void)()
    await wait(70)
    assert.ok(calls >= 2, `释放旧 tick 后必须继续轮询，实际 calls=${calls}`)
  } finally {
    client.stop()
  }
})

test('VaultSyncClient 发生 onerror 时切为 reconnecting 并开启降级轮询，stop 后彻底停止', async () => {
  const es = new FakeEventSource()
  let pollTicks = 0

  const client = new VaultSyncClient({
    createEventSource: () => es,
    heartbeatTimeoutMs: 5000,
    pollIntervalMs: 25,
    onStatusChange: () => {},
    onChange: () => {},
    onPollTick: () => {
      pollTicks++
    },
    onReconnect: () => {},
  })

  client.start()
  es.emit('ready', { ts: 1 })
  es.triggerError()
  assert.equal(client.getStatus(), 'reconnecting')

  await wait(70)
  assert.ok(pollTicks >= 1)

  client.stop()
  assert.equal(es.closed, true)
  const ticksAfterStop = pollTicks
  await wait(60)
  assert.equal(pollTicks, ticksAfterStop)
})

test('createLatestRequestGuard 丢弃乱序晚到的旧请求', () => {
  const guard = createLatestRequestGuard()
  const t1 = guard.next()
  assert.equal(guard.isCurrent(t1), true)
  const t2 = guard.next()
  assert.equal(guard.isCurrent(t1), false)
  assert.equal(guard.isCurrent(t2), true)
})

test('createNoteNavigationGate 隔离用户切页与后台刷新、防并发后台刷新乱序及异常回滚', () => {
  const gate = createNoteNavigationGate()

  // 初始打开 A.md 并落地
  const navA = gate.beginUserNavigation('A.md')
  assert.equal(gate.canCommit(navA), true)
  gate.markLoaded('A.md', navA)

  // 同路径用户跳转（例如 [[A#heading]]）在途时，也必须拦截后台刷新
  const navASame = gate.beginUserNavigation('A.md')
  assert.equal(gate.beginBackgroundRefresh('A.md'), null)
  gate.markLoaded('A.md', navASame)

  // 用户点击 B.md（请求尚在途），此时后台轮询试图刷新 A.md 应直接被拒，且不作废 B.md
  const navB = gate.beginUserNavigation('B.md')
  const bgDuringNav = gate.beginBackgroundRefresh('A.md')
  assert.equal(bgDuringNav, null)
  assert.equal(gate.canCommit(navB), true)

  // 模拟 B.md 遇瞬态网络错误回滚：desiredPath 退回 A.md，后台刷新恢复放行
  gate.rollbackUserNavigation(navB)
  assert.equal(gate.getDesiredPath(), 'A.md')
  const bgAfterRollback = gate.beginBackgroundRefresh('A.md')
  assert.ok(bgAfterRollback !== null)
  assert.equal(gate.canCommit(bgAfterRollback), true)

  // 并发两次对 A.md 的后台刷新：较早的 bg1 晚到时必须被作废，只允许最新的 bg2 提交
  const bg1 = gate.beginBackgroundRefresh('A.md')
  const bg2 = gate.beginBackgroundRefresh('A.md')
  assert.ok(bg1 !== null && bg2 !== null)
  assert.equal(gate.canCommit(bg1), false)
  assert.equal(gate.canCommit(bg2), true)

  // 用户发起新切页 C.md 后，在途的 bg2 立即失效
  const navC = gate.beginUserNavigation('C.md')
  assert.equal(gate.canCommit(bg2), false)
  assert.equal(gate.canCommit(navC), true)

  // 非规范路径（缺 .md）加载后，markLoaded 应将 desiredPath 同步为规范路径，确保后续后台刷新不被拦死
  const navNoExt = gate.beginUserNavigation('技术/nginx')
  assert.equal(gate.canCommit(navNoExt), true)
  gate.markLoaded('技术/nginx.md', navNoExt)
  assert.equal(gate.getDesiredPath(), '技术/nginx.md')
  assert.equal(gate.getLoadedPath(), '技术/nginx.md')
  assert.ok(gate.beginBackgroundRefresh('技术/nginx.md') !== null)

  // 非规范路径首次 404 后经后台同步恢复为规范路径时，markLoaded 亦须同步 desiredPath，且过期 ticket 不应污染状态
  const navDraft = gate.beginUserNavigation('draft')
  gate.markLoaded('draft', navDraft)
  const bgOld = gate.beginBackgroundRefresh('draft')
  const bgRecover = gate.beginBackgroundRefresh('draft')
  assert.ok(bgOld !== null && bgRecover !== null)
  gate.markLoaded('stale.md', bgOld)
  assert.equal(gate.getLoadedPath(), 'draft', '过期后台 ticket 不得污染 loadedPath')
  gate.markLoaded('draft.md', bgRecover)
  assert.equal(gate.getDesiredPath(), 'draft.md')
  assert.equal(gate.getLoadedPath(), 'draft.md')
  assert.ok(
    gate.beginBackgroundRefresh('draft.md') !== null,
    '404 恢复规范路径后后续后台同步必须继续生效',
  )
})

test('safeDecodeHash 对合法编码正常解码，对非法百分号序列降级不抛异常', () => {
  assert.equal(safeDecodeHash('#%E9%85%8D%E7%BD%AE'), '配置')
  assert.equal(safeDecodeHash('#100%'), '100%')
  assert.equal(safeDecodeHash(''), undefined)
})

test('api.ts fetch* 正确处理 200/304/404/非字符串错误并透传 AbortSignal', async () => {
  const prevFetch = globalThis.fetch
  const seenSignals: Array<AbortSignal | null | undefined> = []
  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenSignals.push(init?.signal)
      const url = String(input)
      if (url === '/api/notes') {
        return new Response(
          JSON.stringify({ notes: [{ path: 'a.md', bytes: 10, mtime: '2026-01-01T00:00:00Z' }] }),
          {
            status: 200,
          },
        )
      }
      if (url.startsWith('/api/note?path=304')) return new Response(null, { status: 304 })
      if (url.startsWith('/api/note?path=404')) return new Response(null, { status: 404 })
      if (url.startsWith('/api/note?path=500')) {
        return new Response(JSON.stringify({ error: { code: -32603 } }), { status: 500 })
      }
      if (url === '/api/graph') {
        if ((init?.headers as Record<string, string>)?.['If-None-Match'] === '"etag1"') {
          return new Response(null, { status: 304 })
        }
        return new Response(JSON.stringify({ nodes: [], edges: [] }), {
          status: 200,
          headers: { etag: 'W/"etag1"' },
        })
      }
      if (url.startsWith('/api/search?')) {
        return new Response(JSON.stringify({ hits: [{ path: 'a.md', line: 1, text: 'hi' }] }), {
          status: 200,
        })
      }
      return new Response(null, { status: 404 })
    }) as typeof fetch

    const ac = new AbortController()
    const notes = await fetchNotes(ac.signal)
    assert.equal(notes.length, 1)
    assert.deepEqual(await fetchNote('304', 'e1', ac.signal), { status: 'not-modified' })
    assert.deepEqual(await fetchNote('404', undefined, ac.signal), { status: 'not-found' })
    await assert.rejects(() => fetchNote('500'), /读取笔记失败 \(500\)/)

    const g1 = await fetchGraph(undefined, ac.signal)
    assert.equal(g1.status, 'ok')
    if (g1.status === 'ok') assert.equal(g1.etag, 'etag1')
    assert.deepEqual(await fetchGraph('etag1', ac.signal), { status: 'not-modified' })

    const hits = await searchVault({
      query: 'hi',
      mode: 'content',
      ignoreCase: true,
      signal: ac.signal,
    })
    assert.equal(hits.length, 1)
    assert.ok(seenSignals.every((s) => s === undefined || s === ac.signal))
    assert.equal(isAbortError(new DOMException('aborted', 'AbortError')), true)
    assert.equal(isAbortError(new Error('other')), false)
  } finally {
    globalThis.fetch = prevFetch
  }
})
