import { readFileSync } from 'node:fs'

/**
 * 版本号唯一来源是 package.json，MCP 握手和 /healthz 都从这里取。
 * 构建后 dist/version.js 通过相对路径回读包根目录的 package.json。
 */
export const VERSION: string = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version

export const STARTED_AT = Date.now()

export function uptimeSeconds(): number {
  return Math.round((Date.now() - STARTED_AT) / 1000)
}
