import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_ARCHIVE_DIR,
  effectiveIncludeArchived,
  fromArchivePath,
  isArchivedPath,
  normalizeArchiveDir,
  toArchivePath,
} from '../src/archive-paths.ts'
import {
  VaultPathError,
  isExcluded,
  normalizeNotePath,
  resolveArchiveDir,
  resolveDir,
  resolveNote,
} from '../src/paths.ts'
import { makeSandbox } from './helpers.ts'

test('resolveNote 解析 vault 内的相对路径', () => {
  const sb = makeSandbox()
  try {
    assert.equal(resolveNote(sb.vault, '技术/运维/a.md'), join(sb.vault, '技术/运维/a.md'))
  } finally {
    sb.cleanup()
  }
})

test('resolveNote 拒绝 ../ 逃逸', () => {
  const sb = makeSandbox()
  try {
    assert.throws(() => resolveNote(sb.vault, '../../../etc/passwd.md'), VaultPathError)
  } finally {
    sb.cleanup()
  }
})

test('resolveNote 拒绝绝对路径', () => {
  const sb = makeSandbox()
  try {
    assert.throws(() => resolveNote(sb.vault, '/etc/passwd.md'), VaultPathError)
  } finally {
    sb.cleanup()
  }
})

test('normalizeNotePath 缺省补 .md 后缀', () => {
  assert.equal(normalizeNotePath('技术/a'), '技术/a.md')
  assert.equal(normalizeNotePath('技术/a.md'), '技术/a.md')
})

test('normalizeNotePath 反斜杠归一为正斜杠', () => {
  assert.equal(normalizeNotePath('技术\\a.md'), '技术/a.md')
})

test('resolveNote 拒绝写入保留目录 .obsidian/.git/.trash', () => {
  const sb = makeSandbox()
  try {
    for (const p of ['.obsidian/app.md', '.git/x.md', '.trash/old.md']) {
      assert.throws(() => resolveNote(sb.vault, p), VaultPathError, p)
    }
  } finally {
    sb.cleanup()
  }
})

test('isExcluded 判定隐藏目录与附件黑名单', () => {
  assert.equal(isExcluded('.obsidian/app.json'), true)
  assert.equal(isExcluded('.OBSIDIAN/app.json'), true)
  assert.equal(isExcluded('.trash/a.md'), true)
  assert.equal(isExcluded('.Git/config'), true)
  assert.equal(isExcluded('技术/运维/a.md'), false)
})

test('resolveNote 大小写不敏感拦截保留目录（防 macOS/APFS 绕过）', () => {
  const sb = makeSandbox()
  try {
    for (const p of ['.OBSIDIAN/app.md', '.Git/x.md', '.TRASH/old.md', 'sub/.Obsidian/a.md']) {
      assert.throws(() => resolveNote(sb.vault, p), VaultPathError, p)
    }
  } finally {
    sb.cleanup()
  }
})

test('resolveNote 拦截符号链接逃逸、指向保留目录和悬空软链', () => {
  const sb = makeSandbox()
  try {
    const outsideDir = join(dirname(sb.vault), 'outside')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'secret.md'), 'top secret')

    symlinkSync(outsideDir, join(sb.vault, 'escape-dir'))
    assert.throws(() => resolveNote(sb.vault, 'escape-dir/secret.md'), VaultPathError)
    assert.throws(() => resolveNote(sb.vault, 'escape-dir/new/a.md'), VaultPathError)

    mkdirSync(join(sb.vault, '.obsidian'), { recursive: true })
    symlinkSync(join(sb.vault, '.obsidian'), join(sb.vault, 'sneaky'))
    assert.throws(() => resolveNote(sb.vault, 'sneaky/app.md'), VaultPathError)

    symlinkSync(join(outsideDir, 'missing.md'), join(sb.vault, 'dangling.md'))
    assert.throws(() => resolveNote(sb.vault, 'dangling.md'), VaultPathError)
  } finally {
    sb.cleanup()
  }
})

test('resolveNote 拦截前导空白绝对路径、反斜杠绝对路径、尾斜杠与 NUL，且允许 ..foo.md', () => {
  const sb = makeSandbox()
  try {
    for (const bad of [' /etc/passwd', '\\etc\\passwd', '技术/', '.', '..', 'a\0b.md']) {
      assert.throws(() => resolveNote(sb.vault, bad), VaultPathError, JSON.stringify(bad))
    }
    assert.equal(resolveNote(sb.vault, '..foo.md'), join(sb.vault, '..foo.md'))
  } finally {
    sb.cleanup()
  }
})

