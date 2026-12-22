# 数据来源与 Dify 账号配置说明

本文说明 Dify 工作流运营台（dify-ops）从哪里拿数据、拉取哪些接口、Dify 控制台账号密码怎么配置。

## 一、数据来源概览

运营台不直接读 Dify 的数据库，而是以**普通控制台账号**调用 Dify Console API（和你在浏览器里登录 Dify 控制台是同一套账号），把应用列表、DSL、运行日志、节点轨迹同步到本地 SQLite（`data/dify-ops.db`），前端所有页面都读本地库。

```
Dify Console API ──(登录 JWT)──▶ src/source.mjs ──▶ src/sync.mjs ──▶ SQLite ──▶ 看板 / 错误 / 预警
```

数据源在 `src/source.mjs` 中抽象，支持三种模式：

1. **真实 Dify**：配置 `DIFY_BASE_URL` + `DIFY_EMAIL` / `DIFY_PASSWORD`（或 `DIFY_TOKEN`）。
2. **本地 mock**：不配 Dify 时默认指向 `http://127.0.0.1:4191`（`mock/dify-mock.mjs`），用于演示。
3. **导出页临时登录**：`/export.html` 输入任意 Dify 账号，仅用于导出 DSL zip，不落库。

## 二、账号密码怎么配置

在项目根目录创建 `.env`（已 `.gitignore` 排除），启动时由 `src/env.mjs` 自动加载；**同名系统环境变量优先于 `.env`**。

产品线通用配置已集中到上级目录 `../dify-shared/platform.env`（dify-ops / dify-reviewer / dify-dashboard 共用），
优先级：`系统环境变量 > 项目 .env > dify-shared/platform.env > 代码默认值`；也可用 `DIFY_SHARED_ENV` 显式指定共享文件。

```ini
# 连接真实 Dify
DIFY_BASE_URL=https://dify.crc.com.cn
DIFY_EMAIL=你的Dify控制台登录邮箱
DIFY_PASSWORD=你的Dify控制台登录密码
# 可选：直接给已有控制台 JWT，免登录（与上面二选一）
# DIFY_TOKEN=
```

说明：

- 账号就是能登录 Dify 网页控制台的账号，需要能看到目标工作空间的应用与日志；没有管理员权限也能用，只要该账号有对应应用的访问权限。
- 密码由运营台在请求 `/console/api/login` 时按 Dify 前端要求做 Base64 后发送（`src/source.mjs:104`），不要自己预先编码。
- 登录成功后 token 从响应 `Set-Cookie: __Host-access_token` 或 JSON 的 `access_token` 获取，缓存 50 分钟；请求遇到 401 会自动重新登录。
- 如果不想在 `.env` 里放密码，可抓取一份浏览器里已登录的 JWT 填 `DIFY_TOKEN`（会过期，需要定期更新）。
- 自签证书 / 内网 https 证书不被信任时，可临时设 `DIFY_INSECURE=1`（跳过 TLS 校验，生产慎用）。

> **当前状态提醒**：仓库里 `.env` 目前只配了飞书告警相关变量，没有 `DIFY_*`，所以服务实际连的是 `http://127.0.0.1:4191`（mock）。如果不启动 mock，启动日志和定时同步会出现 `fetch failed`。要接真实 Dify，把上面的 `DIFY_*` 写进 `.env` 并重启服务即可。

## 三、拉取了哪些 Dify 接口

| 用途 | 接口 | 代码位置 |
|---|---|---|
| 登录换 token | `POST /console/api/login` | `src/source.mjs:100` |
| 应用列表（分页拉全） | `GET /console/api/apps?page=&limit=100` | `src/source.mjs:142` |
| 应用 DSL 图 | `GET /console/api/apps/{id}/workflows/draft`，回退 `/workflows` | `src/source.mjs:155-160` |
| DSL 导出（导出页） | `GET /console/api/apps/{id}/export?include_secret=` | `src/source.mjs:168` |
| workflow 运行日志 | `GET /console/api/apps/{id}/workflow-app-logs?page=&limit=100&detail=true&created_at__after=` | `src/source.mjs:179` |
| 对话应用会话列表 | `GET /console/api/apps/{id}/chat-conversations?page=&limit=&start=&end=` | `src/source.mjs:213` |
| 对话应用消息（一条消息 = 一次运行） | `GET /console/api/apps/{id}/chat-messages?conversation_id=&page=&limit=100` | `src/source.mjs:219` |
| 节点执行轨迹（定位失败节点 / 回填输入输出） | `GET /console/api/apps/{id}/workflow-runs/{runId}/node-executions` | `src/source.mjs:246` |
| 工作空间列表 / 切换 | `GET /console/api/workspaces`、`POST /console/api/workspaces/switch` | `src/source.mjs` |
| 账号信息 / 当前工作空间成员 | `GET /console/api/account/profile`、`GET /console/api/workspaces/current/members` | `src/source.mjs` |
| 知识库列表 / 文档列表 | `GET /console/api/datasets?page=&limit=`、`GET /console/api/datasets/{id}/documents?page=&limit=&keyword=` | `src/source.mjs` |

