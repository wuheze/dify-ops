# Dify 工作流运营台

把 Dify 的运行日志收上来做可视化：用量、成本、成功率、耗时，下钻到**单次运行的节点级真实输入输出**，并按字段统计**用户的输入与输出**。

支持**多用户服务器部署**：用户用 Dify 账号（或管理员分配的账号）登录，每个 Dify 账号可在其可见的工作空间之间切换，按工作空间隔离日志数据；管理员可管理用户并给用户绑定各自的 Dify 账号。

> 📄 详细项目介绍（含界面截图）：[docs/项目介绍.md](docs/项目介绍.md)

## 多用户与工作空间

- **登录**：访问 `/` 未登录会跳转 `/login.html`。可直接输入 **Dify 邮箱和密码** 登录（首次自动创建账号，姓名从 Dify 账号读取），也可用管理员在后台创建的账号密码登录；scrypt 哈希存储密码，HttpOnly 会话 Cookie，同 IP 连续失败 10 次锁 5 分钟
- **工作空间切换**：登录后在左侧边栏「工作空间」下拉实时调用 Dify `/console/api/workspaces` 列出当前 Dify 账号可见的工作空间，可直接切换；看板、错误、预警、知识库、同步都针对该工作空间（每个工作空间独立业务库，历史数据沿用 `data/dify-ops.db`，其他工作空间为 `data/workspaces/<工作空间id>.db`，首次切入空库自动同步近 7 天）
- **用户与权限**：管理员可在 `/admin.html` 新建 / 编辑 / 禁用 / 删除用户、重置密码，并可为每个用户指定自己的 Dify 账号（邮箱 / 密码 / 地址；留空则使用系统默认 Dify 账号）
- **首次启动**：自动创建初始管理员（`ADMIN_USER` / `ADMIN_PASSWORD`，默认 `admin` / `admin123`，请尽快修改）；已有管理员自动补上 `.env` 中的默认 Dify 账号
- **定时同步 / 预警**：按 Dify 账号遍历其可见的所有工作空间分别同步；告警通道使用 `.env` 中的 `ALERT_WEBHOOK_*`

## 功能

- **看板1 · 运行概览**：KPI（运行次数 / 成功率 / P95 耗时 / Token 总量）、每日用量图表、最近运行列表（数字分页、按状态过滤、按输入/输出内容全量搜索）。点任意一行打开详情：结果 / 详情 / **追踪** 三个页签，节点级真实输入输出、耗时、token 一目了然
- **错误看板**：汇总全部工作流的失败运行，按「工作流 + 失败节点 + 归一化错误信息」归类，显示次数、近 24 小时、首次/最近出现时间、错误类型和处理建议；可填备注标记已处理，再次出现会自动标为「复发」。同时列出每日失败趋势、各工作流失败率和同步记录
- **失败预警（事前感知）**：默认每 10 分钟增量拉取近期运行（不拉 DSL），用近 N 天基线判断失败异常：
  - 新错误（某应用/节点/错误类型首次出现）、错误突增（近期相对基线）、单应用失败率显著升高
  - 命中后按级别（高/中/低）写入「预警」页，并通过企业微信 / 钉钉 / 飞书群机器人 webhook 主动推送
  - 同一异常只保留一条事件，处理后可标记；再次失败自动复发。全量同步完成后也会立即检测一次
