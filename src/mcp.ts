import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { archiveNote, unarchiveNote } from './archive.ts'
import {
  ASSET_CONTENT_TYPES,
  AssetError,
  DEFAULT_UPLOAD_TICKET_TTL_SECONDS,
  MAX_ASSET_BYTES,
  MAX_BASE64_ASSET_BYTES,
  MAX_UPLOAD_BATCH_SIZE,
  MAX_UPLOAD_TICKET_TTL_SECONDS,
  MIN_UPLOAD_TICKET_TTL_SECONDS,
  UPLOAD_ROUTE_PREFIX,
  type UploadTicketStore,
  allocateRandomAssetTarget,
  decodeBase64Strict,
  writeAssetBytes,
} from './assets.ts'
import type { AuditClientInfo, AuditLogger } from './audit.ts'
import { findBacklinks } from './backlinks.ts'
import {
  VALID_YAML_KEY_RE,
  VaultError,
  appendNote,
  deleteNote,
  listNotes,
  listSnapshots,
  moveNote,
  patchFrontmatter,
  previewSnapshot,
  pruneSnapshots,
  readNote,
  replaceInNote,
  replaceLines,
  restoreSnapshot,
  writeNote,
  type VaultCtx,
} from './vault.ts'
import { MAX_CONTEXT_LINES, searchNotes } from './search.ts'
import { resolveNotePath } from './paths.ts'
import { listTrash, readTrash } from './trash.ts'
import { buildTagIndex, expandTagPaths } from './tags.ts'
import { normalizeTagQuery } from './tag-syntax.ts'
import { VERSION } from './version.ts'

const PathArg = z.string().min(1).describe('vault 内相对路径，如 技术/运维/3x-ui 代理配置盘点.md')

const AssetPathArg = z
  .string()
  .min(1)
  .describe(
    `vault 内附件相对路径（仅取目录与扩展名，文件名会被替换为 16 位随机 hex，如 附件/截图.png -> 附件/<hash>.png）；仅允许图片扩展名: ${Object.keys(ASSET_CONTENT_TYPES).join(', ')}`,
  )

const FrontmatterValueArg = z
  .union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(z.unknown()),
    z.record(z.string(), z.unknown()),
  ])
  .describe('JSON 值（不能为 undefined）；日期建议用 "2026-11-26" 这样的字符串')

const SAFETY = [
  '写入类工具一律先留快照（vault 之外），可用 notes_restore 还原。',
  '覆盖已有文件必须带 etag：先 notes_read 拿到 etag 再写，文件被改过则拒绝。',
  '没有按标题整节替换的工具。改局部用 notes_replace（精确串）或 notes_replace_lines（行号）。',
].join('')

function ok(data: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
}

function fail(err: unknown): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  const message = err instanceof Error ? err.message : String(err)
  return { content: [{ type: 'text', text: `错误: ${message}` }], isError: true }
}

/**
 * 工具的破坏性等级，决定发给客户端的 annotations：
 * - read：只读，标 readOnlyHint
 * - write：可回滚的写入（有快照），显式标非只读
 * - destructive：会让内容从原位置消失（删除、移动、整篇覆盖），标 destructiveHint
 */
type ToolKind = 'read' | 'write' | 'destructive'

/** 运行期依赖（如 HTTP 层共享的上传票据仓库），与纯 VaultCtx 分离 */
interface ToolRuntime {
  uploadTickets?: UploadTicketStore
  uploadBaseUrl?: string
}

/** 注册循环用的统一视图；run 拿到的是请求级 ctx 与 schema 校验后的参数 */
interface ToolEntry {
  name: string
  title: string
  description: string
  kind: ToolKind
  inputSchema: Record<string, z.ZodType>
  run: (ctx: VaultCtx, args: Record<string, unknown>, runtime: ToolRuntime) => unknown
}

/**
 * run 的参数类型由 inputSchema 推导：改 schema 字段名而漏改 run 体会直接类型报错，
 * 不会像 `as never` 那样把校验整条切断。断言只有这一处——注册循环拿到的参数形状已由 schema 保证。
 */
function tool<S extends Record<string, z.ZodType>>(def: {
  name: string
  title: string
  description: string
  kind: ToolKind
  inputSchema: S
  run: (ctx: VaultCtx, args: z.infer<z.ZodObject<S>>, runtime: ToolRuntime) => unknown
}): ToolEntry {
  return {
    ...def,
    run: def.run as (ctx: VaultCtx, args: Record<string, unknown>, runtime: ToolRuntime) => unknown,
  }
}

