import { randomBytes } from 'node:crypto'
import { renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * 原子写入：先写同目录临时文件，成功后再 rename 覆盖目标。
 * 直接 writeFileSync / copyFileSync 会先截断或就地写目标，磁盘满、IO 错误时
 * 目标只剩半截。rename 在同一文件系统内是原子的，失败时目标分毫不动。
 *
 * 临时文件用独立的短隐藏名（`.tmp-<pid>-<hex>`），既不会匹配快照 ID_RE，
 * 也不会叠加在长中文文件名后触碰 255B 文件名上限，且不以 `.md` 结尾。
 *
 * 传 write 回调是为了同时兼容文本写入（writeFileSync）与拷贝（copyFileSync）——
 * copyFileSync 还会把权限位带到临时文件，rename 后原样保留。
 */
export function writeAtomic(dest: string, write: (tmp: string) => void): void {
  const tmp = join(dirname(dest), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    write(tmp)
    renameSync(tmp, dest)
  } catch (err) {
    // 临时文件可能已经建出来了，别留在 vault / 快照目录里被当成正文或快照
    try {
      unlinkSync(tmp)
    } catch {
      // 临时文件没建出来，无需清理
    }
    throw err
  }
}