全部是**只读**接口，不会修改 Dify 里的任何应用或数据（导出页的 export 接口也只是读）。

## 四、同步流程

1. **应用与 DSL**：`src/sync.mjs` 拉应用列表并保存每个应用的 DSL 图，看板2 的节点图、规则建议基于它。
2. **运行日志**：按应用类型分流——workflow 走 `workflow-app-logs`；advanced-chat / chatflow 走 `chat-conversations` + `chat-messages`。时间在入库时统一转成 ISO，耗时转成毫秒，token 优先读 `metadata.usage`。
3. **输入输出回填**：app-logs 不返回输入输出，服务端对失败运行及抽样的运行调用 `node-executions`，取 start 节点输入、end 节点输出写回。
4. **失败节点定位**：新失败运行拉节点轨迹，找到第一个 failed / exception 节点存入 `node_execs`，供错误看板归类。
5. **数据库**：所有数据落 `data/dify-ops.db`（默认路径，可用 `DIFY_OPS_DB` 修改），按运行 id 幂等去重。

## 五、什么时候拉数据

- **手动**：页面点「同步」，或 `POST /api/sync`（可选 `days`、`appIds`）。
- **定时全量**：`SYNC_SCHEDULE` 默认每天 `07:00 / 12:00 / 17:00`（本地时间），回看 `SYNC_DAYS`（默认 2）天；错过时间点在下次启动时补跑。
- **高频预警**：`RISK_CHECK_MIN` 默认每 10 分钟增量拉近 `RISK_SYNC_DAYS`（默认 1）天的运行（不拉 DSL），检测异常并推送 webhook。
- **启动补跑**：空库首次启动会先全量同步一次；失败不阻断启动。

## 六、主要环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `DIFY_BASE_URL` | `http://127.0.0.1:4191` | Dify 地址（真实环境如 `https://dify.crc.com.cn`） |
| `DIFY_EMAIL` / `DIFY_PASSWORD` | — | Dify 控制台账号密码 |
| `DIFY_TOKEN` | — | 已有控制台 JWT，免登录 |
| `DIFY_INSECURE` | — | 设 `1` 跳过 TLS 校验 |
| `DIFY_TIMEOUT_MS` | `30000` | 单次请求超时（毫秒），网络瞬时错误自动重试 3 次 |
| `PORT` | `4190` | 运营台监听端口（仅 127.0.0.1） |
| `DIFY_OPS_DB` | `data/dify-ops.db` | SQLite 路径 |
| `SYNC_SCHEDULE` / `SYNC_DAYS` / `SYNC_MAX_MS` / `SYNC_ENRICH_MAX` | 见 README | 定时同步相关 |
| `RISK_CHECK_MIN` / `RISK_SYNC_DAYS` / `RISK_WINDOW_HOURS` / `RISK_BASELINE_DAYS` | 见 README | 预警检测相关 |
| `TZ` | 跟随系统 | 时区，服务器不在东八区时可设 `Asia/Shanghai` |

## 七、启动命令（Windows / nvm）

```powershell
# 确保 Node >= 22.5（内含 node:sqlite）
$env:Path = "C:\Users\wuheze\AppData\Roaming\nvm\v22.13.0;" + $env:Path
node -v

cd d:\2026claudecode\dify-ops
node --no-warnings src/server.mjs
```

启动日志出现 `dify-ops on http://127.0.0.1:4190  (source: <你的 DIFY_BASE_URL>)` 即命中正确数据源。

> 安全提示：`README.md` 的「场景 B」里有真实账号密码明文，若仓库要公开或共享，请删除并统一改为 `.env` 注入。
