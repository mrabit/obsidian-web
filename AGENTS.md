# AGENTS.md

This file provides guidance to AI coding agents when working with code in this repository.

## 项目概述

`obsidian-web` 是 Obsidian vault 的 MCP server，并内置同端口的**纯只读 Web 版 Obsidian 预览器**。直接读写 vault 里的 markdown 文件，**不依赖 Obsidian 应用、不依赖 Local REST API 插件**。

## 命令

```bash
npm test                      # node:test + tsx（单元与集成用例）
npm run test:e2e              # 构建 dist/（含前端 dist/web/）后拉起真实进程跑端到端用例
npm run typecheck             # tsc --noEmit && tsc -p tsconfig.build.json --noEmit && tsc -p tsconfig.web.json --noEmit
npm run build                 # 服务端 tsc 产物到 dist/ + 前端 Vite 打包到 dist/web/
npm run build:web             # 仅通过 Vite 打包前端到 dist/web/
npm start                     # 启动编译产物 dist/index.js（需设 VAULT_PATH 与 SNAPSHOT_DIR）
npm run dev                   # tsx watch（本地运行需设 VAULT_PATH 与可写的 SNAPSHOT_DIR）
npm run dev:web               # Vite 前端开发服（带 HMR，代理 /api /mcp /healthz 到 :3000）
npm run lint && npm run format:check

# Docker（会重启正在运行的容器，需先经用户同意）
docker compose up -d --build  # 默认绑定 ${HOST_BIND:-127.0.0.1}:${HOST_PORT:-3000}，mount 见 docker-compose.yml
```

## 架构

```
src/archive-paths.ts 归档路径规则（前后端共用，零 Node 依赖）：`ARCHIVE_DIR` 词法归一化、大小写不敏感归档判定、往返路径映射与统一 `effectiveIncludeArchived`
src/paths.ts    路径安全：拒绝绝对路径 / ../ 逃逸 / .obsidian .git .trash，以及 `resolveArchiveDir` 软链与保留目录校验
src/hash.ts     etag（内容 sha256 前 16 位；二进制附件用 etagOfBytes）
src/version.ts  单一版本号来源（读 package.json）与运行时长
src/atomic.ts   原子写入：同目录隐藏临时文件 + rename，失败不留半截文件
src/audit.ts    MCP 审计日志：stdout 单行 NDJSON + 按北京时间落盘 SNAPSHOT_DIR/audit/YYYY-MM-DD.jsonl，白名单脱敏摘要与跨天自动清理
src/snapshot.ts 写入前快照 + 回收站（都在 vault 之外）；preview() 只读预览快照内容
src/search.ts   搜索模块：优先异步 ripgrep，无 rg 时自动回退纯 JS（含 ReDoS 防护）
src/note-index.ts  共享增量元数据索引：单次扫盘 + 变动文件单次读盘/哈希/marked.lexer()，按 revision 缓存标签、反链与图谱派生视图
src/tags.ts        标签索引：复用 note-index.ts 的 revision 缓存，合并 frontmatter tags/tag 与正文 #tag，父标签按 Obsidian 语义展开子标签
src/tag-syntax.ts  标签词法（前后端共用）：marked inline extension、边界规则、公共 token 树遍历、`[[双链]]` 与 `![[嵌入]]` 词法；单一实现避免双 parser 漂移
src/note-links.ts  站内链接解析（前后端共用）：双链/嵌入目标解析、markdown 相对链接按笔记目录解析、token 树原始链接收集
src/backlinks.ts   反链索引：复用 note-index.ts 的 revision 反向邻接表缓存（O(1) 查询），wikilink / embed / md-link 三种来源
src/graph.ts       关系图谱构建：复用 note-index.ts 与序列化 ETag 缓存汇总全库笔记、悬空双链与标签节点及有向边
src/vault.ts    纯函数式 vault 操作，所有守卫、YAML AST frontmatter 读写、`listNotes` 归档过滤与可选 onChange 通知钩子
src/archive.ts  归档/取消归档纯移动操作（`archiveNote` / `unarchiveNote`），返回反链提醒并清理归档内空中间子目录
src/trash.ts    回收站列举与还原（还原触发 onChange）
src/events.ts   进程内 Vault 变更广播中心（VaultChangeHub）：MCP 即时推送 + 有 SSE 连接时按需轮询兜底 + 25s ping 心跳
src/share.ts    访客单篇分享令牌（HMAC-SHA256 截断 32 位 hex）与正文引用图片白名单提取
src/assets.ts   图片附件写入与上传票据：共享扩展名白名单（`ASSET_CONTENT_TYPES`）、严格 base64 解码、随机 16 位 hex 文件名分配、原子落盘（拒 `.md`/拒软链/默认拒覆盖）与短时一次性 `UploadTicketStore`
src/web.ts      纯只读 Web 静态服务、/api/notes（含 archivedCount/archiveDir/shareEnabled）、/api/note（If-None-Match 304 + archived）、/api/share-link、/api/search、/api/tags、/api/asset（附件白名单 + etag）、/api/backlinks、/api/graph（双视图 If-None-Match 304）、/api/events（SSE），以及独立单前缀 /share/* 访客只读路由，各查询路由均支持 `includeArchived=1`
src/mcp.ts      MCP 工具注册（20 个工具）与工具调用审计记录
src/http.ts     无状态 Streamable HTTP（POST /mcp + PUT /mcp/upload/<ticket> + GET /healthz + 只读 Web/SSE），含 /mcp 异常与 SDK 拦截兜底审计，包装 server.close() 防 SSE 挂起
src/config.ts   环境变量解析与启动守卫（pathsOverlap / ARCHIVE_DIR / PORT / AUTH_TOKEN / SHARE_SECRET / AUDIT_RETENTION_DAYS）
src/index.ts    服务入口
web/            Web 预览器源码（Vite + React + TS + marked + highlight.js + DOMPurify），构建时打包进 dist/web/
```