/** 模块级静态工具清单：注册循环、/healthz 的工具数均复用于此，避免每次 /mcp 请求重建 20 组 Zod Schema */
const TOOLS: readonly ToolEntry[] = [
  tool({
    name: 'notes_list',
    kind: 'read',
    title: '列出笔记',
    description:
      '列出 vault 内的 markdown 文件（默认排除归档目录；若 dir 指向归档目录内部则自动包含）。glob 相对 vault 根，如 技术/**/*.md。',
    inputSchema: {
      dir: z.string().optional().describe('限定目录，相对 vault 根'),
      glob: z.string().optional().describe('glob 过滤，如 技术/**/*.md'),
      limit: z.number().int().positive().max(20_000).optional(),
      includeArchived: z.boolean().optional().describe('是否包含归档目录内笔记（默认 false）'),
      onlyArchived: z.boolean().optional().describe('仅列出归档目录内笔记（默认 false）'),
    },
    run: (ctx, args) => ({ notes: listNotes(ctx, args) }),
  }),
  tool({
    name: 'notes_read',
    kind: 'read',
    title: '读取笔记',
    description:
      '读取文件全文（或指定行区间）、frontmatter、总行数和 etag。写入前必须先读，拿到 etag。' +
      '大文件建议先用 notes_map 看结构，再传 startLine/endLine 分段读取（etag 仍基于完整文件）。',
    inputSchema: {
      path: PathArg,
      startLine: z.number().int().positive().optional().describe('起始行号（从 1 开始，含）'),
      endLine: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('结束行号（含，超出总行数时自动截断到末尾）'),
    },
    run: (ctx, args) =>
      readNote(ctx, args.path, { startLine: args.startLine, endLine: args.endLine }),
  }),
  tool({
    name: 'notes_map',
    kind: 'read',
    title: '笔记结构',
    description: '只看标题大纲（层级 + 行号）、总行数和 etag，不回传全文，适合大文件。',
    inputSchema: { path: PathArg },
    run: (ctx, args) => readNote(ctx, args.path, { outlineOnly: true }),
  }),
  tool({
    name: 'notes_search',
    kind: 'read',
    title: '搜索笔记',
    description:
      '按内容或文件名搜索，返回文件路径、行号和该行文本；支持正则、忽略大小写与上下文行（默认排除归档目录）。',
    inputSchema: {
      query: z.string().min(1),
      regex: z.boolean().optional().describe('把 query 当正则'),
      pathOnly: z.boolean().optional().describe('只匹配文件名'),
      ignoreCase: z.boolean().optional().describe('忽略大小写（默认 false）'),
      contextLines: z
        .number()
        .int()
        .min(0)
        .max(MAX_CONTEXT_LINES)
        .optional()
        .describe(`每处命中前后附带的上下文行数（0-${MAX_CONTEXT_LINES}，默认 0）`),
      dir: z.string().optional(),
      limit: z.number().int().positive().max(500).optional(),
      includeArchived: z.boolean().optional().describe('是否包含归档目录内笔记（默认 false）'),
    },
    run: async (ctx, args) => ({ hits: await searchNotes(ctx, args) }),
  }),
  tool({
    name: 'notes_tags',
    kind: 'read',
    title: '标签索引',
    description:
      '列出全库标签（frontmatter tags/tag 与正文 #tag 合并，含篇数与笔记路径；默认排除归档目录）。' +
      '传 tag 时改为列出含该标签的笔记，父标签按 Obsidian 语义命中所有 parent/child 子标签。' +
      '按标签找笔记用这个，别用 notes_search 文本匹配（会漏 frontmatter 标签、误命中代码块里的 #tag）。',
    inputSchema: {
      tag: z.string().min(1).optional().describe('标签名（可带或不带 #）；返回该标签下的笔记路径'),
      includeArchived: z.boolean().optional().describe('是否包含归档目录内笔记（默认 false）'),
    },
    run: (ctx, args) => {
      const opts = { includeArchived: args.includeArchived }
      if (args.tag !== undefined) {
        const tag = normalizeTagQuery(args.tag)
        if (!tag) throw new VaultError('不是合法的标签名')
        return { tag, paths: expandTagPaths(buildTagIndex(ctx, opts), tag) }
      }
      const tags = buildTagIndex(ctx, opts)
      return { tags, total: tags.length }
    },
  }),
  tool({
    name: 'notes_backlinks',
    kind: 'read',
    title: '反向链接',
    description:
      '列出指向这篇笔记的引用来源（含自引用：[[双链]]、![[嵌入]] 与站内 markdown 相对链接；默认排除归档目录来源）。' +
      '移动、归档或删除前先看这个，评估引用影响面。',
    inputSchema: {
      path: PathArg,
      includeArchived: z
        .boolean()
        .optional()
        .describe('是否包含归档目录内的引用来源（默认 false）'),
    },
    run: (ctx, args) => {
      const { rel } = resolveNotePath(ctx.root, args.path)
      return {
        path: rel,
        backlinks: findBacklinks(ctx, rel, { includeArchived: args.includeArchived }),
      }
    },
  }),
  tool({
    name: 'notes_replace',
    kind: 'write',
    title: '精确替换',
    description:
      '把文件中一段唯一文本替换成新文本。oldStr 必须唯一命中，否则报错要求补上下文；' +
      '确实要全替换时显式传 all=true。这是改局部内容的首选方式。',
    inputSchema: {
      path: PathArg,
      oldStr: z.string().min(1).describe('要被替换的原文，需唯一命中'),
      newStr: z.string().describe('替换成的新文本，可空串表示删除'),
      all: z.boolean().optional().describe('替换全部命中（默认 false: 多处命中即报错）'),
      etag: z.string().optional().describe('读取时拿到的 etag，用于检测并发修改'),
    },
    run: (ctx, args) => replaceInNote(ctx, args.path, args),
  }),
  tool({
    name: 'notes_replace_lines',
    kind: 'write',
    title: '按行号替换',
    description:
      '替换 [startLine, endLine] 闭区间的行（行号从 1 开始，与 notes_map/notes_search 返回的一致）。' +
      '返回被删掉的原文，便于发现误伤。',
    inputSchema: {
      path: PathArg,
      startLine: z.number().int().positive(),
      endLine: z.number().int().positive(),
      newStr: z.string().describe('替换内容，可空串表示删除这些行'),
      etag: z.string().optional(),
    },
    run: (ctx, args) => replaceLines(ctx, args.path, args),
  }),
  tool({
    name: 'notes_append',
    kind: 'write',
    title: '追加内容',
    description: '在文件末尾追加内容，文件不存在则创建。',
    inputSchema: {
      path: PathArg,
      content: z.string(),
      etag: z.string().optional(),
    },
    run: (ctx, args) => appendNote(ctx, args.path, args),
  }),
  tool({
    name: 'notes_write',
    kind: 'destructive',
    title: '整篇写入',
    description:
      '创建或整篇覆盖文件。覆盖已有文件必须带 etag；' +
      '若新内容不足原体积一半会被拒绝（疑似误覆盖），确认无误再传 allowShrink=true。',
    inputSchema: {
      path: PathArg,
      content: z.string(),
      mode: z.enum(['create', 'overwrite']),
      etag: z.string().optional(),
      allowShrink: z.boolean().optional(),
    },
    run: (ctx, args) => writeNote(ctx, args.path, args),
  }),
  tool({
    name: 'notes_frontmatter_set',
    kind: 'write',
    title: '改 frontmatter 字段',
    description:
      '设置或删除一个或多个 frontmatter 字段，保留注释、日期写法和正文不变。' +
      '单字段用 key + value（或 delete=true 删除），多字段可用 fields / remove 一次完成。',
    inputSchema: {
      path: PathArg,
      key: z
        .string()
        .min(1)
        .regex(VALID_YAML_KEY_RE, 'frontmatter 键名不能含换行、冒号、注释符、流式符号或首尾空白')
        .optional()
        .describe('单个字段名（与 value 或 delete=true 搭配）'),
      value: FrontmatterValueArg.optional(),
      delete: z.boolean().optional().describe('配合 key 使用：为 true 时删除该字段'),
      fields: z
        .record(
          z
            .string()
            .min(1)
            .regex(
              VALID_YAML_KEY_RE,
              'frontmatter 键名不能含换行、冒号、注释符、流式符号或首尾空白',
            ),
          FrontmatterValueArg,
        )
        .optional()
        .describe('批量设置的字段键值映射'),
      remove: z
        .array(
          z
            .string()
            .min(1)
            .regex(
              VALID_YAML_KEY_RE,
              'frontmatter 键名不能含换行、冒号、注释符、流式符号或首尾空白',
            ),
        )
        .optional()
        .describe('批量删除的字段名列表'),
      etag: z.string().optional(),
    },
    run: (ctx, args) => {
      const set = Object.create(null) as Record<string, unknown>
      if (args.fields) {
        for (const [k, v] of Object.entries(args.fields)) {
          set[k] = v
        }
      }
      const remove: string[] = [...(args.remove ?? [])]
      if (args.key !== undefined) {
        if (args.delete) {
          if (args.value !== undefined) {
            throw new VaultError('delete=true 时不能同时提供 value')
          }
          remove.push(args.key)
        } else {
          if (args.value === undefined) {
            throw new VaultError('frontmatter value 不能为空（若要删除字段请传 delete=true）')
          }
          set[args.key] = args.value
        }
      } else if (args.value !== undefined || args.delete) {
        throw new VaultError('传了 value 或 delete 时必须指定 key')
      }
      return patchFrontmatter(ctx, args.path, { set, remove, etag: args.etag })
    },
  }),
  tool({
    name: 'notes_move',
    kind: 'destructive',
    title: '移动/重命名',
    description:
      '移动或重命名笔记。目标已存在时拒绝——覆盖已有笔记请先 notes_read 确认内容，再 notes_delete + notes_write。',
    inputSchema: { from: PathArg, to: PathArg },
    run: (ctx, args) => moveNote(ctx, args.from, args.to),
  }),
  tool({
    name: 'notes_archive',
    kind: 'destructive',
    title: '归档/取消归档',
    description:
      '归档或取消归档笔记：archive 将笔记纯移动到 <ARCHIVE_DIR>/<原路径>；' +
      'unarchive 需传入归档目录内的完整路径并还原回原相对路径。' +
      '不修改笔记正文与 frontmatter，目标已存在时拒绝覆盖，返回受影响的反链列表提醒。',
    inputSchema: {
      path: PathArg,
      action: z
        .enum(['archive', 'unarchive'])
        .describe('archive 移入归档目录；unarchive 从归档目录还原回原路径'),
    },
    run: (ctx, args) =>
      args.action === 'archive' ? archiveNote(ctx, args.path) : unarchiveNote(ctx, args.path),
  }),
  tool({
    name: 'notes_delete',
    kind: 'destructive',
    title: '删除笔记',
    description: '删除笔记。不做真删除，内容先进回收站，可用 notes_trash 找回。',
    inputSchema: { path: PathArg },
    run: (ctx, args) => deleteNote(ctx, args.path),
  }),
  tool({
    name: 'notes_snapshots',
    kind: 'read',
    title: '列出快照',
    description:
      '列出写入前的历史快照，最新在前。可按 path 过滤到某一篇笔记；' +
      '传 snapshotId 则只读预览那份快照的内容（不还原、不写盘），还原前先看清里面是什么。' +
      '纯只读，不删东西。',
    inputSchema: {
      path: PathArg.optional().describe('只看这篇笔记的快照；缺省补 .md，与其它工具一致'),
      limit: z.number().int().positive().max(500).optional(),
      snapshotId: z
        .string()
        .min(1)
        .optional()
        .describe('只读预览这份快照的内容（与 path/limit 互斥使用）'),
    },
    run: (ctx, args) => {
      if (args.snapshotId !== undefined) {
        if (args.path !== undefined || args.limit !== undefined) {
          throw new VaultError('snapshotId 与 path/limit 不能同时使用')
        }
        return previewSnapshot(ctx, args.snapshotId)
      }
      const snaps = listSnapshots(ctx, args.path)
      return { snapshots: snaps.slice(0, args.limit ?? 20) }
    },
  }),
  tool({
    name: 'notes_snapshots_prune',
    kind: 'destructive',
    title: '清理过期快照',
    description:
      '永久删除超过 N 天的快照——这是唯一能减少快照数量的显式手段，删掉就是丢掉撤销记录，' +
      '不可恢复。传 path 只清理这一篇，不传则清理全部笔记。回收站不受影响。',
    inputSchema: {
      days: z.number().int().positive().max(3650).describe('超过 N 天的快照会被删掉'),
      path: PathArg.optional().describe('只清理这篇；缺省补 .md，与其它工具一致'),
    },
    run: (ctx, args) => ({
      pruned: pruneSnapshots(ctx, args.days, args.path),
    }),
  }),
  tool({
    name: 'notes_restore',
    kind: 'write',
    title: '还原快照',
    description:
      '把某个快照还原到它原来的文件。还原前会先给当前状态再留一份快照，所以还原本身也可撤销。',
    inputSchema: { snapshotId: z.string().min(1) },
    run: (ctx, args) => restoreSnapshot(ctx, args.snapshotId),
  }),
  tool({
    name: 'notes_trash',
    kind: 'write',
    title: '回收站',
    description:
      '删除的笔记会留在这里。不传 path 时只列出；传 path 时必须显式给 action：' +
      'preview 看内容，restore 真正还原回 vault。',
    inputSchema: {
      path: z.string().min(1).optional().describe('回收站条目的相对路径；不传则只列出'),
      action: z
        .enum(['list', 'preview', 'restore'])
        .optional()
        .describe('不传或 list 只列出（不接受 path）；preview 看内容；restore 真正还原'),
    },
    run: (ctx, args) => {
      if (args.path === undefined) {
        if (args.action !== undefined && args.action !== 'list') {
          throw new VaultError(`${args.action} 动作必须指定 path`)
        }
        return { entries: listTrash(ctx) }
      }
      if (args.action === undefined || args.action === 'list') {
        throw new VaultError('传了 path 必须显式指定 action=preview 或 restore，避免误还原')
      }
      return readTrash(ctx, args.path, { preview: args.action === 'preview' })
    },
  }),
  tool({
    name: 'assets_write',
    kind: 'destructive',
    title: '写入图片附件（base64）',
    description:
      `通过 base64 写入单张图片附件到 vault（解码后上限 ${Math.round(MAX_BASE64_ASSET_BYTES / 1024 / 1024)} MiB，适合小图或纯 MCP 客户端）。` +
      '服务端仅保留传入路径的目录与扩展名，文件名自动替换为 16 位随机小写 hex 并返回最终 path/embed；严禁写入 .md 或非白名单扩展名。' +
      '批量或大图建议改用 assets_upload_url 获取一次性 PUT 上传地址，避免把大体积 base64 塞进模型上下文。',
    inputSchema: {
      path: AssetPathArg,
      dataBase64: z.string().min(1).describe('文件内容的标准 base64 编码字符串（可含换行）'),
    },
    run: (ctx, args) => {
      const bytes = decodeBase64Strict(args.dataBase64, MAX_BASE64_ASSET_BYTES)
      const target = allocateRandomAssetTarget(ctx.root, args.path)
      return writeAssetBytes(ctx, target.rel, bytes, {
        overwrite: false,
        maxBytes: MAX_BASE64_ASSET_BYTES,
      })
    },
  }),
  tool({
    name: 'assets_upload_url',
    kind: 'write',
    title: '获取附件上传地址',
    description:
      `签发一个或多个短时一次性 HTTP PUT 上传地址（默认 ${DEFAULT_UPLOAD_TICKET_TTL_SECONDS} 秒有效，单文件上限 ${Math.round(MAX_ASSET_BYTES / 1024 / 1024)} MiB），` +
      '适合通过 curl -T 直接上传大图或批量图片，文件内容不经过模型上下文，且无需传 Authorization（Bearer token）。' +
      '若 MCP 客户端配置中还带有额外的网关/反代放行请求头（如自定义 header），执行 curl -T 上传时需一并透传（除非网关已对 /mcp/upload/* 的 PUT 放行）。' +
      '服务端仅保留传入路径的目录与扩展名，文件名自动替换为 16 位随机小写 hex（批内允许重复输入同名 path，各自生成不同随机文件名）；票据绑定精确目标路径、写入成功后即失效（失败可在有效期内重试）。',
    inputSchema: {
      files: z
        .array(
          z.object({
            path: AssetPathArg,
            maxBytes: z
              .number()
              .int()
              .positive()
              .max(MAX_ASSET_BYTES)
              .optional()
              .describe(`单文件最大字节数（默认且最大 ${MAX_ASSET_BYTES}）`),
          }),
        )
        .min(1)
        .max(MAX_UPLOAD_BATCH_SIZE)
        .describe('待上传附件列表（支持批量一次申请）'),
      ttlSeconds: z
        .number()
        .int()
        .min(MIN_UPLOAD_TICKET_TTL_SECONDS)
        .max(MAX_UPLOAD_TICKET_TTL_SECONDS)
        .optional()
        .describe(
          `票据有效秒数（${MIN_UPLOAD_TICKET_TTL_SECONDS}-${MAX_UPLOAD_TICKET_TTL_SECONDS}，默认 ${DEFAULT_UPLOAD_TICKET_TTL_SECONDS}）`,
        ),
    },
    run: (ctx, args, runtime) => {
      if (!runtime.uploadTickets) {
        throw new AssetError(
          '当前传输模式不支持签发 HTTP 上传地址，请改用 assets_write 或通过 HTTP 服务调用',
          400,
        )
      }
      const issued = runtime.uploadTickets.issue(ctx.root, args.files, {
        ttlSeconds: args.ttlSeconds,
      })
      const uploads = issued.tickets.map((t) => {
        const uploadPath = `${UPLOAD_ROUTE_PREFIX}${t.ticket}`
        return {
          path: t.path,
          fileName: t.fileName,
          embed: t.embed,
          method: 'PUT' as const,
          uploadPath,
          ...(runtime.uploadBaseUrl ? { url: `${runtime.uploadBaseUrl}${uploadPath}` } : {}),
          contentType: t.contentType,
          maxBytes: t.maxBytes,
          overwrite: t.overwrite,
        }
      })
      return {
        uploads,
        ttlSeconds: issued.ttlSeconds,
        expiresAt: issued.expiresAt,
      }
    },
  }),
]

