# 小浣熊用量监控 · 1.7.0

面向支持标准插件的商汤小浣熊桌面客户端。插件通过本地 Node.js 运行 MCP stdio 服务，提供标题栏胶囊与四个 MCP Apps 页面。无需安装 npm 依赖。

## 安装与升级

1. 使用带有内置 `node:sqlite` 的 Node.js，建议使用 Node 24 或更新版本。确认桌面进程能找到 `node`。
2. 将发布包解压到独立目录，在支持插件的客户端中安装包含 `plugin.json` 的目录，启用后打开本地会话。仓库目录也可以直接用于开发。
3. 打开标题栏胶囊，在「控制中心」检查数据源和校准会话数。宿主需支持 `extensions["com.raccoon"].conversationHeader`、MCP Apps、`liveTurns` 和 `sessionPoints` 才能提供全部实时数据。
4. 升级时沿用插件数据目录。新版本写入 `trace-archive-v2.json`，只读回查旧归档中能匹配当前主库或永久日志的条目。保留原有 `trace-archive.json` 和 `points-ledger.json`，不要随发布包分发。

## 四个页面

| 页面 | 使用方式 |
|---|---|
| 实时监控 | 对照主流程和后台消耗，查看最近一轮的模型、工具与其他耗时。查看缓存覆盖、压缩余量、请求体预算和图片淘汰。 |
| 用量统计 | 切换今天、近 7 天、近 30 天、全部。最近 14 个活跃日可切换 Token、缓存和估算点数。模型、工作区、会话和工具排行随区间更新。下方是按本地小时统计的响应分布、固定 84 天日历、文件版本和技能激活。 |
| 调用明细 | 展开轮次查看耗时和缓存下降线索。存在子任务时可点击进入子会话。工具页展示返回量和状态，总汇总提供文件与技能明细。支持表格和 Markdown 导出。 |
| 控制中心 | 搜索会话标题、工作区、提问摘要和文件名，最多返回 30 个匹配。查看账本、数据源和报告。匿名 PNG 仅含统计数字、日期与范围，复制和下载取决于客户端沙箱权限。 |

## 如何解读指标

- 主流程 Token 优先使用永久日志，其次使用 Trace 主调用，最后使用 SQLite 的消息末次用量快照。后台按观测到的标题生成、辅助、记忆等调用单列。缺失 Trace 无法还原历史后台消耗。子任务按 child_session_id 汇总，父任务回传值不会再次加入全局用量。
- 整轮耗时优先取 turn.end，依次回退到桌面消息时长、永久日志边界和已知步骤跨度。重叠工具合并计时。模型等待时间从请求开始计算，与用户在屏幕上看到正文的时间可能有差异。
- 只对上报缓存的输入计算命中率。相邻步骤下降至少 15 个百分点时标出同时发生的变化，提示仅供排查。只有日志记录的压缩事件才标记压缩。上下文分类按字符权重估算。
- 按模型计算首内容延迟中位数和最近秩法 P95。图中每格表示选定区间内同一本地小时的中位数。两秒和五秒是展示阈值，样本只代表本机。取消与其他异常分别统计。
- 宿主会话积分优先于余额差值。零点与未知分开显示。跨区间会话、分模型和每日积分按 Token 占比分摊，轮次按未缓存输入和加权输出估算。真实逐笔结算请以账单为准。
- 统计按工具调用 ID 去重，区间工具明细以有结果的记录为主。没有完整记录时，各项覆盖范围可能不同。文件统计使用产物 ID 或文件哈希，再按版本去重。技能按调用 ID 合并多次进度快照。

## 数据与权限

默认读取普通版的以下位置。桌面正式版和开发版如果共用这两个目录，统计会包含双方的活动。

| 数据 | 默认路径 |
|---|---|
| 聊天主库 | ~/Library/Application Support/office-raccoon/local-chat.sqlite3 |
| 模型 Trace | ~/.box-agent/log/sessions/*.jsonl |
| 永久日志 | ~/.box-agent/sessions/*/session.jsonl |
| 积分余额 | ~/Library/Application Support/office-raccoon/Local Storage/leveldb/*.log |
| 运行日志 | ~/Library/Application Support/office-raccoon/logs/box-agent-stderr.log，找不到时回退到 ~/.box-agent/logs/box-agent.log |
| 模型与记忆 | 桌面数据目录下的 default-session-model-binding.json 和 memory/memory-v2.sqlite |

可通过 BOX_AGENT_HOME 和 RACCOON_DATA_DIR 指定其他测试目录。插件只读客户端源文件，仅在 USAGE_MONITOR_DATA_DIR 保存归档和积分账本。插件本身不发起网络请求，宿主可独立请求会话计费接口。

本地面板可显示提问摘要、工作区、会话标题和文件名。面向模型的打开工具与摘要工具返回汇总，不传整份历史明细，不接受校准点数。Markdown 和 CSV 可能含会话、模型和工具标识，分享前请检查内容。

## 验证

```bash
node --test tests/*.mjs
box-agent-acp --inspect-standard-plugin "$PWD" --with-diagnostics
```

测试包含隔离样例、MCP stdio、归档回退、会话隔离、并行计时、工具去重和跨天统计。若本机存在普通版数据，测试也会只读检查实际快照。发布目录包含 plugin.json、mcp.json、skills、src 和 README.md。
