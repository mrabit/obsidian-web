import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export interface Sandbox {
  root: string
  vault: string
  snapshots: string
  write(rel: string, content: string): string
  cleanup(): void
}

export function makeSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'obsidian-vault-test-'))
  const vault = join(root, 'vault')
  const snapshots = join(root, 'snapshots')
  mkdirSync(vault, { recursive: true })
  mkdirSync(snapshots, { recursive: true })

  return {
    root,
    vault,
    snapshots,
    write(rel, content) {
      const abs = join(vault, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content, 'utf8')
      return abs
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/**
 * 把一个快照改成「N 天前创建」：快照的新旧由 id 前缀的时间戳判定，
 * 所以改 mtime 没用，得改文件名。返回改完的新 id。
 */
export function backdateSnapshot(snapshots: string, id: string, days: number): string {
  const ts = new Date(Date.now() - days * 86_400_000)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..+/, '')
  const newId = id.replace(/^\d{8}T\d{6}/, ts)
  renameSync(join(snapshots, id), join(snapshots, newId))
  return newId
}