分层原则：`vault.ts` 是纯逻辑（接受 ctx 里的 root/snapshots，不读环境变量），`mcp.ts` 只做参数校验和错误包装，`web.ts` 仅暴露只读查询与 SSE，`http.ts` 只做传输。

**运行期依赖例外**：`marked` 原本只在 `devDependencies`（前端打包用），后来为了消除「后端正则扫描」与「前端 marked 渲染」两套标签解析实现之间的漂移，把 `marked` 移入 `dependencies`，让 `src/tag-syntax.ts` 成为前后端共用的唯一词法实现。除此之外运行期生产依赖零增加。

测试全部走真实临时目录，不 mock 文件系统。

## 写入安全模型

这是整个项目存在的理由，改任何写入路径前先读这一节：

| 守卫                  | 行为                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **没有整节替换**      | 不提供「按标题替换」。改局部只有 `notes_replace`（精确串）和 `notes_replace_lines`（行号区间）                               |
| **唯一命中**          | `notes_replace` 的 `oldStr` 命中多处时直接报错，要求补上下文或显式 `all=true`                                                |
| **不做 `$` 解释**     | 替换走 split/join，`$$` `$&` `$'` 原样落盘，不会被当成替换模式                                                               |
| **etag 乐观锁**       | 覆盖已有文件必须带 `etag`；文件被改过则拒绝写入                                                                              |
| **缩小守卫**          | `notes_write`（`overwrite` 模式）新内容不足原体积 50% 时拒绝，需显式 `allowShrink=true`                                      |
| **写前快照**          | 所有写入先备份到 `SNAPSHOT_DIR`（vault 外），`notes_restore` 可还原；还原本身也先留快照                                      |
| **原子落盘**          | 所有写目标都走 `atomic.ts` 的临时文件 + rename，磁盘满 / IO 错误时原文件分毫不动，也不会留下半截快照冒充有效历史             |
| **每篇快照上限**      | 同一路径只留最近 30 份，超出时**写入成功后**才删最旧的（`DEFAULT_KEEP_PER_NOTE`）；写入失败不消耗历史；别的笔记不受牵连      |
| **删除进回收站**      | `notes_delete` 拷贝到 `SNAPSHOT_DIR/trash/<原相对路径>` 再 unlink，`notes_trash` 可找回                                      |
| **不提供覆盖式 move** | 目标已存在一律拒绝（含 `notes_archive` 归档/取消归档与悬空软链冲突）。覆盖已有笔记必须走 read → delete → write，没有一行开关 |
| **trash 动作显式**    | 传了 `path` 时 `action` 必须写 `preview` 或 `restore`，漏写直接报错；「只看」和「真还原」不会混                              |

