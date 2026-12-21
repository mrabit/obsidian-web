# obsidian-web

![Version](https://img.shields.io/badge/version-1.9.0-6c5ce7)
![License](https://img.shields.io/badge/license-MIT-2ea44f)
![Node](https://img.shields.io/badge/node-%3E%3D22.5-339933)
![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-0284c7)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ed)

自托管的 Obsidian Vault **MCP Server** + 同端口内置**纯只读 Web 预览器**。

直接读写本地 Markdown 目录，**不依赖 Obsidian 客户端与 Local REST API 插件**，适合部署在无头服务器、NAS 或 Docker 容器中；AI Agent 写入或外部改盘时，Web 预览器通过 SSE 实时刷新。

![三栏阅读与局部图谱](docs/screenshots/desktop-preview.png)

<table>
  <tr>
    <td width="74%" valign="top">
      <img src="docs/screenshots/desktop-graph.png" alt="全局关系图谱" />
    </td>
    <td width="26%" valign="top">
      <img src="docs/screenshots/mobile-preview.png" alt="移动端响应式抽屉（375px）" />
    </td>
  </tr>
  <tr>
    <td align="center"><sub>全局关系图谱（多目录配色、标签节点与力学参数）</sub></td>
    <td align="center"><sub>移动端抽屉（375px 局部图谱与大纲）</sub></td>
  </tr>
</table>

## 核心亮点

- **无头直连文件**：纯本地文件系统读写，无需启动 Obsidian 桌面端，单容器同时提供 `/mcp` 与 Web 预览。
- **AI 写入安全护栏**：写前快照（存于 Vault 外）、原子落盘、ETag 乐观锁、唯一命中替换、整篇缩小 >50% 拦截、无侵入独立目录归档（`notes_archive`）、软删除进回收站，配套白名单脱敏审计日志。
- **原生体验的只读 Web 预览器**：
  - **三栏阅读 & 响应式**：文件树 / 全文搜索 / 标签面板（含「显示归档」切换开关与计数角标）、正文 + Frontmatter 属性（归档笔记带「已归档」徽章）、右栏局部图谱 + ScrollSpy 大纲；支持暗/浅双主题与桌面 / 平板 / 移动端（≤768px 抽屉）三档断点。
  - **全局与局部关系图谱**：零额外运行时依赖的 Canvas 四叉树力导向图谱（`Cmd/Ctrl+G` 切换全屏），支持目录自动配色、悬停高亮、1/2 跳局部视图、标签关联开关与偏好记忆。
  - **常用 Obsidian 语法**：支持 `[[双链]]`、`![[嵌入]]`（图片白名单直出 + 协商缓存）、站内相对链接、Callout、代码块高亮、`#标签`（含 `parent/child` 层级展开）与反向链接；搜索可精准定位并高亮代码行、表格、Frontmatter 与折叠 Callout（不解析 `$...$` 数学公式，避免脚本环境变量被误渲染）。
  - **实时同步与降级**：MCP 写入毫秒级 SSE 推送，有在线客户端时按需轮询兜底外部改盘，断连自动降级短轮询。

## 快速开始

### Docker Compose（推荐）

1. 复制环境变量模板并配置本地 Vault 路径与 MCP 鉴权 Token（留空则不校验 `/mcp` 身份）：

```bash
cp .env.example .env
# 生成随机 Token 填入 .env 的 AUTH_TOKEN=
python3 -c "import secrets; print(secrets.token_hex(32))"
# 在 .env 中设置宿主机 Vault 目录，例如：
# VAULT_HOST_PATH=/path/to/your/vault
```

2. 构建并启动服务（默认仅绑定宿主机 `127.0.0.1:3000 -> :3000`，可在 `.env` 中通过 `HOST_BIND` / `HOST_PORT` 调整）：

```bash
docker compose up -d --build
```

3. 验证健康状态并打开 Web 预览器：

```bash
curl http://127.0.0.1:3000/healthz
# 浏览器访问 http://127.0.0.1:3000/
```

> Web 预览路由仅提供只读查询，不暴露任何写入、快照或回收站能力；对外网暴露时建议前置反向代理或鉴权网关。

## MCP 客户端接入

支持 Streamable HTTP，`/mcp` 与 `/mcp/` 两种路径等价：

```json
{
  "mcpServers": {
    "obsidian": {
      "url": "http://127.0.0.1:3000/mcp/",
      "headers": {
        "Authorization": "Bearer <AUTH_TOKEN>"
      }
    }
  }
}
```

### 工具一览（20 个）

所有工具均声明 MCP `annotations`（`readOnlyHint` / `destructiveHint`），便于客户端按风险分级确认：

| 级别                                    | 工具                                                                                                                                                                                         |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **只读**（`readOnlyHint: true`）        | `notes_list`、`notes_read`、`notes_map`、`notes_search`、`notes_tags`、`notes_backlinks`、`notes_snapshots`（传 `snapshotId` 只读预览快照内容）                                              |
| **可回滚写入**（`readOnlyHint: false`） | `notes_replace`、`notes_replace_lines`、`notes_append`、`notes_frontmatter_set`、`notes_restore`、`notes_trash`、`assets_upload_url`（签发一次性上传地址；文件名随机 16 位 hex，不生成快照） |
| **破坏性**（`destructiveHint: true`）   | `notes_write`、`notes_move`、`notes_archive`、`notes_delete`、`notes_snapshots_prune`、`assets_write`（base64 写入图片附件；文件名随机 16 位 hex，不覆盖已有文件）                           |

## 写入安全模型

针对 AI Agent 改写知识库的常见风险，所有写入路径强制经过以下守卫：

| 守卫                | 行为说明                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| **无按标题整节写**  | 局部修改仅允许精确串（`notes_replace`）或行号区间（`notes_replace_lines`）                     |
| **唯一命中**        | `notes_replace` 命中多处直接拒绝，要求补充上下文或显式 `all=true`                              |
| **ETag 乐观锁**     | 覆盖已有笔记必须携带最新 `etag`，并发修改自动拦截                                              |
| **缩小守卫**        | 整篇覆写后体积不足原文件 50% 时拒绝，需显式 `allowShrink=true`                                 |
| **写前快照 + 原子** | 写入前备份至 Vault 外的 `SNAPSHOT_DIR`（每篇保留最近 30 份），临时文件 rename 落盘             |
| **软删除 + 审计**   | `notes_delete` 移入回收站可还原；全部 MCP 调用脱敏落盘至 `SNAPSHOT_DIR/audit/YYYY-MM-DD.jsonl` |

## 环境变量

| 变量                   | 默认值       | 说明                                                                                                |
| ---------------------- | ------------ | --------------------------------------------------------------------------------------------------- |
| `HOST_BIND`            | `127.0.0.1`  | 仅 Docker Compose `.env` 插值用：宿主机绑定地址（需跨机直连时可设 `0.0.0.0`）                       |
| `HOST_PORT`            | `3000`       | 仅 Docker Compose `.env` 插值用：宿主机映射端口（映射到容器 `:3000`）                               |
| `VAULT_HOST_PATH`      | `./vault`    | 仅 Docker Compose `.env` 插值用：宿主机 Vault 路径（挂载至容器 `/vault`）                           |
| `VAULT_PATH`           | `/vault`     | 进程内 Vault 根目录，不存在则启动失败                                                               |
| `SNAPSHOT_DIR`         | `/snapshots` | 快照、回收站与审计日志目录，**必须位于 Vault 之外**                                                 |
| `ARCHIVE_DIR`          | `Archive`    | Vault 内归档目录名（相对 Vault 根，可设为 `归档` 等，支持多层相对路径，禁止保留目录与软链逃逸）     |
| `PORT`                 | `3000`       | 进程监听端口（容器内默认固定 `3000`，本地非 Docker 启动时可直接修改）                               |
| `HOST`                 | `0.0.0.0`    | 进程监听地址                                                                                        |
| `AUTH_TOKEN`           | 无           | 设置后 `/mcp` 与 `/mcp/` 强制校验 `Authorization: Bearer <token>`；未设则不校验身份                 |
| `SHARE_SECRET`         | 无           | 设置后启用访客单篇分享（`HMAC-SHA256` 前 32 位 hex）；未设则 `/share/*` 与 `/api/share-link` 返 404 |
| `AUDIT_RETENTION_DAYS` | `30`         | MCP 审计日志保留天数（`0–3650`）；落盘于 `SNAPSHOT_DIR/audit/YYYY-MM-DD.jsonl`，`0` 仅写 stdout     |

> Docker Compose 模式下，`.env` 仅参与 `HOST_BIND`、`HOST_PORT`、`VAULT_HOST_PATH`、`ARCHIVE_DIR`、`AUTH_TOKEN`、`SHARE_SECRET`、`AUDIT_RETENTION_DAYS` 七个变量的插值；容器默认启用 `init`、`read_only`、`cap_drop: ALL`、`no-new-privileges` 与 JSON 日志轮转（Linux/NAS 按需在 `docker-compose.yml` 取消注释 `user` 映射宿主机 UID:GID）。修改容器内路径或进程监听配置请直接调整 `docker-compose.yml`。

<details>
<summary><strong>HTTP 路由与只读 API</strong></summary>

| 路径                            | 方法   | 说明                                                                                                                                                     |
| ------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`、`/index.html`、`/assets/*` | `GET`  | 只读 Web 预览器静态资源（笔记导航 `/?note=<path>`，全局图谱 `/?view=graph`）                                                                             |
| `/api/notes`                    | `GET`  | 列出 Vault 笔记元数据（默认排除归档，支持 `includeArchived=1`，附 `archivedCount`、`archiveDir` 与 `shareEnabled`）                                      |
| `/api/share-link?path=...`      | `GET`  | 生成单篇访客分享链接（仅启用 `SHARE_SECRET` 时可用；请勿在网关对该路径免鉴权）                                                                           |
| `/share/<token>`                | `GET`  | 访客单篇只读页（独立 `/share/assets/*` 资源，无侧栏/搜索/双链跳转，附 `noindex` 与 `no-referrer`）                                                       |
| `/share/<token>/note`           | `GET`  | 访客单篇脱敏正文（仅返 `title`、`content`、`etag`，剥离 frontmatter 与路径，支持 `If-None-Match` 304）                                                   |
| `/share/<token>/asset?...`      | `GET`  | 访客图片只读入口（仅放行该篇正文实际引用的图片，其余返 404）                                                                                             |
| `/api/note?path=...`            | `GET`  | 读取单篇笔记内容、Frontmatter、ETag 与 `archived` 标记（直链可读归档，支持 `If-None-Match` 304）                                                         |
| `/api/search?q=...`             | `GET`  | 字面量全文或路径搜索（支持 `mode=content\|path`、`ignoreCase=0`、`includeArchived=1`）                                                                   |
| `/api/tags`                     | `GET`  | 全库标签倒排索引（支持 `includeArchived=1`），带盘上签名缓存                                                                                             |
| `/api/tags?tag=...`             | `GET`  | 按标签展开笔记路径，父标签命中自身与所有 `parent/child` 子标签（支持 `includeArchived=1`）                                                               |
| `/api/asset?path=...`           | `GET`  | 只读读取 vault 内附件（图片扩展名白名单 + 32MB 上限 + etag 协商缓存）                                                                                    |
| `/api/asset?name=...`           | `GET`  | 按文件名全库搜索附件（服务 `![[a.png]]` 嵌入；跳过保留目录与符号链接）                                                                                   |
| `/api/backlinks?path=...`       | `GET`  | 列出指向该笔记的反向链接（双链、嵌入与站内 markdown 相对链接，支持 `includeArchived=1`）                                                                 |
| `/api/graph`                    | `GET`  | 全库关系图谱（支持 `includeArchived=1` 双视图独立 `If-None-Match` 304）                                                                                  |
| `/api/events`                   | `GET`  | SSE 实时变更事件流（`ready` / `change` / `ping`）                                                                                                        |
| `/mcp`、`/mcp/`                 | `POST` | 无状态 Streamable HTTP MCP 端点（配置 `AUTH_TOKEN` 时强制 Bearer 鉴权）                                                                                  |
| `/mcp/upload/<ticket>`          | `PUT`  | 一次性短时图片附件直传端点（由 `assets_upload_url` 签发，路径锁定、写入成功后消费；无需 `Authorization`，但网关未放行时需透传 MCP 配置里的自定义反代头） |
| `/healthz`                      | `GET`  | 免鉴权健康检查（返回状态、版本号、工具数与运行时长）                                                                                                     |

</details>

## 本地开发

要求 Node.js 22.5+：

```bash
npm install

# 终端 1：启动后端服务（默认监听 :3000）
VAULT_PATH=/path/to/your/vault SNAPSHOT_DIR=/tmp/obsidian-snapshots npm run dev

# 终端 2：启动 Vite 前端开发服（带 HMR，自动代理 /api /mcp /healthz /share 到 :3000）
npm run dev:web
```

构建、生产启动与校验命令：

```bash
npm run build          # 编译服务端 dist/ 与前端 dist/web/
VAULT_PATH=/path/to/your/vault SNAPSHOT_DIR=/tmp/obsidian-snapshots npm start

npm run typecheck      # 全量类型检查（tsconfig / tsconfig.build / tsconfig.web）
npm run lint           # ESLint（含 react-hooks 规则）
npm run format:check   # Prettier 格式检查
npm test               # 单元与集成测试（node:test + tsx）
npm run test:e2e       # 构建产物并拉起真实进程跑端到端测试
```

更详细的架构分层、安全模型边界与发版自检清单见 [AGENTS.md](./AGENTS.md)。

## License

[MIT](./LICENSE) © 2026 mrabit