test('resolveDir 支持 . / ./ 并拦截保留目录与越界', () => {
  const sb = makeSandbox()
  try {
    assert.equal(resolveDir(sb.vault, '.'), sb.vault)
    assert.equal(resolveDir(sb.vault, './'), sb.vault)
    assert.equal(resolveDir(sb.vault, '技术/'), join(sb.vault, '技术'))
    for (const bad of ['.obsidian', '.OBSIDIAN', '.git', '../outside', '/etc']) {
      assert.throws(() => resolveDir(sb.vault, bad), VaultPathError, bad)
    }
  } finally {
    sb.cleanup()
  }
})

test('archive-paths 归一化、归档判定与往返路径转换', () => {
  assert.equal(DEFAULT_ARCHIVE_DIR, 'Archive')
  assert.equal(normalizeArchiveDir(' Archive/ '), 'Archive')
  assert.equal(normalizeArchiveDir('./归档\\旧稿/'), '归档/旧稿')

  for (const bad of [
    '',
    '   ',
    '.',
    './',
    '../out',
    'a/../b',
    '/abs',
    '\\abs',
    '.obsidian',
    '.OBSIDIAN/sub',
    '.git/archive',
    '.trash',
    'Archive\0bad',
  ]) {
    assert.throws(() => normalizeArchiveDir(bad), Error, JSON.stringify(bad))
  }

  assert.equal(isArchivedPath('Archive/a.md'), true)
  assert.equal(isArchivedPath('archive/sub/a.md'), true)
  assert.equal(isArchivedPath('Archive'), true)
  assert.equal(isArchivedPath('Archived/a.md'), false)
  assert.equal(isArchivedPath('技术/a.md'), false)
  assert.equal(isArchivedPath('Meta/Archive/a.md', 'Meta/Archive'), true)
  assert.equal(isArchivedPath('Meta/Other/a.md', 'Meta/Archive'), false)

  assert.equal(toArchivePath('技术/运维/a.md'), 'Archive/技术/运维/a.md')
  assert.equal(fromArchivePath('Archive/技术/运维/a.md'), '技术/运维/a.md')
  assert.equal(toArchivePath('技术/a.md', '归档'), '归档/技术/a.md')
  assert.equal(fromArchivePath('归档/技术/a.md', '归档'), '技术/a.md')
  assert.equal(fromArchivePath('archive/技术/a.md', 'Archive'), '技术/a.md')
  // Unicode 大小写折叠会改变 UTF-16 长度（如 İ.toLowerCase() === 'i\u0307'），按段剥离不能错位
  assert.equal(fromArchivePath('i\u0307archive/sub/a.md', '\u0130Archive'), 'sub/a.md')

  assert.throws(() => toArchivePath('Archive/a.md'), Error)
  assert.throws(() => fromArchivePath('技术/a.md'), Error)
  assert.throws(() => fromArchivePath('Archive'), Error)

  // effectiveIncludeArchived：显式 dir 落入归档目录时即便 includeArchived=false 也包含
  assert.equal(effectiveIncludeArchived({}), false)
  assert.equal(effectiveIncludeArchived({ includeArchived: true }), true)
  assert.equal(effectiveIncludeArchived({ dir: '技术' }), false)
  assert.equal(effectiveIncludeArchived({ dir: 'Archive' }), true)
  assert.equal(effectiveIncludeArchived({ dir: 'Archive/技术', includeArchived: false }), true)
  assert.equal(effectiveIncludeArchived({ dir: '归档/旧稿', includeArchived: false }, '归档'), true)
})

test('resolveArchiveDir 拦截符号链接逃逸与指向保留目录', () => {
  const sb = makeSandbox()
  try {
    assert.equal(resolveArchiveDir(sb.vault, 'Archive'), 'Archive')
    assert.equal(resolveArchiveDir(sb.vault, './归档/旧稿/'), '归档/旧稿')

    const outsideDir = join(dirname(sb.vault), 'outside-archive')
    mkdirSync(outsideDir, { recursive: true })
    symlinkSync(outsideDir, join(sb.vault, 'escape-archive'))
    assert.throws(() => resolveArchiveDir(sb.vault, 'escape-archive'), VaultPathError)
    assert.throws(() => resolveArchiveDir(sb.vault, 'escape-archive/sub'), VaultPathError)

    mkdirSync(join(sb.vault, '.obsidian'), { recursive: true })
    symlinkSync(join(sb.vault, '.obsidian'), join(sb.vault, 'sneaky-archive'))
    assert.throws(() => resolveArchiveDir(sb.vault, 'sneaky-archive'), VaultPathError)

    for (const bad of ['', '.', '../outside', '/etc', '.obsidian', '.trash']) {
      assert.throws(() => resolveArchiveDir(sb.vault, bad), VaultPathError, JSON.stringify(bad))
    }
  } finally {
    sb.cleanup()
  }
})
