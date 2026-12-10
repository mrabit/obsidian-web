# obsidian-web

Obsidian Vault 的 **MCP Server** + 同端口内置**纯只读 Web 预览器**。

直接读写本地 Vault 中的 Markdown 文件，**不依赖 Obsidian 客户端与 Local REST API 插件**，可跑在无头服务器 / 容器里；Agent 写入或外部改盘时，预览器实时刷新。

## 界面预览

**三栏阅读与右栏局部图谱**

![三栏阅读与局部图谱](docs/screenshots/desktop-preview.png)

**全局关系图谱（多目录着色、标签节点与实时力学设置）**

![全局关系图谱](docs/screenshots/desktop-graph.png)

**移动端响应式抽屉（375px）**

<img src="docs/screenshots/mobile-preview.png" alt="移动端响应式抽屉与局部图谱" width="320" />

## 核心特性

### 只读 Web 预览器

- **三栏布局**：左侧文件树 / 正文搜索 / 标签面板（全库标签 + 选中标签的笔记清单），中间正文 + 折叠式 Frontmatter 属性面板，右侧局部关系图谱 + 大纲 TOC（ScrollSpy 跟随）
- **关系图谱（全局 + 局部）**：Canvas 四叉树力导向渲染（零额外运行时依赖）；顶栏或 `Cmd/Ctrl+G` 切换全屏全局图谱（`/?view=graph` 深链），支持缩放/平移/拖拽节点、双指触控缩放、悬停高亮邻居、按顶层目录自动着色与图例筛选、节点搜索过滤、孤立笔记/标签（记住开关偏好）/未创建双链/方向箭头开关与实时力学调参；右栏内置当前笔记的 1 跳 / 2 跳局部图谱与 `#` 标签关联开关（记住开关偏好），点击邻居节点即可跳转，配合 `/api/graph` ETag 304 随 SSE 平滑增量更新
- **可点击标签**：正文 `#标签` 与 Frontmatter `tags`/`tag` 的值渲染成胶囊，点击在左栏「标签」面板列出含该标签（按 Obsidian 语义同时包含 `parent/child` 子标签）的笔记；地址栏 `/?tag=xxx` 可分享与刷新还原
- **响应式三档断点**：`>1024px` 三栏；`769–1024px` 左栏收窄、右栏默认收起；`≤768px` 左右栏改为抽屉，点遮罩 / `Esc` / 打开笔记自动收起，适配 iOS 刘海与底部横条
- **Obsidian 语法渲染**：支持 `[[双链]]`（短名/路径/别名/`#标题` 锚点/未解析标记）、`![[嵌入]]`（图片按文件名全库解析、笔记转为可点链接）、标准 Markdown 站内相对链接（相对当前笔记目录解析，不再 404）、Callout（含可折叠区块）、GFM 表格与任务列表、代码块语法高亮与一键复制；不支持 `$...$` 数学公式（避免运维脚本里的环境变量被渲染）；HTML 全量经 DOMPurify 消毒
- **Vault 附件直出**：`/api/asset` 只读端点按图片扩展名白名单提供 vault 内附件（含 `![[a.png]]` 式文件名全库搜索与 etag 协商缓存，SVG 带 CSP 沙箱），正文图片不再裂图
- **反向链接**：正文下方列出通过双链、嵌入与站内相对链接指向当前笔记的来源，可点击跳转
- **精准搜索与定位**：支持正文/文件名切换、区分大小写开关、`Cmd/Ctrl+K` 快速切换器；点击搜索命中项可精准定位并高亮对应行（含代码块、表格、Frontmatter 属性、折叠 Callout 自动展开）
- **实时同步与降级**：MCP 写入/删除/移动/还原经 SSE 推送；仅在有在线客户端时按需轮询兜底外部改盘；心跳超时或断连时前端自动降级短轮询，恢复后切回纯推送
- **主题与阅读体验**：默认暗色，支持一键切换浅色主题；原位静默刷新保留当前阅读滚动位置；笔记列表、单篇读取、标签与反链的加载失败都有可见错误态与重试入口，不静默吞错

### MCP Server（安全优先）

- **17 个工具覆盖日常读写与撤销**：列举、分段读取、大纲浏览、ripgrep 全文搜索、标签索引（含子标签展开）、反向链接、精确串替换、行号区间替换、追加、整篇写入、YAML AST frontmatter 增改删、移动、软删除、快照查询/只读预览/清理/还原、回收站预览与还原
- **多层写入守卫**：不提供按标题整节替换；精确替换要求唯一命中；所有写操作先留写前快照（存于 Vault 外）并原子落盘；覆盖已有文件强制 `etag` 乐观锁；整篇覆盖缩小超过 50% 自动拦截；删除进入回收站而非直接销毁
- **MCP 审计日志**：所有工具调用（含参数校验失败、未知工具）及 `/mcp` 鉴权/协议异常同步输出单行 NDJSON 到 stdout 并按北京时间落盘至 `SNAPSHOT_DIR/audit/YYYY-MM-DD.jsonl`（默认保留 30 天、写时自动清理过期文件）；严格白名单摘要，绝不记录笔记正文与认证 Token

## 快速开始

### Docker Compose（推荐）

1. 按需创建 `.env` 配置 MCP 鉴权 Token（留空则不校验 `/mcp` 身份）：

```bash
cp .env.example .env
# 生成随机 Token 写入 AUTH_TOKEN=
python3 -c "import secrets; print(secrets.token_hex(32))"
```

2. 按实际路径调整 `docker-compose.yml` 中的 Vault 挂载与宿主机端口（默认 `:38472 -> :3000`）。Vault 路径也可以用环境变量 `VAULT_HOST_PATH` 覆盖（写在 `.env` 或用命令行传入），然后启动：