- **定时同步**：服务运行期间每天 07:00 / 12:00 / 17:00（`SYNC_SCHEDULE` 可改）自动拉取**全部**工作流近 `SYNC_DAYS` 天的日志入库，并给新的失败运行拉节点轨迹定位失败节点；错过的定时点（关机 / 睡眠）会在下次启动时补跑
- **看板2 · 输入/输出洞察**：针对单个工作流近 N 天的运行，纯统计 + 规则（不依赖大模型）：
  - 用户在问什么：对文本类输入分词，生成词云 / 词共现关系图，聚成话题，并对比前后半段识别上升 / 新出现的话题
  - 话题质量：按话题统计失败率、未解决回复（"抱歉 / 未找到"）、兜底分支比例、检索相关度、Token、P95
  - 输出分析：输出字段缺失率、类别分布、数值 / 日期范围
  - 结合 DSL：把工作流画成节点图，按耗时 / Token / 失败率 / 执行率着色，标出分支命中率和从未执行的节点
  - 优化建议：知识库缺口、节点超时 / 限流 / 代码报错、瓶颈节点、温度过高、死分支、条件值与实际输入不一致、输出缺字段、高频重复提问等，点建议可定位到话题或节点
  - 节点级指标基于按时间均匀抽样的运行（目标 600 条，每次请求补拉 200 条节点轨迹）
- **两类应用日志**：
  - workflow 工作流 → `workflow-app-logs`
  - advanced-chat / chatflow 对话应用 → `chat-conversations` + `chat-messages`（**一条消息 = 一次运行**，`query` 是用户输入、`inputs` 是额外参数，追踪页展示该会话的消息时间线）
- **输入输出回填**：app-logs 接口不返回输入/输出，服务端自动逐条拉节点执行记录（node-executions）写回；对话消息随同步直接带上完整输入输出
- **网络容错**：对 DNS / 连接 / 超时这类瞬时网络错误自动重试 3 次，VPN 闪断不影响同步
- **工作空间与知识库（看板5）**：查看当前登录人 Dify 账号所在工作空间、成员列表，以及知识库列表（文档数 / 字数 / 关联应用 / 创建人 / 标签），点知识库可看文档列表（索引状态、字数、分段、命中，支持分页和按文档名搜索）
- **DSL 导出页**：`/export.html` 输入 Dify 账号即可把全部应用的 workflow YAML 打包下载为 zip（服务端代登录导出，绕开浏览器跨域限制）

## 跑起来

需要 **Node >= 22.5**（内置 `node:sqlite`）。如果系统默认 node 是 v20，改用 nvm 里的 22 版本。

### 服务器部署（Docker Compose）

```bash
# 1. 准备 .env（管理员初始密码、可选默认告警通道等）
cp docker-compose.yml docker-compose.yml.local   # 或直接编辑
echo "ADMIN_PASSWORD=换成强密码" > .env
# 2. 启动
docker compose up -d --build
# 3. 浏览器打开 http://<服务器IP>:4190 ，用 admin / 你设置的密码登录
#    可直接用 Dify 邮箱密码登录；管理员在「管理后台」创建/管理用户
```

数据持久化在宿主机 `./data`：`platform.db`（用户 / 会话）+ `dify-ops.db`（主工作空间业务库）+ `workspaces/<工作空间id>.db`（其他工作空间业务库）。

### 服务器部署（systemd，不使用 Docker）

```bash
# 把项目放到 /opt/dify-ops，Node 22+ 已安装
cp deploy/dify-ops.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now dify-ops
# 建议前面加 Nginx 反向代理，配置见 deploy/nginx.conf.example
```

### 本地开发 / 演示

**场景 A：本地演示**（不需要真实 Dify，mock 造数据）

```powershell
npm run mock     # 终端 1：本地假 Dify（127.0.0.1:4191）
npm start        # 终端 2：打开 http://127.0.0.1:4190 ，admin / admin123 登录
```

**场景 B：连接真实 Dify**

```powershell
$env:DIFY_BASE_URL = "https://dify.crc.com.cn"
$env:DIFY_EMAIL = "wuheze@crdigital.com.cn"
$env:DIFY_PASSWORD = "15204363538mn"
$env:Path = "C:\Users\wuheze\AppData\Roaming\nvm\v22.13.0;" + $env:Path
node -v          # 确认是 v22
npm start        # 打开 http://127.0.0.1:4190
```

> 建议不要把真实账号写进仓库；`.env` 里的 `DIFY_*` 作为系统默认 Dify 账号，用户可在管理后台绑定自己的 Dify 账号。

### 环境变量

