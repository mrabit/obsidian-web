import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  VaultPathError,
  isExcluded,
  normalizeNotePath,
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
