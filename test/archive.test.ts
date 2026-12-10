import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { archiveNote, unarchiveNote } from '../src/archive.ts'
import { resetNoteIndexCache } from '../src/note-index.ts'
import { VaultPathError } from '../src/paths.ts'
import { VaultError, type VaultChangeNotice, type VaultCtx } from '../src/vault.ts'
import { makeSandbox } from './helpers.ts'

test('archiveNote 纯移动保留原目录与字节内容，返回活跃反链并触发结构变更通知', () => {
  const sb = makeSandbox()
  try {
    const content = '---\ntitle: Nginx 笔记\n---\n\n正文内容\n'
    sb.write('技术/运维/nginx.md', content)
    sb.write('技术/总览.md', '参考 [[nginx]]\n')
    sb.write('Archive/旧总览.md', '历史参考 [[nginx]]\n')

    const events: VaultChangeNotice[] = []
    const ctx: VaultCtx = {
      root: sb.vault,
      snapshots: sb.snapshots,
      onChange: (ev) => events.push(ev),
    }

    const res = archiveNote(ctx, '技术/运维/nginx.md')
    assert.deepEqual(res, {
      action: 'archive',
      from: '技术/运维/nginx.md',
      to: 'Archive/技术/运维/nginx.md',
      backlinks: [{ path: '技术/总览.md', kind: 'wikilink' }],
    })
    assert.equal(existsSync(join(sb.vault, '技术/运维/nginx.md')), false)
    assert.equal(existsSync(join(sb.vault, '技术/运维')), true, '不删除原活跃父目录')
    assert.equal(readFileSync(join(sb.vault, 'Archive/技术/运维/nginx.md'), 'utf8'), content)
    assert.deepEqual(events, [
      { paths: ['技术/运维/nginx.md', 'Archive/技术/运维/nginx.md'], structural: true },
    ])
  } finally {
    resetNoteIndexCache()
    sb.cleanup()
  }
})

test('unarchiveNote 还原到原相对路径，清理归档内空中间子目录但保留归档根目录', () => {
  const sb = makeSandbox()
  try {
    const content = '# 归档笔记\n正文\n'
    sb.write('Archive/技术/运维/nginx.md', content)
    sb.write('技术/引用.md', '详见 [[Archive/技术/运维/nginx]]\n')

    const events: VaultChangeNotice[] = []
    const ctx: VaultCtx = {
      root: sb.vault,
      snapshots: sb.snapshots,
      onChange: (ev) => events.push(ev),
    }

    const res = unarchiveNote(ctx, 'Archive/技术/运维/nginx.md')
    assert.deepEqual(res, {
      action: 'unarchive',
      from: 'Archive/技术/运维/nginx.md',
      to: '技术/运维/nginx.md',
      backlinks: [{ path: '技术/引用.md', kind: 'wikilink' }],
    })
    assert.equal(readFileSync(join(sb.vault, '技术/运维/nginx.md'), 'utf8'), content)
    assert.equal(existsSync(join(sb.vault, 'Archive/技术/运维')), false, '清理归档内空子目录')
    assert.equal(existsSync(join(sb.vault, 'Archive/技术')), false, '递归清理归档内空祖先目录')
    assert.equal(existsSync(join(sb.vault, 'Archive')), true, '保留归档根目录本身')
    assert.deepEqual(events, [
      { paths: ['Archive/技术/运维/nginx.md', '技术/运维/nginx.md'], structural: true },
    ])
  } finally {
    resetNoteIndexCache()
    sb.cleanup()
  }
})