```bash
docker compose up -d --build
```

3. 验证服务健康状态：

```bash
curl http://127.0.0.1:38472/healthz
```

启动后访问 `http://127.0.0.1:38472/` 即可使用 Web 只读预览器。

### 本地开发

要求 Node.js 22+：

```bash
npm install

# 终端 1：启动后端服务（默认监听 :3000）
VAULT_PATH=/path/to/your/vault SNAPSHOT_DIR=/tmp/obsidian-snapshots npm run dev

# 终端 2：启动 Vite 前端开发服（带 HMR，自动代理 /api /mcp /healthz 到 :3000）
npm run dev:web
```

生产构建（服务端编译至 `dist/`，前端打包至 `dist/web/`）：

```bash
npm run build
VAULT_PATH=/path/to/your/vault SNAPSHOT_DIR=/tmp/obsidian-snapshots npm start
```

## 环境变量

| 变量                   | 默认值       | 说明                                                                                                  |
| ---------------------- | ------------ | ----------------------------------------------------------------------------------------------------- |
| `VAULT_PATH`           | `/vault`     | Vault 根目录，不存在则启动失败                                                                        |
| `SNAPSHOT_DIR`         | `/snapshots` | 快照与回收站目录，**必须位于 Vault 之外**                                                             |
| `PORT`                 | `3000`       | 服务监听端口                                                                                          |
| `HOST`                 | `0.0.0.0`    | 服务监听地址                                                                                          |
| `AUTH_TOKEN`           | 无           | 设置后 `/mcp` 与 `/mcp/` 必须带 `Authorization: Bearer <token>`；未设则不校验身份                     |
| `AUDIT_RETENTION_DAYS` | `30`         | MCP 审计日志落盘保留天数（`0–3650`）；落盘于 `SNAPSHOT_DIR/audit/YYYY-MM-DD.jsonl`，`0` 仅输出 stdout |

## 路由与接口

| 路径                            | 方法   | 说明                                                                         |
| ------------------------------- | ------ | ---------------------------------------------------------------------------- |
| `/`、`/index.html`、`/assets/*` | `GET`  | 只读 Web 预览器静态资源（笔记导航走 `/?note=<path>`）                        |
| `/api/notes`                    | `GET`  | 列出 Vault 中所有笔记元数据                                                  |
| `/api/note?path=...`            | `GET`  | 读取单篇笔记内容、Frontmatter 与 ETag（支持 `If-None-Match` 返回 `304`）     |
| `/api/search?q=...`             | `GET`  | 字面量全文或路径搜索（支持 `mode=content\|path`、`ignoreCase=0` 区分大小写） |
| `/api/tags`                     | `GET`  | 全库标签倒排索引（tag、篇数、笔记路径），带盘上签名缓存                      |
| `/api/tags?tag=...`             | `GET`  | 按标签展开笔记路径，父标签命中自身与所有 `parent/child` 子标签               |
| `/api/asset?path=...`           | `GET`  | 只读读取 vault 内附件（图片扩展名白名单 + 32MB 上限 + etag 协商缓存）        |
| `/api/asset?name=...`           | `GET`  | 按文件名全库搜索附件（服务 `![[a.png]]` 嵌入；跳过保留目录与符号链接）       |
| `/api/backlinks?path=...`       | `GET`  | 列出指向该笔记的反向链接（双链、嵌入与站内 markdown 相对链接）               |
| `/api/graph`                    | `GET`  | 全库关系图谱（笔记、未创建双链、标签节点与有向边，支持 `If-None-Match` 304） |
| `/api/events`                   | `GET`  | SSE 实时变更事件流（`ready` / `change` / `ping`）                            |
| `/mcp`、`/mcp/`                 | `POST` | 无状态 Streamable HTTP MCP 端点（配置 `AUTH_TOKEN` 时强制 Bearer 鉴权）      |
| `/healthz`                      | `GET`  | 免鉴权健康检查（返回状态、版本号、工具数与运行时长）                         |

> Web 预览路由仅提供只读查询，不暴露任何写入、快照或回收站操作；对外暴露时建议配合反向代理或网关做访问控制。

## MCP 接入配置

支持 `/mcp` 与 `/mcp/` 两种路径：

```json
{
  "mcpServers": {
    "obsidian": {
      "url": "http://127.0.0.1:38472/mcp/",
      "headers": {
        "Authorization": "Bearer <AUTH_TOKEN>"
      }
    }
  }
}
```

### 工具一览（17 个）

| 类型                                    | 工具                                                                                                                                            |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **只读**（`readOnlyHint: true`）        | `notes_list`、`notes_read`、`notes_map`、`notes_search`、`notes_tags`、`notes_backlinks`、`notes_snapshots`（传 `snapshotId` 只读预览快照内容） |
| **可回滚写入**（`readOnlyHint: false`） | `notes_replace`、`notes_replace_lines`、`notes_append`、`notes_frontmatter_set`、`notes_restore`、`notes_trash`                                 |
| **破坏性**（`destructiveHint: true`）   | `notes_write`、`notes_move`、`notes_delete`、`notes_snapshots_prune`                                                                            |

## 开发与校验命令

```bash
npm run typecheck      # 全量类型检查（tsconfig / tsconfig.build / tsconfig.web）
npm run lint           # ESLint（含 react-hooks 规则）
npm run format:check   # Prettier 格式检查
npm test               # 单元与集成测试（node:test + tsx）
npm run test:e2e       # 构建产物并拉起真实进程跑端到端测试
npm run build          # 构建服务端 dist/ 与前端 dist/web/
```

更详细的架构约束、安全模型实现细节与发版自检流程见 [AGENTS.md](./AGENTS.md)。

## License

[MIT](./LICENSE) © 2026 mrabit
