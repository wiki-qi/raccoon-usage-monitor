# Raccoon Usage Monitor (Agent Plugins 1.0 + MCP Apps)

面向 **商汤小浣熊桌面端（`office-desktop` / Box-Agent）** 的零外部依赖标准插件，遵循 **Agent Plugins 1.0**（`plugin.json` + `mcp.json` + `skills/`）与 **MCP Apps（SEP-1865）** 协议。

## 核心能力（v1.6.3）

- **纯算力点数 + Token 统计**：移除所有货币费用/单价概念，统一记录当前会话消耗点数、账户算力余额、`Model / Workspace / Session` 维度点数及每轮加权分摊估算。
- **6 源本地只读遥测融合**：
  1. 桌面端 SQLite（`local-chat.sqlite3`）：会话元信息、模型绑定、`acpSessionId` 映射与历史轮次；
  2. Box-Agent Trace 日志 + 本地离线归档（`~/.box-agent/log/sessions/*.jsonl` -> `trace-archive.json`）：精确 TTFT、纯生成速度（扣 TTFT）、Prompt 缓存命中率、请求体与角色字符拆解；
  3. 永久会话日志（`~/.box-agent/sessions/*/session.jsonl`）：跨日历史步骤、工具调用与压缩事件；
  4. Chromium Local Storage（`Local Storage/leveldb/*.log` + `points-ledger.json`）：账户算力余额、`enterprise_topup_points`、以及宿主计费接口透传的精确会话扣点（`exactBySession`）；
  5. 运行日志（`~/.box-agent/logs/box-agent.log`）：请求指纹与路由决策；
  6. 路由与记忆环境（`default-session-model-binding.json` + `memory-v2.sqlite`）：路由池模型与记忆经验状态。
- **4 段标题栏胶囊 + 4-Tab MCP Apps 仪表盘**：
  - 标题栏 4 段胶囊（`运行状态` / `输出速度` / `TTFT 延迟` / `上下文环形占比`）各自独立悬停预览卡片；
  - 点击胶囊展开 4-Tab 交互面板（**实时监控 / 用量统计 / 调用明细 / 控制中心**），支持 `today / 7d / 30d / all` 区间聚合、按轮/底层调用/工具/总汇总检索、Markdown 与 CSV 导出。
- **严格隐私与零外链 CSP**：面板完全单文件离线自包含，零 `http(s)://` 外链，采集结果、归档与报告均不导出任何原始用户提问或模型回复正文。

## 目录结构

```text
raccoon-usage-monitor/
├── plugin.json                              # Agent Plugins 1.0 清单（含 conversationHeader 声明）
├── mcp.json                                 # 本地 stdio MCP 服务声明
├── skills/raccoon-usage-monitor/SKILL.md    # 模型触发路由技能
├── src/
│   ├── sources.mjs                          # 6 源只读读取、Trace 归档与点数账本
│   ├── collector.mjs                        # 多源融合、会话隔离、区间排行与上下文拆解
│   ├── mcp-server.mjs                       # 零依赖 MCP stdio 服务 + ui:// 资源托管
│   └── ui/panel.html                        # 自包含单文件 MCP Apps 仪表盘
└── tests/
    └── smoke.test.mjs                       # 采集器与 MCP stdio 端到端回归测试
```

## 测试与安装

1. **运行单元测试与 MCP stdio 冒烟测试**（需要 Node.js >= 22，使用内置 `node:sqlite`）：
   ```bash
   node --test tests/smoke.test.mjs
   ```
2. **使用桌面端内置运行时校验标准插件包**（可选）：
   ```bash
   <box-agent-runtime>/bin/box-agent-acp --inspect-standard-plugin <path/to/raccoon-usage-monitor> --with-diagnostics
   ```
3. **在客户端启用**：
   - 将仓库目录（或打包产物）在 **小浣熊桌面端 → 设置 → 插件** 中安装并启用。
   - **宿主配合说明**：标题栏多段胶囊、点击直连浮窗及精确会话积分对齐（`sessionPoints` / `liveTurns`）需配合支持扩展 `extensions["com.raccoon"].conversationHeader` 的桌面端版本使用。
