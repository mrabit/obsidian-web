import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ConfigError, parseConfig, pathsOverlap } from '../src/config.ts'
import { makeSandbox } from './helpers.ts'

test('pathsOverlap 在 VAULT_PATH 经符号链接且 SNAPSHOT_DIR 尚未创建时仍能判出重叠', () => {
  const sb = makeSandbox()
  try {
    const linkVault = join(dirname(sb.vault), 'vault-link')
    symlinkSync(sb.vault, linkVault)

    // linkVault/new-snaps 尚未创建，经软链指向 sb.vault 内部
    assert.equal(pathsOverlap(sb.vault, join(linkVault, 'new-snaps')), true)
    assert.equal(pathsOverlap(linkVault, join(sb.vault, 'nested', 'snaps')), true)
    assert.equal(pathsOverlap(sb.vault, sb.snapshots), false)
  } finally {
    sb.cleanup()
  }
})

test('parseConfig 校验 PORT、AUTH_TOKEN 与目录重叠守卫', () => {
  const sb = makeSandbox()
  try {
    const ok = parseConfig({
      VAULT_PATH: sb.vault,
      SNAPSHOT_DIR: sb.snapshots,
      PORT: '38472',
      HOST: '127.0.0.1',
      AUTH_TOKEN: 'secret-token',
      AUDIT_RETENTION_DAYS: '14',
    })
    assert.equal(ok.port, 38472)
    assert.equal(ok.host, '127.0.0.1')
    assert.equal(ok.authToken, 'secret-token')
    assert.equal(ok.auditRetentionDays, 14)

    // AUDIT_RETENTION_DAYS 默认 30，支持 0 关闭落盘，拒绝负数/小数/超上限/非数字
    assert.equal(
      parseConfig({ VAULT_PATH: sb.vault, SNAPSHOT_DIR: sb.snapshots }).auditRetentionDays,
      30,
    )
    assert.equal(
      parseConfig({
        VAULT_PATH: sb.vault,
        SNAPSHOT_DIR: sb.snapshots,
        AUDIT_RETENTION_DAYS: '0',
      }).auditRetentionDays,
      0,
    )
    for (const badDays of ['   ', '-1', '3651', '7.5', '1e2', 'abc']) {
      assert.throws(
        () =>
          parseConfig({
            VAULT_PATH: sb.vault,
            SNAPSHOT_DIR: sb.snapshots,
            AUDIT_RETENTION_DAYS: badDays,
          }),
        ConfigError,
        `AUDIT_RETENTION_DAYS=${JSON.stringify(badDays)}`,
      )
    }

    // 空白 PORT 不得静默变成 0
    for (const badPort of ['   ', '-1', '70000', '3000.5', '1e3', 'abc']) {
      assert.throws(
        () =>
          parseConfig({
            VAULT_PATH: sb.vault,
            SNAPSHOT_DIR: sb.snapshots,
            PORT: badPort,
          }),
        ConfigError,
        `PORT=${JSON.stringify(badPort)}`,
      )
    }

    // 纯空白或带首尾空白的 AUTH_TOKEN 必须拒绝
    for (const badToken of ['   ', ' secret', 'secret\n']) {
      assert.throws(
        () =>
          parseConfig({
            VAULT_PATH: sb.vault,
            SNAPSHOT_DIR: sb.snapshots,
            AUTH_TOKEN: badToken,
          }),
        ConfigError,
        `AUTH_TOKEN=${JSON.stringify(badToken)}`,
      )
    }

    // SHARE_SECRET 可选；设值后禁止纯空白或首尾空白
    assert.equal(
      parseConfig({ VAULT_PATH: sb.vault, SNAPSHOT_DIR: sb.snapshots }).shareSecret,
      undefined,
    )
    assert.equal(
      parseConfig({
        VAULT_PATH: sb.vault,
        SNAPSHOT_DIR: sb.snapshots,
        SHARE_SECRET: 'share-secret-123',
      }).shareSecret,
      'share-secret-123',
    )
    for (const badShareSecret of ['   ', ' share', 'share\n']) {
      assert.throws(
        () =>
          parseConfig({
            VAULT_PATH: sb.vault,
            SNAPSHOT_DIR: sb.snapshots,
            SHARE_SECRET: badShareSecret,
          }),
        ConfigError,
        `SHARE_SECRET=${JSON.stringify(badShareSecret)}`,
      )
    }

    // 尚不存在的 vault 目录
    assert.throws(
      () =>
        parseConfig({
          VAULT_PATH: join(sb.vault, 'non-existent'),
          SNAPSHOT_DIR: sb.snapshots,
        }),
      ConfigError,
    )

    // SNAPSHOT_DIR 位于 VAULT_PATH 内（即便尚未创建）
    const nested = join(sb.vault, 'not-created-yet')
    assert.throws(
      () =>
        parseConfig({
          VAULT_PATH: sb.vault,
          SNAPSHOT_DIR: nested,
        }),
      ConfigError,
    )

    // 独立目录正常通过
    const sibling = join(dirname(sb.vault), 'outside-snaps')
    mkdirSync(sibling, { recursive: true })
    assert.equal(parseConfig({ VAULT_PATH: sb.vault, SNAPSHOT_DIR: sibling, PORT: '0' }).port, 0)
  } finally {
    sb.cleanup()
  }
})

test('parseConfig 解析与校验 ARCHIVE_DIR', () => {
  const sb = makeSandbox()
  try {
    // 默认 Archive，空串回退 Archive
    assert.equal(
      parseConfig({ VAULT_PATH: sb.vault, SNAPSHOT_DIR: sb.snapshots }).archiveDir,
      'Archive',
    )
    assert.equal(
      parseConfig({ VAULT_PATH: sb.vault, SNAPSHOT_DIR: sb.snapshots, ARCHIVE_DIR: '' }).archiveDir,
      'Archive',
    )
    // 支持中文与嵌套相对路径
    assert.equal(
      parseConfig({ VAULT_PATH: sb.vault, SNAPSHOT_DIR: sb.snapshots, ARCHIVE_DIR: '归档' })
        .archiveDir,
      '归档',
    )
    assert.equal(
      parseConfig({
        VAULT_PATH: sb.vault,
        SNAPSHOT_DIR: sb.snapshots,
        ARCHIVE_DIR: './Meta/Archive/',
      }).archiveDir,
      'Meta/Archive',
    )
    // 非法值与软链逃逸拒绝
    for (const bad of ['   ', '.', '../out', '/abs', '.obsidian', '.git', '.trash']) {
      assert.throws(
        () => parseConfig({ VAULT_PATH: sb.vault, SNAPSHOT_DIR: sb.snapshots, ARCHIVE_DIR: bad }),
        ConfigError,
        `ARCHIVE_DIR=${JSON.stringify(bad)}`,
      )
    }
    const outsideDir = join(dirname(sb.vault), 'outside-arch')
    mkdirSync(outsideDir, { recursive: true })
    symlinkSync(outsideDir, join(sb.vault, 'linked-arch'))
    assert.throws(
      () =>
        parseConfig({
          VAULT_PATH: sb.vault,
          SNAPSHOT_DIR: sb.snapshots,
          ARCHIVE_DIR: 'linked-arch',
        }),
      ConfigError,
    )
  } finally {
    sb.cleanup()
  }
})