const TOOL_KINDS = new Map<string, ToolKind>(TOOLS.map((t) => [t.name, t.kind]))

export const TOOL_COUNT = TOOLS.length

export function toolKindOf(name: string): ToolKind | undefined {
  return TOOL_KINDS.get(name)
}

export interface CreateServerOptions {
  audit?: AuditLogger
  client?: AuditClientInfo
  uploadTickets?: UploadTicketStore
  uploadBaseUrl?: string
  /**
   * 内部回调：在工具 handler 入口处立即触发（位于 await tool.run 之前），
   * 按 JSON-RPC requestId 通知 HTTP 层该调用已进入正常执行路径，
   * 避免异步中途断连或 batch 同名混合调用时触发误报补记。
   */
  onToolEntered?: (toolName: string, requestId: string | number) => void
}

/**
 * 合并连接级客户端标识与 MCP clientInfo。
 * 注意：无状态 Streamable HTTP 模式下每个请求新建独立 McpServer，tools/call 未经历 initialize，
 * getClientVersion() 返回 undefined，因此 clientName/clientVersion 仅在有状态传输（如 InMemoryTransport）有值。
 */
function mergeClientInfo(server: McpServer, base?: AuditClientInfo): AuditClientInfo | undefined {
  const ver = server.server.getClientVersion()
  if (!base && !ver) return undefined
  return {
    ...base,
    ...(ver?.name ? { clientName: ver.name } : {}),
    ...(ver?.version ? { clientVersion: ver.version } : {}),
  }
}