快照 id 形如 `20261126T084555-3aefd1--技术~运维~xxx.md`：时间戳 + 随机串 + `--` + 相对路径。路径编码可逆——斜杠换 `~`，`~` 自身转 `%7E`、`%` 转 `%25`，所以 `list()` 不需要额外索引文件就能还原原始路径，文件名里的 `~` 也不会被误解。当编码后路径超过 231 字节（常见文件系统单文件名 255B 上限减去 24B 前缀，如较深或较长的中文路径）时，自动回退为 `%h-<sha256前32位>` 并将原始路径原子写入同目录 `.path-<hash>`（因 `%` 已被转义为 `%25`，不会与普通路径冲突）。当 `trim()` 或 `prune()` 删光某个超长路径的所有快照时，自动回收不再被引用的孤儿 `.path-<hash>` 文件；`record(id)` 按文件名 $O(1)$ 直取，`list(relPath)` 先按编码路径预过滤再 `lstat`。

id 的时间戳（`20261126T084555`）就是创建时刻，**新旧判断以它为准**，文件 mtime 只作同一秒内的细分依据。因为 mtime 是文件系统属性，会被备份回灌、`cp` 之类改写；id 是创建时写死的，外部动不了。快照的年龄（`prune` 的 N 天）也按 id 判定。

快照清理分两层，无后台任务，都在调用路径上同步完成：**写时按路径截断**到最近 30 份（兜底，不需要任何配置，只作用于当前写的这一篇，不回报；落盘成功后才执行，写入失败不消耗撤销历史；`restore` 时保住被还原的那一份，不自我截断）；**`notes_snapshots_prune`** 按天数删更旧的（显式、可回报被删 id，传 `path` 只清理这一篇，不传则全局）。`trash/` 与 `audit/` 是 `root` 下的子目录，两层都碰不到它们。

两类「不该崩」的边界：frontmatter 仅使用纯 YAML 解析器（`yaml`，绝不执行 `---js` 等代码引擎），YAML 损坏时 `readNote` 降级为 `{}` 并把原文照常返回（否则带 etag 的写入会让这篇笔记永久锁死），而 `patchFrontmatter` 遇坏 YAML 会拒绝修改以防破坏原文件；`list()` 跳过 readdir 与 stat 之间消失的快照（并发删除、悬空软链），不让一条竞态拖垮所有快照工具；HTTP 的请求行是 `//` 这类非法 target 时返回 400 而不是让 `new URL()` 抛成 unhandledRejection 杀掉进程。

## 配置

| 环境变量               | 默认值       | 说明                                                                                                |
| ---------------------- | ------------ | --------------------------------------------------------------------------------------------------- |
| `VAULT_PATH`           | `/vault`     | vault 根目录，不存在则启动失败                                                                      |
| `SNAPSHOT_DIR`         | `/snapshots` | 快照、回收站与审计日志目录，**必须在 vault 之外**                                                   |
| `ARCHIVE_DIR`          | `Archive`    | vault 内归档目录名（相对 vault 根，支持中文与多层路径，禁止保留目录与符号链接逃逸）                 |
| `PORT`                 | `3000`       | 监听端口                                                                                            |
| `HOST`                 | `0.0.0.0`    | 监听地址                                                                                            |
| `AUTH_TOKEN`           | 无           | 设置后 `/mcp` 必须带 `Authorization: Bearer <token>`；不设则**完全不校验身份**                      |
| `SHARE_SECRET`         | 无           | 设置后启用访客单篇分享（`HMAC-SHA256` 32 位 hex）；未设则 `/share/*` 与 `/api/share-link` 返 404    |
| `AUDIT_RETENTION_DAYS` | `30`         | MCP 审计日志保留天数（`0–3650`），落盘于 `SNAPSHOT_DIR/audit/YYYY-MM-DD.jsonl`；`0` 表示仅写 stdout |