| 变量 | 说明 |
|---|---|
| `HOST` | 监听地址，默认 `0.0.0.0`（服务器部署）；本地只想本机访问可设 `127.0.0.1` |
| `PORT` | 服务端口，默认 `4190` |
| `DIFY_OPS_DATA_DIR` | 数据目录，默认 `./data`（内含 `platform.db`、`dify-ops.db`、`workspaces/*.db`） |
| `DIFY_PLATFORM_DB` | 平台库路径，默认 `<数据目录>/platform.db` |
| `DIFY_OPS_DB` | 主工作空间（历史数据）业务库路径，默认 `<数据目录>/dify-ops.db` |
| `DIFY_WORKSPACE_ID` | 对应 `DIFY_OPS_DB` 的工作空间 id（默认历史主工作空间 `3c4aba69-...`） |
| `ADMIN_USER` / `ADMIN_PASSWORD` | 首次启动自动创建的管理员账号，默认 `admin` / `admin123`（已有管理员后不再生效） |
| `DIFY_BASE_URL` / `DIFY_EMAIL` / `DIFY_PASSWORD` / `DIFY_TOKEN` | 系统默认 Dify 账号（管理员及未单独配置 Dify 账号的用户使用）；也用于校验直接登录的 Dify 邮箱密码 |
| `SYNC_SCHEDULE` | 定时同步时间：`07:00,12:00,17:00` 固定时间点；`hourly` 每小时整点（等同 `every:60m`）；`every:30m` 每 N 分钟；`off` 关闭。默认 `07:00,12:00,17:00` |
| `SYNC_DAYS` | 每次定时同步回看的天数，默认 `2`（按运行 id 去重，不会重复入库） |
| `SYNC_MAX_MS` | 单次同步整体上限（毫秒），到点自动终止并释放“同步中”状态，防远端接口挂起时无限占用 | `1800000`（30 分钟） |
| `SYNC_ENRICH_MAX` | 单次同步最多回填轨迹的失败运行数，余量留给下次定时同步 | `150` |
| `RISK_CHECK_MIN` | 失败预警检测间隔（分钟）；高频增量拉取近期运行并推送告警，设为 `off` 关闭 | `10` |
| `RISK_SYNC_DAYS` | 每次高频检测回看的天数 | `1` |
| `RISK_WINDOW_HOURS` | 异常检测的当前窗口（小时） | `2` |
| `RISK_BASELINE_DAYS` | 计算历史基线的天数 | `7` |
| `RISK_MIN_EVENTS` / `RISK_SPIKE_FACTOR` | 判定“错误突增”的最少次数 / 相对基线的倍数 | `3` / `3` |
| `ALERT_WEBHOOK_URL` | 企业微信 / 钉钉 / 飞书群机器人 webhook 地址；不配则只在页面展示预警 | — |
| `ALERT_WEBHOOK_TYPE` | `wecom` / `dingtalk` / `feishu`，默认按 URL 自动识别 | 自动 |
| `ALERT_WEBHOOK_SECRET` | 飞书机器人开启「签名校验」时必填的 secret；企微/钉钉不需要 | — |
| `ALERT_MIN_LEVEL` | 推送的最低级别：`high` / `mid` / `low` | `mid` |
| `ALERT_COOLDOWN_MIN` | 同一预警再次推送的最小间隔（分钟） | `60` |
| `AMS_TOKEN` | AMS 访问令牌（`accesstoken` / `x-access-token`），供 `tools/ams-errors.mjs` 使用 | — |
| `AMS_BASE` | AMS 接口根地址 | `https://ams.crb.cn/ag` |