export function createServer(ctx: VaultCtx, options?: CreateServerOptions): McpServer {
  const server = new McpServer(
    { name: 'obsidian-web', version: VERSION },
    {
      instructions:
        '直接读写 Obsidian vault 里 markdown 文件。' +
        SAFETY +
        ' 大文件先用 notes_map 看结构，确认标题和行号再动手。',
    },
  )

  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          readOnlyHint: tool.kind === 'read',
          destructiveHint: tool.kind === 'destructive',
        },
      },
      async (args, extra) => {
        options?.onToolEntered?.(tool.name, extra.requestId)
        const start = performance.now()
        const typedArgs = args as Record<string, unknown>
        try {
          const result = await tool.run(ctx, typedArgs, {
            uploadTickets: options?.uploadTickets,
            uploadBaseUrl: options?.uploadBaseUrl,
          })
          options?.audit?.logToolCall({
            tool: tool.name,
            kind: tool.kind,
            args: typedArgs,
            result,
            ok: true,
            durationMs: performance.now() - start,
            client: mergeClientInfo(server, options.client),
          })
          return ok(result)
        } catch (err) {
          options?.audit?.logToolCall({
            tool: tool.name,
            kind: tool.kind,
            args: typedArgs,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            durationMs: performance.now() - start,
            client: mergeClientInfo(server, options.client),
          })
          return fail(err)
        }
      },
    )
  }

  return server
}