`VAULT_PATH` 与 `SNAPSHOT_DIR` 在 `docker-compose.yml` 和 Dockerfile 的 `ENV` 中均有给定；`PORT` 仅在 Dockerfile 的 `ENV` 中设为 `3000`（compose 通过 `ports` 映射宿主机 `${HOST_BIND:-127.0.0.1}:${HOST_PORT:-3000}` 到容器 `:3000`）；`HOST` 两处都没设，走 `src/config.ts` 里的默认值 `0.0.0.0`，要改得往 compose 里加 `environment`。**`.env` 只影响 compose 变量插值**：`AUTH_TOKEN`、`SHARE_SECRET`、`HOST_BIND`（默认 `127.0.0.1`）、`HOST_PORT`（宿主机映射端口，默认 `3000`）、`VAULT_HOST_PATH`（宿主 vault 路径，默认 `./vault`）、`ARCHIVE_DIR`（留空默认 `Archive`）和 `AUDIT_RETENTION_DAYS`（留空默认 30，见 `.env.example`）。要改容器内的 vault 路径或进程监听配置，改 compose 文件。

## 工具清单

`notes_list` / `notes_read` / `notes_map` / `notes_search` / `notes_tags` / `notes_backlinks` / `notes_replace` / `notes_replace_lines` / `notes_append` / `notes_write` / `notes_frontmatter_set` / `notes_move` / `notes_archive` / `notes_delete` / `notes_snapshots` / `notes_snapshots_prune` / `notes_restore` / `notes_trash` / `assets_write` / `assets_upload_url`

大文件先用 `notes_map` 只看标题大纲、总行数和行号（不回传全文），需要核对局部原文时用 `notes_read` 传 `startLine`/`endLine` 分段读取（返回的 `etag` 仍基于完整文件），再决定用 `notes_replace_lines` 或 `notes_replace`。

`notes_search` 支持 `ignoreCase` 与 `contextLines`（0–5），在容器内优先走异步 `ripgrep`（线性时间正则、不阻塞事件循环），无 `rg` 环境下自动回退纯 JS。`notes_frontmatter_set` 使用 YAML AST 修改（保留注释与日期字面量），兼容单键 `key`/`value`、单键 `delete=true` 以及批量 `fields`/`remove`。

按标签找笔记用 `notes_tags`（复用 `src/tags.ts` 的增量索引与 `expandTagPaths` 子标签展开），别用 `notes_search` 文本匹配——会漏 frontmatter 标签、误命中代码块里的 `#tag`。移动/删除前用 `notes_backlinks` 看引用影响面，实现走 `src/backlinks.ts`。

`notes_snapshots` 是纯只读：不传参只列举；传 `snapshotId` 只读预览那份快照的内容（截断上限 `SNAPSHOT_PREVIEW_MAX_CHARS`，不写盘不消耗历史），解决「还原前看不到快照里写了什么」。`notes_snapshots_prune` 才删，返回里带 `pruned` 数组（被删掉的 id）。两者拆开的理由：`readOnlyHint` 是唯一的客户端确认信号且只能按工具给，混在一起就等于告诉客户端「这工具没副作用，别问」。减少快照有**两条**路径：prune（显式、可回报）和每次写入的 30 份截断（隐式、不回报）——看到某份快照消失时，先想是不是被截断了。

## 版本号

**唯一来源是 `package.json` 的 `version`**，`src/version.ts` 读它，MCP 握手和 `/healthz` 都从这里取。不要在代码里另写字面量——有测试会校验三者一致。

改动后必须升版本（semver）：行为变更 minor，修 bug patch，破坏工具签名 major。改完跑 `npm test`：两个版本一致性测试（MCP 握手、`/healthz` 各一条，都对着 `package.json` 比），加上 `test/mcp.test.ts` 里写死 20 个工具名的清单测试，会挡住漏改。

## 客户端确认

每个工具带 `annotations`，由 `ToolEntry.kind` 派生，分三档：

| kind          | 工具                                                                                     | annotations             |
| ------------- | ---------------------------------------------------------------------------------------- | ----------------------- |
| `read`        | list / read / map / search / tags / backlinks / snapshots                                | `readOnlyHint: true`    |
| `write`       | replace / replace_lines / append / frontmatter_set / restore / trash / assets_upload_url | `readOnlyHint: false`   |
| `destructive` | delete / move / archive / **write（整篇覆盖）** / snapshots_prune / assets_write         | `destructiveHint: true` |

