import { createHash, randomBytes } from 'node:crypto'

/** 内容指纹，兼作并发写入的乐观锁令牌 */
export function etagOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16)
}

/** 二进制内容指纹（附件 etag 用，与 etagOf 同一截断口径） */
export function etagOfBytes(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16)
}

export function snapshotId(): string {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')
  return `${ts}-${randomBytes(3).toString('hex')}`
}
