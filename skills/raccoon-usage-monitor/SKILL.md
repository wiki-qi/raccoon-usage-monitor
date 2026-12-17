---
name: raccoon-usage-monitor
description: Inspect Box-Agent generation speed, TTFT latency, context window usage, prompt cache hit rate, historical token consumption, and compute points usage. Use when the user asks about token usage, speed, context usage, compute points, or wants to open the Usage Monitor dashboard.
---

# Raccoon Usage Monitor

Use this plugin's MCP tools to answer questions about local Box-Agent token consumption, generation speed (`tok/s`), context window occupancy, and compute points usage:

- When the user asks to **open the usage monitor**, **view dashboard/charts**, or **inspect session/step details visually**, call `open_usage_monitor` (optional `range`: `"today" | "7d" | "30d" | "all"`, optional `sessionId`).
- When the user asks a **quick factual question** (e.g. "今天用了多少 token？", "当前会话上下文占了多少？", "最近平均生成速度多少？", "消耗了多少点算力？") without asking for a visual panel, call `get_usage_summary` and answer concisely using the returned metrics.

Do not invent token numbers or compute points values; report only values returned by the tools.

Keep main workflow tokens, observed background tokens and child-task totals separate. Distinguish the latest model request from the full turn. Report the cache coverage when available. Only describe session points as confirmed when sessionPointsExact is true. Per-model, per-day and per-turn shares are estimates. Missing telemetry is unknown.