test('archiveNote / unarchiveNote 拒绝冲突（含悬空软链）、已在/不在归档内及软链逃逸', () => {
  const sb = makeSandbox()
  try {
    const ctx: VaultCtx = { root: sb.vault, snapshots: sb.snapshots }
    sb.write('a.md', 'active\n')
    sb.write('Archive/a.md', 'archived\n')

    // 目标已存在拒绝覆盖
    assert.throws(
      () => archiveNote(ctx, 'a.md'),
      (err: unknown) => err instanceof VaultError && /目标已存在/.test(err.message),
    )
    assert.throws(
      () => unarchiveNote(ctx, 'Archive/a.md'),
      (err: unknown) => err instanceof VaultError && /目标已存在/.test(err.message),
    )

    // 已在归档内不能再次归档；不在归档内不能取消归档（不做隐式猜测）
    assert.throws(
      () => archiveNote(ctx, 'Archive/a.md'),
      (err: unknown) => err instanceof VaultError && /已在归档/.test(err.message),
    )
    sb.write('only-active.md', 'x\n')
    assert.throws(
      () => unarchiveNote(ctx, 'only-active.md'),
      (err: unknown) => err instanceof VaultError && /不在归档/.test(err.message),
    )

    // 目标是悬空符号链接也必须判定为冲突拒绝覆盖
    sb.write('dangling-src.md', 'src\n')
    mkdirSync(join(sb.vault, 'Archive'), { recursive: true })
    symlinkSync(join(sb.vault, 'non-existent-target.md'), join(sb.vault, 'Archive/dangling-src.md'))
    assert.throws(
      () => archiveNote(ctx, 'dangling-src.md'),
      (err: unknown) => err instanceof VaultError || err instanceof VaultPathError,
    )

    // archiveDir 经符号链接逃逸到 vault 外必须拒绝
    const outsideDir = join(dirname(sb.vault), 'outside-arch-dir')
    mkdirSync(outsideDir, { recursive: true })
    symlinkSync(outsideDir, join(sb.vault, 'escaped-arch'))
    assert.throws(
      () => archiveNote({ ...ctx, archiveDir: 'escaped-arch' }, 'only-active.md'),
      VaultPathError,
    )
  } finally {
    resetNoteIndexCache()
    sb.cleanup()
  }
})

test('archiveNote / unarchiveNote 支持自定义中文与多层嵌套 archiveDir', () => {
  const sb = makeSandbox()
  try {
    const ctx: VaultCtx = { root: sb.vault, snapshots: sb.snapshots, archiveDir: 'Meta/归档' }
    sb.write('生活/日志.md', '今日记录\n')

    const archived = archiveNote(ctx, '生活/日志.md')
    assert.equal(archived.to, 'Meta/归档/生活/日志.md')
    assert.equal(existsSync(join(sb.vault, 'Meta/归档/生活/日志.md')), true)

    const unarchived = unarchiveNote(ctx, 'Meta/归档/生活/日志.md')
    assert.equal(unarchived.to, '生活/日志.md')
    assert.equal(existsSync(join(sb.vault, 'Meta/归档/生活')), false)
    assert.equal(existsSync(join(sb.vault, 'Meta/归档')), true)
  } finally {
    resetNoteIndexCache()
    sb.cleanup()
  }
})

test('unarchiveNote 在归档目录大小写与 ARCHIVE_DIR 不一致时仍清理变空的中间子目录', () => {
  const sb = makeSandbox()
  try {
    // 路径大小写与配置 Archive 不同（macOS 大小写不敏感盘与 Linux 小写目录均需兼容）
    sb.write('archive/技术/运维/legacy.md', '# legacy\n')
    const ctx: VaultCtx = { root: sb.vault, snapshots: sb.snapshots, archiveDir: 'Archive' }

    const res = unarchiveNote(ctx, 'archive/技术/运维/legacy.md')
    assert.equal(res.to, '技术/运维/legacy.md')
    assert.equal(existsSync(join(sb.vault, '技术/运维/legacy.md')), true)
    assert.equal(existsSync(join(sb.vault, 'archive/技术/运维')), false)
    assert.equal(existsSync(join(sb.vault, 'archive/技术')), false)
    assert.equal(existsSync(join(sb.vault, 'archive')), true, '仍须保留归档根目录本身')
  } finally {
    resetNoteIndexCache()
    sb.cleanup()
  }
})
