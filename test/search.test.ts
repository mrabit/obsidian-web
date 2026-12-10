import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  VaultError,
  listSnapshots,
  replaceInNote,
  restoreSnapshot,
  readNote,
  writeNote,
} from '../src/vault.ts'
import {
  SearchAbortedError,
  createRgCollector,
  isUnsafeRegex,
  resetRgAvailabilityCache,
  searchNotes,
} from '../src/search.ts'
import { makeSandbox } from './helpers.ts'

afterEach(() => {
  resetRgAvailabilityCache()
})

test('searchNotes 按内容搜索返回行号和上下文', async () => {
  const sb = makeSandbox()
  try {
    sb.write('技术/a.md', '第一行\n面板版本 v3.6.0\n第三行\n')
    sb.write('生活/b.md', '无关\n')
    const hits = await searchNotes({ root: sb.vault, snapshots: sb.snapshots }, { query: 'v3.6.0' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].path, '技术/a.md')
    assert.equal(hits[0].line, 2)
    assert.match(hits[0].text!, /v3\.6\.0/)
  } finally {
    sb.cleanup()
  }
})

test('searchNotes 支持正则', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'v3.6.0\nv3.11.0\n')
    const hits = await searchNotes(
      { root: sb.vault, snapshots: sb.snapshots },
      { query: 'v3\\.\\d+\\.\\d+', regex: true },
    )
    assert.equal(hits.length, 2)
  } finally {
    sb.cleanup()
  }
})

test('searchNotes 按文件名搜索', async () => {
  const sb = makeSandbox()
  try {
    sb.write('技术/运维/3x-ui 代理配置盘点.md', 'x')
    const hits = await searchNotes(
      { root: sb.vault, snapshots: sb.snapshots },
      { query: '3x-ui', pathOnly: true },
    )
    assert.equal(hits.length, 1)
    assert.equal(hits[0].path, '技术/运维/3x-ui 代理配置盘点.md')
  } finally {
    sb.cleanup()
  }
})

test('searchNotes 跳过隐藏目录', async () => {
  const sb = makeSandbox()
  try {
    sb.write('.obsidian/app.json', '{"needle":1}')
    sb.write('a.md', 'needle\n')
    const hits = await searchNotes({ root: sb.vault, snapshots: sb.snapshots }, { query: 'needle' })
    assert.deepEqual(
      hits.map((h) => h.path),
      ['a.md'],
    )
  } finally {
    sb.cleanup()
  }
})

test('searchNotes 尊重 limit', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'hit\n'.repeat(50))
    const hits = await searchNotes(
      { root: sb.vault, snapshots: sb.snapshots },
      { query: 'hit', limit: 5 },
    )
    assert.equal(hits.length, 5)
  } finally {
    sb.cleanup()
  }
})

test('searchNotes 支持 ignoreCase（字面量、正则与 pathOnly）', async () => {
  const sb = makeSandbox()
  try {
    sb.write('Ops/DockerGuide.md', 'Hello NGINX\nsecond line\n')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }

    assert.equal((await searchNotes(ctx, { query: 'nginx' })).length, 0)
    const lit = await searchNotes(ctx, { query: 'nginx', ignoreCase: true })
    assert.equal(lit.length, 1)
    assert.equal(lit[0].line, 1)

    const re = await searchNotes(ctx, { query: 'hello\\s+nginx', regex: true, ignoreCase: true })
    assert.equal(re.length, 1)

    const pathHit = await searchNotes(ctx, {
      query: 'dockerguide',
      pathOnly: true,
      ignoreCase: true,
    })
    assert.deepEqual(
      pathHit.map((h) => h.path),
      ['Ops/DockerGuide.md'],
    )
  } finally {
    sb.cleanup()
  }
})

test('searchNotes 支持 contextLines 返回前后上下文行', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'l1\nl2\nMATCH\nl4\nl5\n')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    const [hit] = await searchNotes(ctx, { query: 'MATCH', contextLines: 2 })
    assert.equal(hit.line, 3)
    assert.equal(hit.text, 'MATCH')
    assert.deepEqual(hit.before, ['l1', 'l2'])
    assert.deepEqual(hit.after, ['l4', 'l5'])
  } finally {
    sb.cleanup()
  }
})

