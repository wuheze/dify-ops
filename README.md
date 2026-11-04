# Dify 工作流运营台

把 Dify 的运行日志收上来做可视化：用量、成本、成功率、耗时，下钻到**单次运行的节点级真实输入输出**，并按字段统计**用户的输入与输出**。

## 功能

- **看板1 · 运行概览**：KPI（运行次数 / 成功率 / P95 耗时 / Token 总量）、每日用量图表、最近运行列表（分页、按状态过滤）。点任意一行打开详情：结果 / 详情 / **追踪** 三个页签，节点级真实输入输出、耗时、token 一目了然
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

## 跑起来

需要 **Node >= 22.5**（内置 `node:sqlite`）。如果系统默认 node 是 v20，改用 nvm 里的 22 版本。

**场景 A：本地演示**（不需要真实 Dify，mock 造数据）

```powershell
npm run mock     # 终端 1：本地假 Dify（127.0.0.1:4191）
npm start        # 终端 2：打开 http://127.0.0.1:4190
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

> 个人项目，凭据直接写在上面了。如果仓库设为公开，建议改用 `DIFY_TOKEN`（已有控制台 JWT）或环境变量注入。

### 环境变量

| 变量 | 说明 |
|---|---|
| `DIFY_BASE_URL` | Dify 地址，默认 `http://127.0.0.1:4191`（本地 mock） |
| `DIFY_EMAIL` / `DIFY_PASSWORD` | 控制台登录（密码按 Dify 要求 base64 传输） |
| `DIFY_TOKEN` | 也可直接给已有控制台 JWT，免登录 |
| `PORT` | 服务端口，默认 `4190` |
| `DIFY_OPS_DB` | SQLite 路径，默认 `data/dify-ops.db` |

### 用法

1. 左侧点「管理」勾选要看的工作流（只勾需要的，同步更快）
2. 点「同步」，后台拉取日志，前端自动轮询直到完成
3. 点应用进入看板：看板1 看运行，看板2 看输入/输出洞察和优化建议
4. 深链：`?app=<应用id>&run=<运行id>` 直接打开某次运行的详情

## 结构

| 路径 | 作用 |
|---|---|
| `src/server.mjs` | 本地 HTTP 服务 + API（enrich / insights / runs / nodes） |
| `src/store.mjs` | SQLite 读写（node:sqlite），含洞察所需的运行 / 节点查询 |
| `src/insights.mjs` | 看板2 洞察：分词、话题聚类、输出质量、DSL 解析与规则建议 |
| `src/sync.mjs` | 从 Dify 拉日志并落库（workflow + chatflow 双通道） |
| `src/source.mjs` | 数据源抽象（真实 Dify / mock），带网络重试 |
| `web/` | 前端：纯 HTML + CSS + 原生 JS，无构建 |
| `mock/dify-mock.mjs` | 本地假 Dify 服务，用于演示与测试；各接口返回结构与真实 Dify Console API 一致（UUID、Unix 秒时间戳、秒级耗时、分页字段、节点 outputs 形态） |

## 数据说明

`data/` 下的 SQLite 文件是运行时产物（含真实日志内容），已在 `.gitignore` 中排除，仓库里不含任何真实运行数据。
