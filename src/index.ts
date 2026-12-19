import { join } from 'node:path'
import { AUDIT_SUBDIR } from './audit.ts'
import { ConfigError, parseConfig } from './config.ts'
import { startHttpServer, portOf } from './http.ts'

let config
try {
  config = parseConfig(process.env)
} catch (err) {
  const message = err instanceof ConfigError ? err.message : (err as Error).message
  console.error(`[obsidian-web] ${message}`)
  process.exit(1)
}

const { vaultRoot, snapshots, archiveDir, port, host, authToken, shareSecret, auditRetentionDays } =
  config

if (!authToken) {
  console.error('[obsidian-web] 未设置 AUTH_TOKEN，服务将不校验身份。')
  console.error('[obsidian-web] 该服务能读写整个 vault，暴露到网络前务必设 token。')
}

const server = await startHttpServer({
  root: vaultRoot,
  snapshots,
  archiveDir,
  port,
  host,
  authToken,
  shareSecret,
  auditRetentionDays,
})

console.log(`[obsidian-web] vault=${vaultRoot}`)
console.log(`[obsidian-web] snapshots=${snapshots}`)
console.log(`[obsidian-web] archive=${archiveDir}`)
console.log(
  auditRetentionDays > 0
    ? `[obsidian-web] audit=${join(snapshots, AUDIT_SUBDIR)} (retention: ${auditRetentionDays}d)`
    : '[obsidian-web] audit=stdout only (file logging disabled)',
)
console.log(
  `[obsidian-web] listening on http://${host}:${portOf(server)}/mcp` +
    ` (auth: ${authToken ? 'bearer token' : 'NONE'})`,
)
console.log(`[obsidian-web] web preview on http://${host}:${portOf(server)}/`)
console.log(
  `[obsidian-web] guest share: ${shareSecret ? 'enabled (/share/<token>)' : 'disabled (set SHARE_SECRET to enable)'}`,
)

let shuttingDown = false
const SHUTDOWN_TIMEOUT_MS = 8000

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return
    shuttingDown = true
    const forceTimer = setTimeout(() => {
      server.closeAllConnections()
      process.exit(1)
    }, SHUTDOWN_TIMEOUT_MS)
    forceTimer.unref()
    server.close(() => {
      clearTimeout(forceTimer)
      process.exit(0)
    })
  })
}
