# Dify 工作流运营台（原型）

把 Dify 的运行日志收上来，做用量 / 成本 / 质量的可视化，并能下钻到**单个 run 的单个结点**：看到它真实的输入、输出、token 消耗，以及它在流程里做了什么。

## 跑起来

```powershell
npm run mock     # 起一个本地假的 Dify，造数据
npm start        # 打开 http://127.0.0.1:4190
```

需要 Node >= 22.5（内置 node:sqlite）。

## 结构

| 路径 | 作用 |
|---|---|
| `src/server.mjs` | 本地 HTTP 服务 + API |
| `src/store.mjs` | SQLite 读写（node:sqlite） |
| `src/sync.mjs` | 从 Dify 拉日志并落库 |
| `src/source.mjs` | 数据源抽象（真实 Dify / mock） |
| `web/` | 前端：纯 HTML + CSS + 原生 JS，无构建 |
| `mock/dify-mock.mjs` | 本地假 Dify 服务，用于演示与测试 |

## 设计

前端经 Hallmark + Impeccable 做了一轮无障碍与设计系统整改：

- 全部颜色收进 `:root` token，无散落字面量
- `:focus-visible` 焦点环、`:active`、禁用三通道
- 间距统一 4px 栅格
- `sloplint` 检测：0 FAIL / 0 REFLEX / 0 WARN

## 数据说明

`data/` 下的 SQLite 文件是运行时产物，已在 `.gitignore` 中排除，仓库里不含任何真实日志。