> 可在项目根目录建 `.env`（已在 `.gitignore` 中排除），启动时自动加载；系统环境变量优先。
> 产品线通用配置统一放在上级目录 `../dify-shared/platform.env`（Dify 地址 / 账号、告警 webhook、复核模型等），
> 优先级：系统环境变量 > 项目 `.env` > `dify-shared/platform.env` > 代码默认值；也可用 `DIFY_SHARED_ENV` 显式指定共享文件路径。
> 例如接飞书群机器人：
>
> ```ini
> ALERT_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/xxxx
> ALERT_WEBHOOK_TYPE=feishu
> ```
>
> 企业内网私有化域名（如 `open.rwork.crc.com.cn/.../open-apis/bot/v2/hook/...`）也能按路径自动识别为飞书。
| `TZ` | 进程时区，服务器不在东八区时可设 `TZ=Asia/Shanghai` |

### 用法

1. 左侧点「管理」勾选要看的工作流（只勾需要的，同步更快）
2. 点「同步」，后台拉取日志，前端自动轮询直到完成
3. 点应用进入看板：看板1 看运行，看板2 看输入/输出洞察和优化建议
4. 深链：`?app=<应用id>&run=<运行id>` 直接打开某次运行的详情

### AMS 失败任务批量查错

把任务列表接口的返回（或一堆 id）交给 `tools/ams-errors.mjs`，批量请求 `POST /ag/aiApi/busi/taskStage/list`，解析每个阶段的 Java 异常栈，提取「阶段 + 耗时 + 根因 + 首个业务栈帧」，再按根因归类计数。

```bash
# 令牌写在 .env：AMS_TOKEN=<浏览器请求头里的 x-access-token>
node tools/ams-errors.mjs failures.json            # 打印汇总
node tools/ams-errors.mjs failures.json --out data/ams-errors.json   # 另存完整明细（含原始栈）
node tools/ams-errors.mjs --ids 2132449971602972672,2132436203405828096
```

输入支持四种结构：列表接口原始返回（`result.records`）、`records` 数组、含 `id` 的任务数组、id 数组；`--json` 把完整明细打到 stdout。可选参数：`--base`（默认 `https://ams.crb.cn/ag`）、`--tenant`、`--concurrency`（默认 4）、`--timeout`（毫秒）。

## 结构

| 路径 | 作用 |
|---|---|
| `src/server.mjs` | HTTP 服务 + API：登录鉴权、工作空间上下文、管理后台接口、业务接口 |
| `src/platform.mjs` | 平台库：用户（scrypt 密码 + 各自 Dify 账号）、登录会话 |
| `src/store.mjs` | 单工作空间业务库（`openStore(dbPath)`），含洞察所需的运行 / 节点查询 |
| `src/insights.mjs` | 看板2 洞察：分词、话题聚类、输出质量、DSL 解析与规则建议 |
| `src/scheduler.mjs` | 定时同步（每天固定时间点触发，启动时补跑错过的一次） |
| `src/errors.mjs` | 错误看板：失败运行归类、错误类型与处理建议 |
| `src/alerts.mjs` | 失败预警（按产品线实例化）：基线异常检测、风险事件去重、IM webhook 推送 |
| `src/sync.mjs` | 从 Dify 拉日志并落库（workflow + chatflow 双通道） |
| `src/source.mjs` | 数据源抽象（真实 Dify / mock），带网络重试 |
| `web/login.html` | 登录页 |
| `web/admin.html` | 管理后台：用户管理（Dify 账号 / 登录密码 / 角色） |
| `web/` | 前端：纯 HTML + CSS + 原生 JS，无构建 |
| `mock/dify-mock.mjs` | 本地假 Dify 服务，用于演示与测试；各接口返回结构与真实 Dify Console API 一致（UUID、Unix 秒时间戳、秒级耗时、分页字段、节点 outputs 形态） |
| `tools/ams-errors.mjs` | AMS 失败任务批量查错：按任务 id 拉阶段异常栈，解析根因并按类归类 |
| `Dockerfile` / `docker-compose.yml` | 容器化部署 |
| `deploy/dify-ops.service` / `deploy/nginx.conf.example` | systemd 与 Nginx 反向代理示例 |

## 数据说明

`data/` 下的 SQLite 文件是运行时产物（含真实日志内容），已在 `.gitignore` 中排除，仓库里不含任何真实运行数据。