test('createRgCollector 正确解析 rg --json 上下文、相邻命中并二次过滤大小写保留目录', () => {
  let aborted = false
  const collector = createRgCollector({
    vaultRoot: '/vault',
    contextLines: 1,
    limit: 2,
    onLimitReached: () => {
      aborted = true
    },
  })

  const events = [
    // 大小写保留目录应被二次拦截
    { type: 'begin', data: { path: { text: '/vault/.OBSIDIAN/secret.md' } } },
    { type: 'match', data: { line_number: 1, lines: { text: 'hit\n' } } },
    { type: 'end', data: {} },
    // 正常文件：第 2、3 行相邻命中，前后各有 1 行上下文（含 CRLF）
    { type: 'begin', data: { path: { text: '/vault/技术/a.md' } } },
    { type: 'context', data: { line_number: 1, lines: { text: 'l1\r\n' } } },
    { type: 'match', data: { line_number: 2, lines: { text: 'hit-1\r\n' } } },
    { type: 'match', data: { line_number: 3, lines: { text: 'hit-2\r\n' } } },
    { type: 'context', data: { line_number: 4, lines: { text: 'l4\r\n' } } },
    { type: 'end', data: {} },
  ]
  for (const ev of events) collector.pushLine(JSON.stringify(ev))
  collector.flush()

  assert.equal(aborted, true)
  assert.deepEqual(collector.hits, [
    { path: '技术/a.md', line: 2, text: 'hit-1', before: ['l1'], after: ['hit-2'] },
    { path: '技术/a.md', line: 3, text: 'hit-2', before: ['hit-1'], after: ['l4'] },
  ])
})

test('searchNotes JS 引擎不遍历末尾换行切出的幽灵空行', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'l1\nl2\n')
    sb.write('empty.md', '')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    const hits = await searchNotes(ctx, { query: '^$', regex: true, engine: 'js' })
    assert.deepEqual(hits, [])
  } finally {
    sb.cleanup()
  }
})

test('searchNotes rg 路径：验证 --iglob 参数、分块流式解析、limit 中止与退出码处理', async () => {
  const sb = makeSandbox()
  try {
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    const argsLog = join(sb.snapshots, 'rg-args.json')
    const fakeRg = join(sb.snapshots, 'fake-rg.mjs')
    writeFileSync(
      fakeRg,
      `#!${process.execPath}
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args))
const query = args[args.indexOf('-e') + 1]
if (query === '__NO_MATCH__') process.exit(1)
if (query === '__BAD_REGEX__') {
  process.stderr.write('regex parse error\\n')
  process.exit(2)
}
const root = args[args.length - 1]
const lines = [
  JSON.stringify({ type: 'begin', data: { path: { text: root + '/a.md' } } }),
  JSON.stringify({ type: 'context', data: { line_number: 1, lines: { text: 'ctx-before\\n' } } }),
  JSON.stringify({ type: 'match', data: { line_number: 2, lines: { text: 'hit-one\\n' } } }),
  JSON.stringify({ type: 'context', data: { line_number: 3, lines: { text: 'ctx-after\\n' } } }),
  JSON.stringify({ type: 'end', data: {} }),
  JSON.stringify({ type: 'begin', data: { path: { text: root + '/b.md' } } }),
  JSON.stringify({ type: 'match', data: { line_number: 1, lines: { text: 'hit-two\\n' } } }),
  JSON.stringify({ type: 'end', data: {} }),
].join('\\n') + '\\n'
// 故意按奇数字节分片写出，验证流式行游标拼接
for (let i = 0; i < lines.length; i += 17) {
  process.stdout.write(lines.slice(i, i + 17))
}
`,
    )
    chmodSync(fakeRg, 0o755)

    const hits = await searchNotes(ctx, {
      query: 'hit',
      ignoreCase: true,
      contextLines: 1,
      limit: 1,
      engine: 'rg',
      rgBin: fakeRg,
    })
    assert.deepEqual(hits, [
      { path: 'a.md', line: 2, text: 'hit-one', before: ['ctx-before'], after: ['ctx-after'] },
    ])

    const recordedArgs = JSON.parse(readFileSync(argsLog, 'utf8')) as string[]
    assert.ok(recordedArgs.includes('--iglob'))
    assert.ok(recordedArgs.includes('!**/.obsidian/**'))
    assert.ok(recordedArgs.includes('!**/.git/**'))
    assert.ok(recordedArgs.includes('!**/.trash/**'))
    assert.ok(recordedArgs.includes('-F'))
    assert.ok(recordedArgs.includes('-i'))
    assert.ok(recordedArgs.includes('-C'))

    // exit code 1 → 空数组
    assert.deepEqual(
      await searchNotes(ctx, { query: '__NO_MATCH__', engine: 'rg', rgBin: fakeRg }),
      [],
    )
    // exit code 2 → VaultError
    await assert.rejects(
      () => searchNotes(ctx, { query: '__BAD_REGEX__', regex: true, engine: 'rg', rgBin: fakeRg }),
      VaultError,
    )
  } finally {
    sb.cleanup()
  }
})

test('listSnapshots 追踪被写过的笔记', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'v1')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    replaceInNote(ctx, 'a.md', { oldStr: 'v1', newStr: 'v2' })
    const snaps = listSnapshots(ctx)
    assert.equal(snaps.length, 1)
    assert.equal(snaps[0].path, 'a.md')
  } finally {
    sb.cleanup()
  }
})

