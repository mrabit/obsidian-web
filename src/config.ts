import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DEFAULT_ARCHIVE_DIR } from './archive-paths.ts'
import { DEFAULT_AUDIT_RETENTION_DAYS, MAX_AUDIT_RETENTION_DAYS } from './audit.ts'
import { resolveArchiveDir, VaultPathError } from './paths.ts'

export interface AppConfig {
  vaultRoot: string
  snapshots: string
  archiveDir: string
  port: number
  host: string
  authToken?: string
  shareSecret?: string
  auditRetentionDays: number
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

function env(source: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const v = source[name]
  return v === undefined || v === '' ? fallback : v
}

/**
 * 向上找到最近存在的祖先目录做 realpathSync 再拼回缺失后缀，
 * 避免 macOS (/var -> /private/var) 或带软链的 VAULT_PATH 下，尚未创建的 SNAPSHOT_DIR 漏判重叠。
 */
export function resolveCanonical(target: string): string {
  let cur = resolve(target)
  const missing: string[] = []
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) break
    missing.unshift(basename(cur))
    cur = parent
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur
  return missing.length ? join(realBase, ...missing) : realBase
}

export function pathsOverlap(a: string, b: string): boolean {
  const ra = resolveCanonical(a)
  const rb = resolveCanonical(b)
  const inside = (r: string) =>
    r === '' || (r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r))
  return inside(relative(ra, rb)) || inside(relative(rb, ra))
}

export function parseConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const vaultRoot = resolve(env(source, 'VAULT_PATH', '/vault'))
  const snapshots = resolve(env(source, 'SNAPSHOT_DIR', '/snapshots'))
  const portRaw = env(source, 'PORT', '3000')
  const portTrimmed = portRaw.trim()
  const port = /^\d+$/.test(portTrimmed) ? Number(portTrimmed) : Number.NaN
  const host = env(source, 'HOST', '0.0.0.0')
  const rawAuthToken = source.AUTH_TOKEN
  const authToken = rawAuthToken || undefined
  const rawShareSecret = source.SHARE_SECRET
  const shareSecret = rawShareSecret || undefined
  const auditDaysRaw = env(source, 'AUDIT_RETENTION_DAYS', String(DEFAULT_AUDIT_RETENTION_DAYS))
  const auditDaysTrimmed = auditDaysRaw.trim()
  const auditRetentionDays = /^\d+$/.test(auditDaysTrimmed) ? Number(auditDaysTrimmed) : Number.NaN

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`非法端口 PORT=${portRaw}`)
  }

  if (
    !Number.isInteger(auditRetentionDays) ||
    auditRetentionDays < 0 ||
    auditRetentionDays > MAX_AUDIT_RETENTION_DAYS
  ) {
    throw new ConfigError(
      `非法审计保留天数 AUDIT_RETENTION_DAYS=${auditDaysRaw}（须为 0-${MAX_AUDIT_RETENTION_DAYS} 的整数）`,
    )
  }

  if (!existsSync(vaultRoot) || !statSync(vaultRoot).isDirectory()) {
    throw new ConfigError(`vault 目录不存在或不是目录: ${vaultRoot}`)
  }

  const archiveDirRaw = env(source, 'ARCHIVE_DIR', DEFAULT_ARCHIVE_DIR)
  let archiveDir: string
  try {
    archiveDir = resolveArchiveDir(vaultRoot, archiveDirRaw)
  } catch (err) {
    const msg = err instanceof VaultPathError ? err.message : String(err)
    throw new ConfigError(`非法归档目录 ARCHIVE_DIR=${archiveDirRaw}（${msg}）`)
  }

  if (pathsOverlap(vaultRoot, snapshots)) {
    throw new ConfigError(
      `SNAPSHOT_DIR 必须在 VAULT_PATH 之外（vault=${vaultRoot}, snapshots=${snapshots}）`,
    )
  }

  if (authToken !== undefined) {
    if (authToken.trim() === '') {
      throw new ConfigError('AUTH_TOKEN 不能是纯空白字符')
    }
    if (authToken !== authToken.trim()) {
      throw new ConfigError('AUTH_TOKEN 不能包含首尾空白字符（否则会导致鉴权永远失败）')
    }
  }

  if (shareSecret !== undefined) {
    if (shareSecret.trim() === '') {
      throw new ConfigError('SHARE_SECRET 不能是纯空白字符')
    }
    if (shareSecret !== shareSecret.trim()) {
      throw new ConfigError('SHARE_SECRET 不能包含首尾空白字符（否则会导致分享令牌不一致）')
    }
  }

  return {
    vaultRoot,
    snapshots,
    archiveDir,
    port,
    host,
    authToken,
    shareSecret,
    auditRetentionDays,
  }
}