**确认只能在客户端做**——MCP 协议里服务端没有「先问再执行」这个状态，要么执行要么拒绝。标注 `destructiveHint` 后由客户端（如 Claude Code）决定是否弹确认框，服务端不做拦截。所以真正的兜底仍是回收站 + 快照。

## 鉴权

`AUTH_TOKEN` 存在时，所有 `/mcp` 和 `/mcp/` 请求必须带 `Authorization: Bearer <token>`（auth-scheme 大小写不敏感，按 RFC 7235），比较用 `timingSafeEqual`（定长比较，不泄漏前缀）。`/healthz` 始终免鉴权，供容器 HEALTHCHECK 用。

`PUT /mcp/upload/<ticket>` 通过由 `assets_upload_url`（受 `AUTH_TOKEN` 保护）签发的 256-bit 短时一次性票据鉴权，**不要求** `Authorization: Bearer`（避免把主 token 暴露到 `curl` 命令或 shell 历史）。外层反代需放行 `/mcp/upload/*` 的 `PUT` 请求透传到容器；若网关要求额外自定义放行头且未豁免该路径，客户端在 `curl -T` 上传时需透传 MCP 配置中除 `Authorization` 外的自定义请求头。服务端对早退拒绝统一返回 `Connection: close` 并销毁请求流，且 `PUT` 全程异步流式落盘 + 限制并发在途数（`MAX_IN_FLIGHT_UPLOADS`）。

Web 只读预览路由（`/`、`/index.html`、`/assets/*`、`/api/notes`、`/api/note`、`/api/share-link`、`/api/search`、`/api/tags`、`/api/asset`、`/api/backlinks`、`/api/graph`、`/api/events`）**只提供只读查询、不暴露任何写入/快照/回收站能力**，暂不做独立鉴权，由外层反向代理网关负责访问控制。未知路径继续严格返回 `404`（不做 SPA fallback，笔记导航走 `/?note=...` 查询参数，全局图谱走 `/?view=graph`）。`/api/asset` 只按图片扩展名白名单放行（超 32MB 拒绝、SVG 带 CSP 沙箱、`name=` 搜索跳过保留目录与符号链接），白名单外的一律 404。

设置 `SHARE_SECRET` 后启用访客单篇分享路由（独立构建至 `dist/web/share/`，单前缀 `/share/` 即可被网关单独放行免登录，**切勿**放行 `/api/share-link`、`/api/*` 或 `/assets/*`）：`/share/<token>`、`/share/assets/*`、`/share/<token>/note`（剥离 frontmatter 与相对路径，仅返 `title`/`content`/`etag`）与 `/share/<token>/asset`（仅放行正文实际引用的图片），全部响应附带 `X-Robots-Tag: noindex, nofollow` 与 `Referrer-Policy: no-referrer`。

没设 `AUTH_TOKEN` 时服务**不做任何校验**——任何能访问宿主机映射端口（`${HOST_PORT:-3000}`）的机器都能读写删整个 vault。启动日志会明确打印 `(auth: NONE)` 警告。token 放在仓库根的 `.env`（已 gitignore，权限 600），由 compose 的 `AUTH_TOKEN=${AUTH_TOKEN:-}` 注入。

## Web 预览器与实时同步

