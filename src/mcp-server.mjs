/**
 * @fileoverview Zero-dependency MCP stdio server + MCP Apps (SEP-1865) UI host
 * for Raccoon Work / Box-Agent.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildDashboardSnapshot } from './collector.mjs';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.dirname(SRC_DIR);
const PANEL_HTML_PATH = path.join(SRC_DIR, 'ui', 'panel.html');
const PLUGIN_JSON_PATH = path.join(PLUGIN_ROOT, 'plugin.json');

export const PANEL_RESOURCE_URI = 'ui://raccoon-usage-monitor/panel.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
]);
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';

function readServerVersion() {
  try {
    const parsed = JSON.parse(fs.readFileSync(PLUGIN_JSON_PATH, 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback to 1.0.0
  }
  return '1.0.0';
}

function formatCompactNumber(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

function fmtCachePct(val) {
  return val === null || val === undefined ? '—' : `${val}%`;
}

function formatSummaryMarkdown(snapshot) {
  const o = snapshot.overview;
  const sess = snapshot.selectedSession;
  const ttfbText = o.lastTtfbMs !== null && o.lastTtfbMs !== undefined ? `${(o.lastTtfbMs / 1000).toFixed(2)}s` : '—';
  const pointsLine =
    o.availablePoints !== null && o.availablePoints !== undefined
      ? ` · 本地缓存余额 ${o.availablePoints} 点`
      : ' · 余额未知';
  const sessPointsText = o.sessionPointsExact || o.sessionPoints > 0
    ? `, ${o.sessionPointsCached ? '上次确认' : o.sessionPointsExact ? '已确认' : '估算'} ${o.sessionPoints} 点算力`
    : ', 会话点数未知';
  const rangePointsText = o.rangePointsKnown ? ` · 区间已追踪 ${o.rangePoints} 点（已确认 ${o.rangeConfirmed} 点）` : '';
  const lines = [
    `## 小浣熊用量监控报告 (${snapshot.range})`,
    `- **当前/最新模型**: \`${o.activeModel}\`${o.modelLabel && o.modelLabel !== o.activeModel ? `（配置名 ${o.modelLabel}）` : ''}`,
    `- **末步生成速率 / TTFT / 耗时**: ${o.lastTokPerSec} tok/s (TTFT ${ttfbText}, 耗时 ${(o.lastDurationMs / 1000).toFixed(2)}s) · 会话均速 ${o.sessionAvgTokPerSec} tok/s`,
    `- **调用拆分**: 主流程 ${o.sessionMainCalls} 次 · ${o.sessionTokens} Token，后台 ${o.sessionBackgroundTokens == null ? '未采集' : o.sessionBackgroundCalls + ' 次 · ' + o.sessionBackgroundTokens + ' Token'}。末轮耗时 ${o.lastTurnMs ? (o.lastTurnMs/1000).toFixed(2)+'s' : '—'}`,
    `- **上下文窗口**: ${formatCompactNumber(o.contextTokens)} / ${formatCompactNumber(o.tokenLimit)} (${o.contextPct}%)${o.compactLimitTokens > 0 ? ` · 压缩红线 ${formatCompactNumber(o.compactLimitTokens)}` : ''}`,
    `- **当前会话 (${sess ? `${sess.title} · ${sess.workspaceName}` : 'N/A'})**: ${formatCompactNumber(o.sessionTokens)} tokens (${o.sessionTurns} 轮 / ${o.sessionTraceCalls || o.sessionSteps} 次调用 / ${o.sessionToolCalls} 次工具, 缓存命中 ${fmtCachePct(o.sessionCacheHitPct)}${sessPointsText})`,
    `- **区间合计 (${snapshot.range})**: ${formatCompactNumber(o.rangeTotalTokens)} tokens · ${o.rangeSessions} 会话 · ${o.rangeSteps} 步 · 缓存命中 ${fmtCachePct(o.cacheHitPct)} (命中 ${formatCompactNumber(o.rangeCachedTokens)} tok)${rangePointsText}${pointsLine}`,
  ];
  if (snapshot.modelRanking?.length) {
    lines.push('', '### 模型消耗排行');
    for (const m of snapshot.modelRanking.slice(0, 8)) {
      const mPts = m.pointsKnown ? `, ${m.pointsExact ? '' : '约'}${m.points} 点` : '';
      lines.push(`- \`${m.model}\`: ${formatCompactNumber(m.totalTokens)} tokens (${m.steps} 步, ${m.avgTokPerSec} tok/s, 缓存 ${fmtCachePct(m.cacheHitPct)}${mPts})`);
    }
  }
  if (snapshot.toolRanking?.length) {
    lines.push('', '### 高频工具 & MCP');
    for (const tl of snapshot.toolRanking.slice(0, 8)) {
      lines.push(`- \`${tl.toolName}\`: ${tl.count} 次 (均耗时 ${tl.avgDurationMs}ms${tl.errorCount ? `, 异常 ${tl.errorCount}` : ''})`);
    }
  }
  return lines.join('\n');
}

export const TOOL_DEFINITIONS = [
  {
    name: 'open_usage_monitor',
    title: 'Open Usage Monitor',
    description:
      'Open the interactive Raccoon Usage Monitor panel showing Box-Agent generation speed (tok/s), TTFT latency, context window breakdown, session history, and compute points usage.',
    inputSchema: {
      type: 'object',
      properties: {
        range: {
          type: 'string',
          enum: ['today', '7d', '30d', 'all'],
          description: 'Time range filter for historical aggregation (default: 7d).',
        },
        sessionId: {
          type: 'string',
          description: 'Optional session UUID or hash to inspect.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: PANEL_RESOURCE_URI,
        visibility: ['model'],
        preferredDisplayMode: 'panel',
      },
      'ui/resourceUri': PANEL_RESOURCE_URI,
    },
  },
  {
    name: 'get_usage_summary',
    title: 'Get Usage Summary',
    description:
      'Get a concise summary of Box-Agent token consumption, generation speed (tok/s), context window occupancy, and compute points usage without opening the UI panel.',
    inputSchema: {
      type: 'object',
      properties: {
        range: {
          type: 'string',
          enum: ['today', '7d', '30d', 'all'],
          description: 'Time range filter (default: 7d).',
        },
        sessionId: {
          type: 'string',
          description: 'Optional session UUID or hash to inspect.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'usage_monitor_refresh',
    title: 'Refresh Usage Monitor Data',
    description: 'Internal app-only refresh endpoint for the Usage Monitor UI panel.',
    inputSchema: {
      type: 'object',
      properties: {
        range: {
          type: 'string',
          enum: ['today', '7d', '30d', 'all'],
        },
        sessionId: {
          type: 'string',
        },
        search: { type: 'string', maxLength: 96 },
        ifRevision: { type: 'string', maxLength: 24 },
        liveTurns: {
          type: 'array',
          items: { type: 'object' },
        },
        sessionPoints: {
          type: 'number',
          description: 'Optional exact session points consumed reported by host billing API.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'get_usage_pill',
    title: 'Get Titlebar Capsule Segments',
    description: 'Compact read-only telemetry segments for the desktop conversation titlebar capsule.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
        },
        runningCount: {
          type: 'number',
        },
        liveTurns: {
          type: 'array',
          items: { type: 'object' },
        },
        sessionPoints: {
          type: 'number',
          description: 'Optional exact session points consumed reported by host billing API.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

export function handleJsonRpcMessage(msg, options = {}) {
  if (!msg || typeof msg !== 'object') return null;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
  if (!hasId) {
    return null;
  }

  const id = msg.id;
  const method = String(msg.method || '');
  const serverVersion = options.serverVersion || readServerVersion();

  if (method === 'initialize') {
    const requested = String(msg.params?.protocolVersion || '').trim();
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: 'raccoon-usage-monitor',
          version: serverVersion,
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: TOOL_DEFINITIONS,
      },
    };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: PANEL_RESOURCE_URI,
            name: 'Usage Monitor Panel',
            description: 'Interactive Raccoon Usage & Speed Monitor dashboard',
            mimeType: MCP_APP_MIME_TYPE,
          },
        ],
      },
    };
  }

  if (method === 'resources/templates/list') {
    return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
  }

  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: [] } };
  }

  if (method === 'resources/read') {
    const uri = String(msg.params?.uri || '').trim();
    if (uri !== PANEL_RESOURCE_URI) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32002, message: `Resource not found: ${uri}` },
      };
    }
    try {
      const html = fs.readFileSync(options.panelHtmlPath || PANEL_HTML_PATH, 'utf8');
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: PANEL_RESOURCE_URI,
              mimeType: MCP_APP_MIME_TYPE,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: `Failed to read panel resource: ${err.message}` },
      };
    }
  }

  if (method === 'tools/call') {
    const toolName = String(msg.params?.name || '').trim();
    const args =
      msg.params?.arguments && typeof msg.params.arguments === 'object'
        ? msg.params.arguments
        : {};

    if (
      toolName !== 'open_usage_monitor' &&
      toolName !== 'get_usage_summary' &&
      toolName !== 'usage_monitor_refresh' &&
      toolName !== 'get_usage_pill'
    ) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    }

    try {
      const fromApp = toolName === 'usage_monitor_refresh' || toolName === 'get_usage_pill';
      const snapshot = buildDashboardSnapshot({
        pillOnly: toolName === 'get_usage_pill',
        includeAnalytics: toolName === 'usage_monitor_refresh',
        search: toolName === 'usage_monitor_refresh' ? args.search : '',
        range: typeof args.range === 'string' ? args.range : '7d',
        sessionId: typeof args.sessionId === 'string' ? args.sessionId : '',
        liveTurns: fromApp && Array.isArray(args.liveTurns) ? args.liveTurns : undefined,
        sessionPoints:
          fromApp && typeof args.sessionPoints === 'number' &&
          Number.isFinite(args.sessionPoints) &&
          args.sessionPoints >= 0
            ? Number(args.sessionPoints)
            : undefined,
        boxAgentHome: options.boxAgentHome,
        raccoonRoot: options.raccoonRoot,
        dataDir: options.dataDir,
      });

      if (toolName === 'get_usage_pill') {
        const o = snapshot.overview;
        const sess = snapshot.selectedSession;
        const lastStep = sess?.steps?.length ? sess.steps[0] : null;
        const runningCount =
          typeof args.runningCount === 'number' && Number.isFinite(args.runningCount)
            ? Math.max(0, Math.floor(args.runningCount))
            : 0;
        const tokSec = Number(o.lastTokPerSec) || 0;
        const speedText =
          tokSec > 0 ? `${tokSec >= 10 ? Math.round(tokSec) : tokSec.toFixed(1)} t/s` : '— t/s';
        const ttfbMs = o.lastTtfbMs !== null && o.lastTtfbMs !== undefined ? Number(o.lastTtfbMs) : 0;
        const durMs = Number(o.lastDurationMs) || 0;
        const latencyDisplayMs = ttfbMs > 0 ? ttfbMs : durMs;
        const latencyText = latencyDisplayMs > 0 ? `${(latencyDisplayMs / 1000).toFixed(1)}s` : '—';
        const pct = Number(o.contextPct) || 0;
        const pctText =
          pct > 0 && pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
        const ctxTone = pct >= 80 ? 'red' : pct >= 60 ? 'amber' : 'green';
        const barDenom = Math.max(1, Number(o.tokenLimit) || Number(o.contextTokens) || 1);
        const ctxBarSegs = (snapshot.contextBreakdown?.segments || [])
          .filter((seg) => seg.key !== 'free')
          .map((seg) => ({
            label: seg.label,
            value: formatCompactNumber(seg.tokens),
            color: seg.color || '#6366f1',
            pct: Number(((seg.tokens / barDenom) * 100).toFixed(2)),
          }));
        const sessLabel = sess ? `${sess.title || sess.workspaceName}` : '当前会话';
        const sourceTag =
          o.traceSource === 'live'
            ? 'Trace 实时'
            : o.traceSource === 'archive'
              ? 'Trace 归档'
              : o.traceSource === 'permanent'
                ? '永久日志'
                : o.traceSource === 'live_memory'
                  ? '内存实时'
                  : o.traceSource === 'sqlite'
                    ? 'SQLite'
                    : '暂无记录';
        const segments = [
          {
            key: 'running',
            text: `${runningCount} 运行中`,
            dot: runningCount > 0 ? 'green' : 'muted',
            tone: runningCount > 0 ? 'green' : 'muted',
            preview: {
              title: '实时运行与会话概览',
              subtitle: sessLabel,
              metrics: [
                {
                  label: '当前状态',
                  value: runningCount > 0 ? `进行中 (${runningCount})` : '空闲',
                  tone: runningCount > 0 ? 'green' : 'muted',
                },
                { label: '当前模型', value: o.activeModel, tone: 'accent' },
                { label: '轮次 / 调用', value: `${o.sessionTurns || 0} 轮 / ${o.sessionTraceCalls || o.sessionSteps || 0} 次` },
                {
                  label: '本会话 / 余额',
                  value: [
                    o.sessionPointsExact ? `${o.sessionPointsCached ? '上次 ' : ''}${o.sessionPoints} 点` : o.sessionPoints > 0 ? `约 ${o.sessionPoints} 点` : '—',
                    o.availablePoints == null ? '余额未知' : `缓存余额 ${o.availablePoints} 点`,
                  ].join(' / '),
                },
                { label: '主流程 Token', value: formatCompactNumber(o.sessionTokens || 0) },
                { label: '数据通道', value: sourceTag, tone: o.traceSource === 'live' ? 'green' : 'muted' },
              ],
              note: '点击打开 4 栏完整监控面板',
            },
          },
          {
            key: 'speed',
            text: speedText,
            tone: tokSec > 0 ? 'green' : 'muted',
            preview: {
              title: ttfbMs > 0 ? '生成速度详情 (已扣 TTFT)' : '生成速度详情',
              subtitle: o.activeModel,
              metrics: [
                { label: ttfbMs > 0 ? '纯生成速度' : '最近一步速度', value: speedText, tone: tokSec > 0 ? 'green' : 'muted' },
                {
                  label: '当前会话均速',
                  value: o.sessionAvgTokPerSec > 0 ? `${o.sessionAvgTokPerSec} t/s` : '—',
                  tone: 'accent',
                },
                {
                  label: '近7天均速',
                  value: o.rangeAvgTokPerSec > 0 ? `${o.rangeAvgTokPerSec} t/s` : '—',
                },
                {
                  label: '最近输出 Token',
                  value: formatCompactNumber(lastStep?.completionTokens || 0),
                },
                {
                  label: '本会话总输出',
                  value: formatCompactNumber(o.sessionCompletionTokens || 0),
                },
                {
                  label: '后台 Token / 调用',
                  value: o.sessionBackgroundTokens == null ? '—' : `${formatCompactNumber(o.sessionBackgroundTokens)} / ${o.sessionBackgroundCalls}次`,
                },
              ],
              note: '点击查看底层调用与工具明细',
            },
          },
          {
            key: 'latency',
            text: latencyText,
            tone: ttfbMs > 5000 ? 'amber' : 'muted',
            preview: {
              title: '延迟与真实缓存命中',
              subtitle: ttfbMs > 0 ? '首字延迟 TTFT / 缓存命中' : '步骤耗时 / 缓存命中',
              metrics: [
                { label: ttfbMs > 0 ? '最近首字 TTFT' : '最近一步耗时', value: latencyText },
                {
                  label: '平均 TTFT / 末步耗时',
                  value: o.avgTtfbMs > 0
                    ? `${(o.avgTtfbMs / 1000).toFixed(1)}s / ${(durMs / 1000).toFixed(1)}s`
                    : durMs > 0
                      ? `${(durMs / 1000).toFixed(1)}s`
                      : '—',
                },
                {
                  label: '会话缓存命中率',
                  value: fmtCachePct(o.sessionCacheHitPct),
                  tone: (o.sessionCacheHitPct || 0) >= 50 ? 'green' : (o.sessionCacheHitPct || 0) >= 20 ? 'amber' : 'muted',
                },
                {
                  label: '近7天缓存命中',
                  value: fmtCachePct(o.cacheHitPct),
                  tone: (o.cacheHitPct || 0) >= 50 ? 'green' : 'muted',
                },
                {
                  label: '缓存命中 Token',
                  value: o.sessionCacheReported ? formatCompactNumber(o.sessionCachedTokens || 0) : '—',
                },
                {
                  label: '工具 / 异常',
                  value: `${o.sessionToolCalls || 0} 次 / ${o.sessionErrorCalls || 0}`,
                  tone: o.sessionErrorCalls > 0 ? 'red' : 'muted',
                },
              ],
              note: o.sessionCacheReported
                ? '点击查看底层调用与缓存明细'
                : '当前数据源未上报缓存字段',
            },
          },
          {
            key: 'context',
            text: pctText,
            ringPct: pct,
            tone: ctxTone,
            preview: {
              title: '上下文窗口构成',
              subtitle:
                o.tokenLimit > 0
                  ? `${formatCompactNumber(o.contextTokens)} / ${formatCompactNumber(o.tokenLimit)} (${pct}%)`
                  : formatCompactNumber(o.contextTokens),
              ...(ctxBarSegs.length
                ? {
                    bar: {
                      totalLabel: `已用 ${formatCompactNumber(o.contextTokens)}${o.compactLimitTokens > 0 ? ` · 压缩红线 ${formatCompactNumber(o.compactLimitTokens)}` : ` (${snapshot.contextBreakdown?.toolSchemaCount || 0} 个工具)`}`,
                      segments: ctxBarSegs,
                    },
                  }
                : {
                    metrics: [{ label: '上下文占用', value: formatCompactNumber(o.contextTokens || 0) }],
                  }),
              note: '点击打开完整面板并切换历史会话',
            },
          },
        ];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: segments.map((s) => s.text).join(' | ') }],
            structuredContent: { segments },
          },
        };
      }

      if (toolName === 'usage_monitor_refresh' && snapshot.revision && args.ifRevision === snapshot.revision) {
        return { jsonrpc:'2.0', id, result:{content:[], structuredContent:{
          unchanged:true, revision:snapshot.revision, generatedAt:snapshot.generatedAt,
        }}};
      }
      const summaryText = formatSummaryMarkdown(snapshot);
      if (toolName === 'get_usage_summary' || toolName === 'open_usage_monitor') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: summaryText }],
            structuredContent: {
              range: snapshot.range,
              ...(toolName === 'open_usage_monitor' ? { markdownReport: summaryText, requestPanelData: true } : {}),
              overview: snapshot.overview,
              modelRanking: snapshot.modelRanking.slice(0, 10),
            },
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: summaryText }],
          structuredContent: {
            ...snapshot,
            markdownReport: summaryText,
          },
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Usage monitor error: ${err.message}` }],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}

export function startStdioServer(options = {}) {
  const serverVersion = readServerVersion();
  let framingMode = 'line';
  let rawBuffer = Buffer.alloc(0);
  let shuttingDown = false;

  const MAX_HEADER_BYTES = 8 * 1024;
  const MAX_BODY_BYTES = 4 * 1024 * 1024;

  function writeResponse(payload, mode) {
    const serialized = JSON.stringify(payload);
    if (mode === 'lsp') {
      const byteLen = Buffer.byteLength(serialized, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${serialized}`);
    } else {
      process.stdout.write(`${serialized}\n`);
    }
  }

  function dispatch(parsed, mode) {
    if (Array.isArray(parsed)) {
      const out = parsed
        .map((item) => handleJsonRpcMessage(item, { ...options, serverVersion }))
        .filter(Boolean);
      if (out.length > 0) writeResponse(out, mode);
      return;
    }
    const res = handleJsonRpcMessage(parsed, { ...options, serverVersion });
    if (res) writeResponse(res, mode);
  }

  function drain() {
    while (rawBuffer.length > 0) {
      const preview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(preview.trimStart())) {
        framingMode = 'lsp';
        const sepIdx = rawBuffer.indexOf('\r\n\r\n');
        const lfIdx = sepIdx < 0 ? rawBuffer.indexOf('\n\n') : -1;
        const headerEnd = sepIdx >= 0 ? sepIdx : lfIdx;
        const sepLen = sepIdx >= 0 ? 4 : 2;
        if (headerEnd < 0) {
          if (rawBuffer.length > MAX_HEADER_BYTES) rawBuffer = Buffer.alloc(0);
          return;
        }
        const headerStr = rawBuffer.subarray(0, headerEnd).toString('utf8');
        const match = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          rawBuffer = rawBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = Number(match[1]);
        if (!Number.isSafeInteger(contentLen) || contentLen < 0 || contentLen > MAX_BODY_BYTES) {
          rawBuffer = Buffer.alloc(0);
          return;
        }
        const totalLen = headerEnd + sepLen + contentLen;
        if (rawBuffer.length < totalLen) return;
        const body = rawBuffer.subarray(headerEnd + sepLen, totalLen).toString('utf8');
        rawBuffer = rawBuffer.subarray(totalLen);
        try {
          dispatch(JSON.parse(body), 'lsp');
        } catch {
          // Ignore malformed JSON frame
        }
        continue;
      }

      const nlIdx = rawBuffer.indexOf(0x0a);
      if (nlIdx < 0) {
        if (rawBuffer.length > MAX_BODY_BYTES) rawBuffer = Buffer.alloc(0);
        return;
      }
      const lineStr = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
      rawBuffer = rawBuffer.subarray(nlIdx + 1);
      if (!lineStr) continue;
      try {
        dispatch(JSON.parse(lineStr), framingMode);
      } catch {
        // Ignore non-JSON lines
      }
    }
  }

  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exit(0);
  }

  process.stdin.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawBuffer = rawBuffer.length === 0 ? buf : Buffer.concat([rawBuffer, buf]);
    drain();
  });
  // On normal EOF Node exits after queued stdout writes have drained. Calling
  // process.exit() here would truncate large dashboard or HTML responses.
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stdin.resume();
}

const isEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntry) {
  startStdioServer();
}