test('restoreSnapshot 把文件还原到快照内容', async () => {
  const sb = makeSandbox()
  try {
    const abs = sb.write('a.md', '原始内容')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    const etag = readNote(ctx, 'a.md').etag
    const w = writeNote(ctx, 'a.md', {
      content: '原始内容（被改）',
      mode: 'overwrite',
      etag,
    })
    restoreSnapshot(ctx, w.snapshotId!)
    assert.equal(readFileSync(abs, 'utf8'), '原始内容')
  } finally {
    sb.cleanup()
  }
})

test('restoreSnapshot 恢复前给当前状态留快照，所以可以再撤销', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'v1')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    const r = replaceInNote(ctx, 'a.md', { oldStr: 'v1', newStr: 'v2' })
    restoreSnapshot(ctx, r.snapshotId!)
    const snaps = listSnapshots(ctx)
    assert.ok(snaps.length >= 2)
  } finally {
    sb.cleanup()
  }
})

test('isUnsafeRegex 拦截字面量重叠分支重复组 ReDoS，searchNotes 拦截 NUL 与超长字面量查询', async () => {
  assert.equal(isUnsafeRegex('(a|a)+$'), true)
  assert.equal(isUnsafeRegex('(a|aa)+$'), true)
  assert.equal(isUnsafeRegex('(?:ab|a)+$'), true)
  assert.equal(isUnsafeRegex('((a|a))+$'), true)
  assert.equal(isUnsafeRegex('(?:(a|aa))+$'), true)
  assert.equal(isUnsafeRegex('foo|bar'), false)

  const sb = makeSandbox()
  try {
    sb.write('a.md', 'hello world\n')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    await assert.rejects(
      () => searchNotes(ctx, { query: 'a\0b', engine: 'auto' }),
      (err: unknown) => err instanceof VaultError && /NUL/.test(err.message),
    )
    await assert.rejects(
      () => searchNotes(ctx, { query: 'x'.repeat(5000), regex: false, engine: 'auto' }),
      (err: unknown) => err instanceof VaultError && /上限/.test(err.message),
    )
    await assert.rejects(
      () => searchNotes(ctx, { query: '(a|a)+$', regex: true, pathOnly: true }),
      (err: unknown) => err instanceof VaultError && /回溯/.test(err.message),
    )
    await assert.rejects(
      () => searchNotes(ctx, { query: 'x'.repeat(501), regex: true, engine: 'js' }),
      (err: unknown) => err instanceof VaultError && /上限/.test(err.message),
    )
    await assert.rejects(
      () => searchNotes(ctx, { query: 'hello', contextLines: 6 }),
      (err: unknown) => err instanceof VaultError && /contextLines/.test(err.message),
    )
  } finally {
    sb.cleanup()
  }
})

test('createRgCollector 在 contextLines > 0 时也能在单文件攒齐后文后提前早停', () => {
  let stopped = false
  const collector = createRgCollector({
    vaultRoot: '/vault',
    contextLines: 1,
    limit: 1,
    onLimitReached: () => {
      stopped = true
    },
  })
  const push = (ev: unknown) => collector.pushLine(JSON.stringify(ev))
  push({ type: 'begin', data: { path: { text: '/vault/big.md' } } })
  push({ type: 'context', data: { line_number: 1, lines: { text: 'before\n' } } })
  push({ type: 'match', data: { line_number: 2, lines: { text: 'hit-1\n' } } })
  assert.equal(stopped, false, '尚未收齐第 1 条命中的后文行，不能过早停止')
  // 收到最后一行后文（stopAfterLine=3）即刻冲刷并早停，无需再扫大文件剩余内容
  push({ type: 'context', data: { line_number: 3, lines: { text: 'after-1\n' } } })
  assert.equal(stopped, true, '收齐后文后应立刻在单文件内早停')
  assert.equal(collector.hits.length, 1)
  assert.deepEqual(collector.hits[0], {
    path: 'big.md',
    line: 2,
    text: 'hit-1',
    before: ['before'],
    after: ['after-1'],
  })
})

test('searchNotes 在 engine=auto 遇 rg ENOENT 时自动回退纯 JS，且支持 AbortSignal 取消', async () => {
  const sb = makeSandbox()
  try {
    sb.write('a.md', 'hello fallback\n')
    const ctx = { root: sb.vault, snapshots: sb.snapshots }
    const hits = await searchNotes(ctx, {
      query: 'fallback',
      engine: 'auto',
      rgBin: '/non-existent-rg-binary-for-test',
    })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].path, 'a.md')

    const ac = new AbortController()
    ac.abort()
    await assert.rejects(
      () => searchNotes(ctx, { query: 'fallback', engine: 'js', signal: ac.signal }),
      SearchAbortedError,
    )
  } finally {
    sb.cleanup()
  }
})