- **前端构建**：Vite + React + TypeScript 打包至 `dist/web/`，默认暗色并支持浅色切换；支持三栏布局（文件树+全文/文件名搜索+标签面板、正文+Frontmatter 属性、右栏局部关系图谱（支持 1/2 跳与 `#` 标签关联开关及偏好记忆）+大纲 TOC ScrollSpy）、全局关系图谱（`/?view=graph` 与 `Cmd/Ctrl+G`，零新增依赖的 Barnes-Hut 四叉树力导向 + HTML5 Canvas，支持缩放/平移/拖拽/双指缩放、悬停高亮邻居、按顶层目录配色与图例高亮、搜索过滤、孤立/标签（记住开关偏好）/未创建双链/方向箭头开关与力学滑块，随 SSE 通过 `/api/graph` ETag 304 增量平滑更新）、`Cmd/Ctrl+K` 快搜、`[[双链]]` 站内跳转、标准 Markdown 站内相对链接（`src/note-links.ts` 解析，相对当前笔记目录）、`![[嵌入]]`（图片走 `/api/asset`、笔记转链接）、`#锚点` 本页跳转（NoteView 点击委托兜底 slug 化查找）、正文 `#标签` 与 Frontmatter `tags` 值可点击（左栏标签面板列笔记，`/?tag=xxx` 深链）、正文下方反向链接面板、Obsidian Callout、代码块高亮与一键复制；笔记列表/单篇读取/标签/反链/图谱加载失败均有可见错误态与重试入口；不支持 `$...$` 数学公式解析（避免运维脚本里的环境变量被渲染）；HTML 输出全量经 DOMPurify 消毒。
- **响应式三档断点**：`>1024px` 为原始三栏；`769–1024px` 左栏收窄至 236px、右栏默认收起（`App.tsx` 用 `rightCollapsedOverride: boolean | null`，`null` 跟随断点，用户手动切换后跨断点保持其意图）；`≤768px` 左右栏改为离屏抽屉（`position:fixed` + `translateX`，宽 `min(85vw, 300px)`），由独立的 `mobileDrawer` 状态驱动，不使用桌面 `leftCollapsed`/`rightCollapsed`；点遮罩、`Esc`、开笔记、跳大纲、`Cmd/Ctrl+K`、浏览器前进/后退都会自动收起。
- **响应的两个坑**：移动端给 `.toc-item` 加高度只能用 `padding`，改 `display:flex` 会废掉基样式的单行省略号。安全区适配（`env(safe-area-inset-*)`）依赖 `web/index.html` 的 `viewport-fit=cover`，删掉它所有 iOS 安全区样式会静默失效；安全区只能加在贴视口边缘的 `.topbar` / `.reader-scroll` 上，**不能加在侧栏**——`border-box` 下 padding 会算进 width，右栏收起（`width:0`）时还会被撑出一条露出来。`.topbar` 在 `border-box` 下的高度用 `calc(46px + env(safe-area-inset-top))`，不能用固定 `min-height`。`#sync-label` 是 live region，移动端只能视觉隐藏（`clip-path`），`display:none` 会连读屏一起消失。
- **实时同步双保险 + 反代降级**：MCP 写/删/移/还原成功后经 `VaultChangeHub.notify()` 毫秒级推送 `event: change`；仅在有活跃 SSE 客户端时启动 1.5s 按需轮询兜底外部改盘，无客户端零后台开销；前端检测 35s 无 `ready`/`ping`/`change` 或断连时自动降级短轮询，SSE 恢复后自动切回纯推送。
- **优雅关闭防死锁**：`startHttpServer` 包装了 `server.close()`，先调用 `hub.close()` 结束所有活跃 SSE 连接与定时器，再关闭 HTTP server，避免长连接阻塞 `SIGTERM` 或测试退出。

## 健康检查

`GET /healthz` 返回 JSON：

```json
{
  "status": "ok",
  "version": "1.9.0",
  "tools": 20,
  "uptimeSeconds": 120
}
```

免鉴权接口不回传 vault 路径，只回状态——`vault` 字段曾把宿主目录结构暴露给任何能连上端口的机器。

Dockerfile 的 HEALTHCHECK 打这个接口，`docker ps` 的 `(healthy)` 来自它。注意外部域名整个走鉴权网关，`/healthz` 也会 302 到授权页；要从外部监控请直连内网地址的 `:${HOST_PORT:-3000}/healthz` 或在网关放行该路径。

## 测试

`npm test` 已带 `--test-timeout=20000`：断言失败时若服务没关掉，进程不会无限挂住。HTTP 测试统一用 `withServer()` 包装，`close` 放在 `finally` 里。

## 接入方式

客户端配置：`<对外域名>/mcp/`（反代到宿主机 `:${HOST_PORT:-3000}`）。

**路径 `/mcp` 和 `/mcp/` 都接受**——旧实现是透明代理不区分，客户端配置里写的是带尾斜杠的 `/mcp/`，新实现早期只认 `/mcp` 曾导致 `ENDPOINT_NOT_FOUND` 断连，已有回归测试。

带鉴权时客户端需加 header：

```json
"headers": { "Authorization": "Bearer <AUTH_TOKEN 的值>" }
```

## 已知约束

- **标签索引是同步全库扫描**：`buildTagIndex` 在有缓存时只读文件元数据，但任一笔记内容变化会让该篇重新 `readFileSync` + `marked.lexer()`，且目录遍历本身是同步的。vault 规模在数千篇内可接受；再大要考虑改成异步 IO + 并发上限（当前是有意取舍，不是遗漏）。
- **进程内按 vault 路径累积的索引与附件缓存**：`src/note-index.ts`（`tags.ts`/`backlinks.ts`/`graph.ts` 共用）与 `src/web.ts`（`assetNameCache` 与 `assetEtagCache`）以 `ctx.root` / 文件绝对路径为键，单 vault 生产部署无影响；多 workspace 的测试进程里会留残留条目，测试需分别用 `resetNoteIndexCache()`（或 `resetTagIndexCache()` / `resetBacklinkCache()`）与 `resetAssetNameCache()` 清理。

- **tsconfig 必须显式写 `"types": ["node"]`**：`moduleResolution: bundler` 下 TS 6 不会自动发现 `@types/node`，漏掉会报一片 `TS2591 Cannot find name 'node:crypto'`。`tsconfig.build.json` 还需显式 `noEmit: false`，否则继承测试配置后构建不产生产物；根 `tsconfig.json` 需保留 `"jsx": "react-jsx"` 供 `tsx` 跑 React 组件单测，同时排除 `web/src/main.tsx` 避免将 Vite 环境类型泄露到服务端校验中。
- 测试用 `node --import tsx --test`：`--experimental-strip-types` 不支持参数属性等 TS 语法。
- **新增工具必须走 `tool()` 包装**：`run` 的参数类型由 `inputSchema` 推导，改 schema 字段名漏改 `run` 体会直接类型报错。别在 `run` 里对 `args` 做 `as never` / `as X` 断言——那会把 schema 和 vault 函数之间的类型校验整条切断，越界守卫随之失效。
- 容器内文件属主会映射成宿主当前用户（OrbStack 已验证），不会出现 root 所有的问题。

## 提交前发版自检

每次代码改动准备提交或发版前，按顺序核对以下几项：

1. **升级版本号**：按 semver 修改 `package.json` 的 `version`（修 bug 升 patch、行为变更或新功能升 minor、破坏工具签名升 major）；若改动了依赖或版本号，确认 `package-lock.json` 与之一致（Dockerfile 使用 `npm ci`），并同步更新 `README.md` 顶部的版本徽章。
2. **本地校验全过**：依次执行并确认全部通过：
   ```bash
   npm run typecheck && npm run lint && npm run format:check && npm test && npm run test:e2e
   ```
3. **前端真浏览器验证（涉及 `web/` 或预览渲染/交互/样式改动时必做；纯后端改动可跳过）**：`jsdom` 单测覆盖不了真实 CSS 布局、图片实载、滚动定位与断点切换。用临时测试 vault 和空闲本地端口启动 `node dist/index.js`（不触碰运行中的容器），在真实浏览器（如 `ego-browser`）里实测本次改动涉及的渲染、交互、异常态/重试与移动端窄屏（如 375px）布局，验完关闭临时进程并清理临时目录。
4. **文档与清单同步**：若增删工具、调整安全守卫、变更环境变量或 `annotations`，同步更新 `README.md`、`AGENTS.md` 与 `test/mcp.test.ts` 的工具清单测试。
5. **检查提交范围**：用 `git status` 和 `git diff --staged` 核对，确认未误提交 `.env`（含 `AUTH_TOKEN`）、`.snapshots/`、`dist/` 或临时文件。
6. **容器构建与健康验证（需发版部署时，且必须先经用户同意）**：第 1–5 步是本地校验，AI 可自行完成；**本步会重启正在运行的容器，属于对用户环境的改动，未经用户明确同意不得执行**——只做代码改动、未经用户要求部署时，到此为止，把「可以发版」的判断权交给用户。得到同意后再执行 `docker compose up -d --build`，通过 `docker compose port obsidian-web 3000` 确认宿主机实际映射端口（对应 `.env` 中的 `HOST_PORT`，默认 `3000`；注意 `.env` 不会自动导入当前 Shell），再确认 `GET http://127.0.0.1:<映射端口>/healthz` 返回的 `version` 与 `package.json` 一致、`status` 为 `ok`、`docker ps` 显示 `(healthy)`，且容器启动日志未出现意外的 `(auth: NONE)` 警告。
