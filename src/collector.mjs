/**
 * @fileoverview Unified 6-source read-only telemetry collector & aggregator
 * for Office Raccoon Desktop & Box-Agent.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  extractTextPreview,
  hasSqliteSupport,
  loadTracesAndSyncArchive,
  readBoxAgentLog,
  readEnvironmentSources,
  readLocalChatDb,
  readLocalStoragePoints,
  resolveTelemetryRoots,
} from './sources.mjs';

import { decorateTurns, sessionInsights, rangeInsights } from './insights.mjs';

import { fileSignature, signature, scanJsonl, remember, saveIndex, readPreviews } from './telemetry-cache.mjs';

const parsedFileCache = new Map();
const promptOffsets = new WeakMap();

export function resolveBoxAgentHome(env = process.env) {
  const explicit = String(env?.BOX_AGENT_HOME || '').trim();
  if (explicit) return path.resolve(explicit);
  return resolveTelemetryRoots({ env }).boxAgentHome;
}

function approxTokensFromChars(chars) {
  const n = Number(chars) || 0;
  return n > 0 ? Math.max(1, Math.round(n / 3.5)) : 0;
}

function safeBaseName(cwd) {
  const clean = String(cwd || '').trim();
  if (!clean) return 'Unknown Workspace';
  const base = path.basename(clean);
  return base || clean;
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function measureContentLength(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string') total += part.text.length;
      else if (typeof part.content === 'string') total += part.content.length;
      else {
        try {
          total += JSON.stringify(part).length;
        } catch {
          total += 0;
        }
      }
    }
    return total;
  }
  if (content && typeof content === 'object') {
    try {
      return JSON.stringify(content).length;
    } catch {
      return 0;
    }
  }
  return 0;
}

function extractUsageNumbers(usage = {}) {
  const promptTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  const totalTokens =
    Number(usage.total_tokens ?? promptTokens + completionTokens) || promptTokens + completionTokens;

  const rawCached =
    usage.prompt_tokens_details?.cached_tokens ??
    usage.cache_read_input_tokens ??
    usage.cached_tokens;
  const numericCached =
    rawCached !== undefined && rawCached !== null && rawCached !== '' ? Number(rawCached) : NaN;
  const cacheReported = Number.isFinite(numericCached) && numericCached >= 0;
  const cachedTokens = cacheReported ? Math.round(numericCached) : 0;

  const reasoningTokens =
    Number(
      usage.completion_tokens_details?.reasoning_tokens ??
        usage.reasoning_tokens ??
        0,
    ) || 0;

  return { promptTokens, completionTokens, totalTokens, cachedTokens, cacheReported, reasoningTokens };
}

function incrementCount(map, name, delta = 1) {
  if (!name) return;
  map.set(name, (map.get(name) || 0) + delta);
}

function topCountList(map, limit = 12) {
  return Array.from(map.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit);
}

function calcCacheHitPct(cachedTokens, reportedPromptTokens, cacheReported) {
  if (!cacheReported) return null;
  if (reportedPromptTokens <= 0) return cachedTokens > 0 ? 100 : null;
  return Number(Math.min(100, Math.max(0, (cachedTokens / reportedPromptTokens) * 100)).toFixed(1));
}

function toPublicStep(s) {
  return {
    turn: s.turn,
    turnId: s.turnId,
    turnDuration: s.turnDuration,
    sqliteDuration: s.sqliteDuration,
    schemaChanged: s.schemaChanged,
    aggregate: s.aggregate,
    budget: s.budget,
    step: s.step,
    modelRound: s.modelRound,
    timestamp: s.timestamp,
    provider: s.provider,
    model: s.model,
    tokenLimit: s.tokenLimit,
    promptTokens: s.promptTokens,
    completionTokens: s.completionTokens,
    totalTokens: s.totalTokens,
    cachedTokens: s.cachedTokens,
    cacheReported: s.cacheReported,
    cacheHitPct: s.cacheHitPct,
    reasoningTokens: s.reasoningTokens,
    contextTokens: s.contextTokens,
    contextDelta: s.contextDelta,
    isCompaction: s.isCompaction,
    inputTokens: s.inputTokens,
    outputTokens: s.outputTokens,
    contextPct: s.contextPct,
    ttfbMs: s.ttfbMs ?? null,
    durationMs: s.durationMs,
    tokPerSec: s.tokPerSec,
    overallTokPerSec: s.overallTokPerSec ?? s.tokPerSec,
    callKind: s.callKind || 'main',
    callKindLabel: s.callKindLabel || '',
    finishReason: s.finishReason || '',
    isError: Boolean(s.isError),
    tools: s.tools,
    mcpTools: s.mcpTools,
    promptPreview: s.promptPreview,
    toolSchemaCount: s.toolSchemaCount,
    historyTurns: s.historyTurns,
  };
}

function allocateSessionPoints({ points, pointsExact, turnsList }) {
  // Unknown totals leave the rollup's null estimates intact. A confirmed 0 is data.
  if (!turnsList.length || (!pointsExact && !(points > 0))) return;
  const weights = turnsList.map((t) =>
    Math.max(1, (t.promptTokens - (t.cachedTokens || 0)) + (t.completionTokens || 0) * 4),
  );
  const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
  // Match the precision of sessionPoints. Round cumulative shares so the sum is preserved.
  let cumulativeWeight = 0;
  let assigned = 0;
  const total = Math.round(points * 100);
  for (let i = 0; i < turnsList.length; i += 1) {
    cumulativeWeight += weights[i];
    const share = Math.round((cumulativeWeight / weightSum) * total);
    turnsList[i].pointsEst = (share - assigned) / 100;
    turnsList[i].pointsAllocated = true;
    assigned = share;
  }
}

function buildSessionRollups(steps, turnPrompts = {}, defaultTitle = '') {
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let cachedTokens = 0;
  let reportedCachePromptTokens = 0;
  let cacheReported = false;
  let reasoningTokens = 0;
  let speedTokens = 0;
  let speedMs = 0;
  let slowestStepMs = 0;
  let ttfbSumMs = 0;
  let ttfbCount = 0;
  const modelSet = new Set();

  const turnGroupsMap = new Map();
  const modelMap = new Map();

  for (const s of steps) {
    promptTokens += s.promptTokens;
    completionTokens += s.completionTokens;
    totalTokens += s.totalTokens;
    cachedTokens += s.cachedTokens;
    if (s.cacheReported) {
      cacheReported = true;
      reportedCachePromptTokens += s.promptTokens;
    }
    reasoningTokens += s.reasoningTokens;
    if (s.durationMs > slowestStepMs) slowestStepMs = s.durationMs;
    if (typeof s.ttfbMs === 'number' && s.ttfbMs >= 0) {
      ttfbSumMs += s.ttfbMs;
      ttfbCount += 1;
    }
    const genDurationMs = generationMs(s);
    if (genDurationMs > 0 && s.completionTokens > 0) {
      speedTokens += s.completionTokens;
      speedMs += genDurationMs;
    }
    if (s.model && s.model !== 'unknown') modelSet.add(s.model);

    const tKey = s.turn;
    let tg = turnGroupsMap.get(tKey);
    if (!tg) {
      tg = {
        turn: tKey,
        promptPreview: s.promptPreview || turnPrompts[tKey] || '',
        rawSteps: [],
        startTimestamp: s.timestamp,
        timestamp: s.timestamp,
        durationSumMs: 0,
        ttfbFirstMs: null,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        reportedCachePromptTokens: 0,
        cacheReported: false,
        speedTokens: 0,
        speedMs: 0,
        models: new Set(),
        toolsMap: new Map(),
        mcpToolsSet: new Set(),
      };
      turnGroupsMap.set(tKey, tg);
    }
    tg.rawSteps.push(s);
    if (s.timestamp > 0 && (!tg.startTimestamp || s.timestamp < tg.startTimestamp)) {
      tg.startTimestamp = s.timestamp;
    }
    if (s.timestamp > tg.timestamp) tg.timestamp = s.timestamp;
    if (s.durationMs > 0) tg.durationSumMs += s.durationMs;
    if (tg.ttfbFirstMs === null && typeof s.ttfbMs === 'number' && s.ttfbMs >= 0) {
      tg.ttfbFirstMs = s.ttfbMs;
    }
    tg.promptTokens += s.promptTokens;
    tg.completionTokens += s.completionTokens;
    tg.totalTokens += s.totalTokens;
    tg.cachedTokens += s.cachedTokens;
    if (s.cacheReported) {
      tg.cacheReported = true;
      tg.reportedCachePromptTokens += s.promptTokens;
    }
    if (genDurationMs > 0 && s.completionTokens > 0) {
      tg.speedTokens += s.completionTokens;
      tg.speedMs += genDurationMs;
    }
    if (s.model && s.model !== 'unknown') tg.models.add(s.model);
    for (const tl of s.tools || []) {
      incrementCount(tg.toolsMap, tl, 1);
      if (tl.startsWith('mcp__')) tg.mcpToolsSet.add(tl);
    }

    const mKey = s.model || 'unknown';
    let mRow = modelMap.get(mKey);
    if (!mRow) {
      mRow = {
        model: mKey,
        turns: new Set(),
        steps: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        reportedCachePromptTokens: 0,
        cacheReported: false,
        speedTokens: 0,
        speedMs: 0,
        peakTokPerSec: 0,
        durationMs: 0,
        toolsMap: new Map(),
      };
      modelMap.set(mKey, mRow);
    }
    mRow.turns.add(s.turn);
    mRow.steps += 1;
    mRow.promptTokens += s.promptTokens;
    mRow.completionTokens += s.completionTokens;
    mRow.totalTokens += s.totalTokens;
    mRow.cachedTokens += s.cachedTokens;
    if (s.cacheReported) {
      mRow.cacheReported = true;
      mRow.reportedCachePromptTokens += s.promptTokens;
    }
    if (s.durationMs > 0) mRow.durationMs += s.durationMs;
    if (genDurationMs > 0 && s.completionTokens > 0) {
      mRow.speedTokens += s.completionTokens;
      mRow.speedMs += genDurationMs;
    }
    if ((s.tokPerSec || 0) > mRow.peakTokPerSec) mRow.peakTokPerSec = s.tokPerSec;
    for (const tl of s.tools || []) incrementCount(mRow.toolsMap, tl, 1);
  }

  let prevTurnEndContext = 0;
  const turnsList = [];
  for (const tg of turnGroupsMap.values()) {
    const firstStep = tg.rawSteps[0];
    const lastStep = tg.rawSteps[tg.rawSteps.length - 1];
    const startContextTokens = firstStep?.contextTokens || 0;
    const endContextTokens = lastStep?.contextTokens || 0;
    const contextDelta =
      prevTurnEndContext > 0 ? endContextTokens - prevTurnEndContext : endContextTokens;
    const isCompaction = tg.rawSteps.some((st) => st.isCompaction);
    prevTurnEndContext = endContextTokens;

    const spanMs =
      tg.timestamp > tg.startTimestamp && tg.startTimestamp > 0
        ? tg.timestamp - tg.startTimestamp
        : 0;
    const durationMs = tg.durationSumMs > 0 ? tg.durationSumMs : spanMs;
    const avgTokPerSec =
      tg.speedMs > 0 && tg.speedTokens > 0
        ? Number((tg.speedTokens / (tg.speedMs / 1000)).toFixed(1))
        : 0;

    turnsList.push({
      turn: tg.turn,
      promptPreview: tg.promptPreview || defaultTitle || `Turn #${tg.turn}`,
      stepCount: tg.rawSteps.length,
      startTimestamp: tg.startTimestamp,
      timestamp: tg.timestamp,
      durationMs,
      ttfbMs: tg.ttfbFirstMs,
      startContextTokens,
      endContextTokens,
      contextDelta,
      isCompaction,
      promptTokens: tg.promptTokens,
      completionTokens: tg.completionTokens,
      totalTokens: tg.totalTokens,
      cachedTokens: tg.cachedTokens,
      cacheReported: tg.cacheReported,
      cacheHitPct: calcCacheHitPct(tg.cachedTokens, tg.reportedCachePromptTokens, tg.cacheReported),
      avgTokPerSec,
      pointsEst: null,
      pointsAllocated: false,
      models: Array.from(tg.models),
      topTools: topCountList(tg.toolsMap, 6),
      mcpTools: Array.from(tg.mcpToolsSet),
      steps: tg.rawSteps.map(toPublicStep),
    });
  }

  const modelBreakdown = Array.from(modelMap.values())
    .map((m) => ({
      model: m.model,
      turns: m.turns.size,
      steps: m.steps,
      promptTokens: m.promptTokens,
      completionTokens: m.completionTokens,
      totalTokens: m.totalTokens,
      cachedTokens: m.cachedTokens,
      cacheReported: m.cacheReported,
      cacheHitPct: calcCacheHitPct(m.cachedTokens, m.reportedCachePromptTokens, m.cacheReported),
      avgTokPerSec:
        m.speedMs > 0 && m.speedTokens > 0
          ? Number((m.speedTokens / (m.speedMs / 1000)).toFixed(1))
          : 0,
      peakTokPerSec: m.peakTokPerSec,
      durationMs: m.durationMs,
      topTools: topCountList(m.toolsMap, 5),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const lastStep = steps.length ? steps[steps.length - 1] : null;
  const avgTokPerSec =
    speedMs > 0 && speedTokens > 0 ? Number((speedTokens / (speedMs / 1000)).toFixed(1)) : 0;
  const avgTtfbMs = ttfbCount > 0 ? Math.round(ttfbSumMs / ttfbCount) : null;

  return {
    lastStep,
    models: Array.from(modelSet),
    activeModel: lastStep?.model || 'unknown',
    tokenLimit: lastStep?.tokenLimit || 0,
    contextTokens: lastStep?.contextTokens || 0,
    contextPct: lastStep?.contextPct || 0,
    lastTokPerSec: lastStep?.tokPerSec || 0,
    avgTokPerSec,
    lastTtfbMs: lastStep?.ttfbMs ?? null,
    avgTtfbMs,
    lastDurationMs: lastStep?.durationMs || 0,
    slowestStepMs,
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    reportedCachePromptTokens,
    cacheReported,
    cacheHitPct: calcCacheHitPct(cachedTokens, reportedCachePromptTokens, cacheReported),
    reasoningTokens,
    turnsList,
    modelBreakdown,
  };
}

/**
 * Parse one Box-Agent permanent `session.jsonl` file into privacy-safe telemetry metrics.
 */
export function parseSessionFile(filePath, hash) {
  const stat = fs.statSync(filePath);
  const sig = signature(stat);
  const cached = parsedFileCache.get(filePath);
  if (cached?.sig === sig && cached.summary.hash === hash) return cached.summary;
  const summary = scanJsonl(filePath, stat, () => permanentParser(hash, stat));
  remember(parsedFileCache, filePath, { sig, summary }, 256);
  return summary;
}

function permanentParser(hash, stat) {
  const refs = Object.create(null);
  let sessionId = hash;
  let title = '';
  let createdAt = stat.birthtimeMs || stat.mtimeMs;
  let updatedAt = stat.mtimeMs;
  let cwd = '';

  const stepHeaders = new Map();
  const stepContexts = new Map();
  const stepStarts = new Map();
  const stepEnds = new Map();
  const stepTools = new Map();
  const pendingCalls = new Map();
  const permToolCalls = [];
  const pendingUserPrompts = [];
  const turnPrompts = {};
  let latestRequestBudget = null;
  let evictedTotal = 0;

  let cumUserChars = 0;
  let cumSkillCatalogChars = 0;
  let cumRuntimeMemoryChars = 0;
  let cumToolResultChars = 0;
  let cumPriorReplyChars = 0;

  const baseToolCounts = new Map();
  const baseMcpCounts = new Map();
  const usedSkills = new Set();
  const turns = new Set();
  const baseSteps = [];
  const declared = new Map();
  const anonymous = new Map();
  const executed = new Set();
  const completed = new Set();
  const children = new Map();
  const compactions = new Map();
  const bounds = new Map();
  let lastSchema;
  let baseToolCallCount = 0;
  let baseSubAgentCalls = 0;
  let prevContextTokens = 0;

  function consume(lines) {
    for (const {line, offset, length} of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.includes('"type":"assistant/chunk"')) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }

      const type = obj.type;
      const t = Number(obj.time) || 0;
      if (t > updatedAt) updatedAt = t;

      if (type === 'session') {
        if (obj.id) sessionId = String(obj.id);
        if (Number(obj.createdAt) > 0) createdAt = Number(obj.createdAt);
        if (obj.cwd) cwd = String(obj.cwd);
        continue;
      }

      const data = obj.data && typeof obj.data === 'object' ? obj.data : {};

      if (type === 'session/title') {
        const nextTitle = String(data.title || obj.title || '').trim();
        if (nextTitle) title = nextTitle;
        continue;
      }

      if (type === 'skill/change') {
        const list = Array.isArray(data.skills) ? data.skills : [];
        for (const sk of list) {
          const name = String(sk?.name || '').trim();
          if (name) usedSkills.add(name);
        }
        continue;
      }

      if (type === 'memory/session-preload') {
        cumRuntimeMemoryChars += measureContentLength(data);
        continue;
      }

      if (type === 'user/message') {
        const len = measureContentLength(data.content);
        const runtimeKind = String(data.runtime_kind || '');
        const source = String(data.source || '');
        if (runtimeKind === 'skill_catalog') {
          cumSkillCatalogChars += len;
        } else if (runtimeKind || source === 'runtime') {
          cumRuntimeMemoryChars += len;
        } else {
          cumUserChars += len;
          const preview = extractTextPreview(data.content);
          if (preview) {
            if (data.turn !== undefined && Number(data.turn) > 0) {
              turnPrompts[Number(data.turn)] = preview;
              refs[Number(data.turn)] = [offset, length];
            } else {
              pendingUserPrompts.push([preview, [offset, length]]);
            }
          }
        }
        continue;
      }

      if (type === 'turn/start') bounds.set(data.turn, { start: t });
      if (type === 'turn/end' && bounds.has(data.turn)) bounds.get(data.turn).end = t;
      if (type === 'compaction/start' || type === 'compaction/summary' || type === 'compaction/end') {
        const key = data.turn + ':' + data.step;
        const entry = compactions.get(key) || { turn: data.turn, step: data.step };
        if (data.estimatedBefore != null) entry.before = Number(data.estimatedBefore);
        if (data.estimatedAfter != null) entry.after = Number(data.estimatedAfter);
        if (data.mode) entry.mode = String(data.mode);
        if (data.error) entry.error = true;
        if (type === 'compaction/end') entry.ended = true;
        compactions.set(key, entry);
        continue;
      }

      if (type === 'tool/result') {
        const msg = data.message && typeof data.message === 'object' ? data.message : {};
        cumToolResultChars += measureContentLength(msg.content ?? data.result ?? '');
        const cid = String(data.callId || data.tool_call_id || msg.tool_call_id || '');
        const result = data.result || {};
        const raw = result.rawOutput;
        if (raw?.child_session_id && (msg.name === 'sub_agent' || pendingCalls.get(cid)?.toolName === 'sub_agent')) {
          const id = String(raw.child_session_id);
          children.set(id, {
            id, turn: data.turn, calls: Number(raw.model_calls) || 0, tools: Number(raw.tool_calls) || 0,
            tokens: Number(raw.usage?.total_tokens) || 0, reason: String(raw.stop_reason || ''),
          });
        }
        if (cid && !completed.has(cid)) {
          completed.add(cid);
          const req = pendingCalls.get(cid);
          const toolName = String(req?.toolName || msg.name || data.name || data.tool_name || '');
          const toolId = req?.toolId ?? result.tool_id ?? data.tool_id ?? null;
          const serverName = req?.serverName ?? result.server_name ?? data.server_name ?? null;
          const isMcp = Boolean(
            req?.isMcp || serverName || (typeof toolId === 'string' && toolId.startsWith('mcp:')),
          );
          permToolCalls.push({
            id: cid,
            turnId: '',
            turn: data.turn,
            step: req?.step ?? Number(data.step || 0),
            timestampMs: req?.timestampMs || t,
            toolName,
            toolId,
            serverName,
            isMcp,
            parallel: false,
            durationMs: req?.timestampMs && t >= req.timestampMs ? t - req.timestampMs : 0,
            success: result.success !== false && data.success !== false && !result.error && !data.error && !data.is_error,
            error: result.error || data.error ? '工具未成功' : null,
            policy: result.policyDecision?.type || '',
            outputChars: measureContentLength(msg.content ?? data.result ?? ''),
          });
          pendingCalls.delete(cid);
        }
        continue;
      }

      const turn = data.turn;
      const step = data.step;
      if (turn !== undefined) turns.add(turn);
      const key = turn !== undefined && step !== undefined ? `${turn}:${step}` : '';

      if (type === 'turn/start' && turn !== undefined) {
        const turnNum = Number(turn);
        turns.add(turnNum);
        if (!turnPrompts[turnNum] && pendingUserPrompts.length > 0) {
          [turnPrompts[turnNum], refs[turnNum]] = pendingUserPrompts.shift();
        }
      } else if (type === 'step/start' && key) {
        if (t) stepStarts.set(key, t);
      } else if (type === 'step/end' && key) {
        if (t) stepEnds.set(key, t);
      } else if (type === 'request/header' && key) {
        const header = data.header && typeof data.header === 'object' ? data.header : {};
        const cfg = header.config && typeof header.config === 'object' ? header.config : {};
        const systemChars = typeof header.system === 'string' ? header.system.length : 0;
        const toolsList = Array.isArray(header.tools) ? header.tools : [];
        let systemToolSchemaChars = 0;
        let mcpToolSchemaChars = 0;
        let mcpToolSchemaCount = 0;
        let systemToolSchemaCount = 0;
        for (const toolDef of toolsList) {
          const name = String(toolDef?.name || toolDef?.function?.name || '');
          let size = 0;
          try {
            size = JSON.stringify(toolDef).length;
          } catch {
            size = 0;
          }
          if (name.startsWith('mcp__')) {
            mcpToolSchemaChars += size;
            mcpToolSchemaCount += 1;
          } else {
            systemToolSchemaChars += size;
            systemToolSchemaCount += 1;
          }
        }
        stepHeaders.set(key, {
          provider: String(cfg.provider || ''),
          model: String(cfg.model || ''),
          systemChars,
          systemToolSchemaChars,
          mcpToolSchemaChars,
          toolSchemaCount: toolsList.length,
          systemToolSchemaCount,
          mcpToolSchemaCount,
        });
      } else if (type === 'request/context' && key) {
        const ic = data.imageContext || {};
        const rs = ic.requestSize || {};
        const bodyBytes = Number(rs.body_bytes || 0);
        const budgetBytes = Number(rs.budget_bytes || rs.max_body_bytes || 0);
        const evictedCount = Array.isArray(ic.evicted) ? ic.evicted.length : 0;
        evictedTotal += evictedCount;
        if (bodyBytes > 0 || budgetBytes > 0 || evictedTotal > 0) {
          latestRequestBudget = {
            bodyBytes,
            budgetBytes,
            bodyUsagePct: budgetBytes > 0 ? Number(((bodyBytes / budgetBytes) * 100).toFixed(1)) : 0,
            imageCount: Number(rs.image_count || 0),
            evictedTotal, evictedCount, memoryChars: Number(data.autoMemoryContext?.chars) || 0,
          };
        }
        stepContexts.set(key, {
          budget: bodyBytes || budgetBytes || evictedCount ? latestRequestBudget : null,
          time: t,
          provider: String(data.provider || ''),
          model: String(data.model || ''),
          tokenLimit: Number(data.tokenLimit) || 0,
        });
      } else if (type === 'tool/call') {
        const toolName = String(data.name || data.tool || data.toolName || '').trim();
        const cid = String(data.callId || data.tool_call_id || '');
        if (cid && executed.has(cid)) continue;
        if (cid) executed.add(cid);
        baseToolCallCount += 1;
        const toolId = data.tool_id || null;
        const serverName = data.server_name || null;
        const isMcp = Boolean(
          serverName || (typeof toolId === 'string' && toolId.startsWith('mcp:')) || toolName.startsWith('mcp__'),
        );
        if (cid) {
          pendingCalls.set(cid, {
            step: Number(step || 0),
            timestampMs: t,
            toolName,
            toolId,
            serverName,
            isMcp,
          });
        }
        if (toolName && key) {
          const list = stepTools.get(key) || [];
          list.push(toolName);
          stepTools.set(key, list);
          if (toolName === 'sub_agent') baseSubAgentCalls += 1;
          if (toolName.startsWith('mcp__')) {
            incrementCount(baseMcpCounts, toolName, 1);
          } else {
            incrementCount(baseToolCounts, toolName, 1);
          }
        }
      } else if (type === 'assistant/message') {
        const msg = data.message && typeof data.message === 'object' ? data.message : {};
        const ctx = data.contextUsage && typeof data.contextUsage === 'object' ? data.contextUsage : {};
        const hdr = key ? stepHeaders.get(key) : undefined;
        const reqCtx = key ? stepContexts.get(key) : undefined;

        const turnNum = Number(turn) || 0;
        if (turnNum > 0 && !turnPrompts[turnNum] && pendingUserPrompts.length > 0) {
          [turnPrompts[turnNum], refs[turnNum]] = pendingUserPrompts.shift();
        }

        const model = reqCtx?.model || hdr?.model || 'unknown';
        const provider = reqCtx?.provider || hdr?.provider || '';
        const tokenLimit = reqCtx?.tokenLimit || 0;

        const {
          promptTokens,
          completionTokens,
          totalTokens,
          cachedTokens,
          cacheReported,
          reasoningTokens,
        } = extractUsageNumbers(msg.usage || {});

        const contextTokens = Number(ctx.contextTokens ?? (promptTokens + completionTokens)) || 0;
        const contextDelta =
          prevContextTokens > 0 ? contextTokens - prevContextTokens : contextTokens;
        prevContextTokens = contextTokens;

        const inputTokens = Number(ctx.inputTokens ?? promptTokens) || 0;
        const outputTokens = Number(ctx.outputTokens ?? completionTokens) || 0;
        const contextPct =
          tokenLimit > 0 && contextTokens > 0
            ? Number(Math.min(100, (contextTokens / tokenLimit) * 100).toFixed(1))
            : 0;

        const reqTime = reqCtx?.time || (key ? stepStarts.get(key) : 0) || 0;
        const msgTime = t || (key ? stepEnds.get(key) : 0) || 0;
        const durationMs = reqTime > 0 && msgTime > reqTime ? msgTime - reqTime : 0;
        const tokPerSec =
          durationMs > 0 && completionTokens > 0
            ? Number((completionTokens / (durationMs / 1000)).toFixed(1))
            : 0;

        const msgTools = Array.isArray(msg.tool_calls)
          ? msg.tool_calls.map((tc) => tc?.function?.name || tc?.name || '').filter(Boolean)
          : [];
        const calledTools = msgTools.length ? msgTools : key ? stepTools.get(key) || [] : [];
        for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
          const name = tc?.function?.name || tc?.name;
          if (!name) continue;
          if (tc.id) declared.set(String(tc.id), name);
          else {
            const names = anonymous.get(key) || [];
            names.push(name);
            anonymous.set(key, names);
          }
        }

        const mcpTools = calledTools.filter((n) => n.startsWith('mcp__'));

        const thinkingChars = typeof msg.thinking === 'string' ? msg.thinking.length : 0;
        const replyChars = typeof msg.content === 'string' ? msg.content.length : 0;
        const systemChars = hdr?.systemChars || 0;
        const systemToolSchemaChars = hdr?.systemToolSchemaChars || 0;
        const mcpToolSchemaChars = hdr?.mcpToolSchemaChars || 0;
        const ctxToolCount = ctx.tools && typeof ctx.tools === 'object' ? Object.keys(ctx.tools).length : 0;
        const toolSchemaCount = hdr?.toolSchemaCount || ctxToolCount;

        const stepCacheHitPct = calcCacheHitPct(cachedTokens, promptTokens, cacheReported);

        const schema = ctx.tools ? sha256Hex(JSON.stringify(ctx.tools)) : null;
        const schemaChanged = Boolean(schema && lastSchema && lastSchema !== schema);
        lastSchema = schema;
        baseSteps.push({
          schemaChanged, budget: reqCtx?.budget,
          turn: turnNum,
          step: Number(step) || baseSteps.length + 1,
          modelRound: Number(data.modelRound) || 1,
          timestamp: msgTime || createdAt,
          provider,
          model,
          tokenLimit,
          promptTokens,
          completionTokens,
          totalTokens,
          cachedTokens,
          cacheReported,
          cacheHitPct: stepCacheHitPct,
          reasoningTokens,
          contextTokens,
          contextDelta,
          isCompaction: false,
          inputTokens,
          outputTokens,
          contextPct,
          ttfbMs: null,
          durationMs,
          tokPerSec,
          overallTokPerSec: tokPerSec,
          callKind: 'main',
          callKindLabel: calledTools.length ? '主调用·工具' : '主回复',
          finishReason: calledTools.length ? 'tool_calls' : 'stop',
          isError: false,
          tools: calledTools,
          mcpTools,
          promptPreview: turnPrompts[turnNum] || '',
          systemTokensEst: approxTokensFromChars(systemChars),
          systemToolsTokensEst: approxTokensFromChars(systemToolSchemaChars),
          mcpToolsTokensEst: approxTokensFromChars(mcpToolSchemaChars),
          skillCatalogTokensEst: approxTokensFromChars(cumSkillCatalogChars),
          userMsgTokensEst: approxTokensFromChars(cumUserChars),
          toolResultTokensEst: approxTokensFromChars(cumToolResultChars),
          runtimeMemoryTokensEst: approxTokensFromChars(cumRuntimeMemoryChars),
          priorReplyTokensEst: approxTokensFromChars(cumPriorReplyChars),
          toolSchemaCount,
          thinkingChars,
          replyChars,
          historyTurns: Array.isArray(ctx.history) ? ctx.history.length : 0,
        });

        cumPriorReplyChars += replyChars + thinkingChars;
      }
    }
  }

  function snapshot(current) {
    let toolCallCount = baseToolCallCount;
    let subAgentCalls = baseSubAgentCalls;
    const toolCounts = new Map(baseToolCounts);
    const mcpCounts = new Map(baseMcpCounts);
    const steps = baseSteps.map(step => ({ ...step }));
    // A declaration may precede its execution by several events.
    function countFallback(name) {
      toolCallCount++;
      if (name === 'sub_agent') subAgentCalls++;
      incrementCount(name.startsWith('mcp__') ? mcpCounts : toolCounts, name, 1);
    }
    for (const [id, name] of declared) {
      if (!executed.has(id)) countFallback(name);
    }
    for (const [key, names] of anonymous) {
      const remaining = [...(stepTools.get(key) || [])];
      for (const name of names) {
        const i = remaining.indexOf(name);
        if (i < 0) countFallback(name);
        else remaining.splice(i, 1);
      }
    }
    for (const step of steps) {
      const span = bounds.get(step.turn);
      if (span?.end > span?.start) step.turnDuration = span.end - span.start;
      const mark = compactions.get(step.turn + ':' + step.step);
      step.isCompaction = Boolean(mark?.ended || mark?.after != null);
      step.tools = [...(stepTools.get(step.turn + ':' + step.step) || step.tools)];
    }
    const displayTitle = title || safeBaseName(cwd);
    const rollups = buildSessionRollups(steps, turnPrompts, displayTitle);

    const summary = {
      id: sessionId,
      hash,
      title: displayTitle,
      cwd,
      workspaceName: safeBaseName(cwd),
      createdAt,
      updatedAt: Math.max(updatedAt, current.mtimeMs),
      turnCount: Math.max(turns.size, rollups.turnsList.length),
      stepCount: steps.length,
      toolCallCount,
      subAgentCalls,
      topTools: topCountList(toolCounts, 10),
      topMcp: topCountList(mcpCounts, 8),
      usedSkills: Array.from(usedSkills),
      turnPrompts: { ...turnPrompts },
      latestRequestBudget,
      permToolCalls: permToolCalls.slice(),
      children: [...children.values()],
      compactions: [...compactions.values()].map(c => ({...c})),
      models: rollups.models,
      activeModel: rollups.activeModel,
      tokenLimit: rollups.tokenLimit,
      contextTokens: rollups.contextTokens,
      contextPct: rollups.contextPct,
      lastTokPerSec: rollups.lastTokPerSec,
      avgTokPerSec: rollups.avgTokPerSec,
      lastTtfbMs: rollups.lastTtfbMs,
      avgTtfbMs: rollups.avgTtfbMs,
      lastDurationMs: rollups.lastDurationMs,
      slowestStepMs: rollups.slowestStepMs,
      promptTokens: rollups.promptTokens,
      completionTokens: rollups.completionTokens,
      totalTokens: rollups.totalTokens,
      cachedTokens: rollups.cachedTokens,
      reportedCachePromptTokens: rollups.reportedCachePromptTokens,
      cacheReported: rollups.cacheReported,
      cacheHitPct: rollups.cacheHitPct,
      reasoningTokens: rollups.reasoningTokens,
      steps,
      turnsList: rollups.turnsList,
      modelBreakdown: rollups.modelBreakdown,
    };
    promptOffsets.set(summary, { ...refs });
    return summary;
  }
  return { consume, snapshot };
}

function buildStepsFromTrace(trace, tokenLimitFallback = 0) {
  const calls = (trace?.calls || []).filter((c) => !c.isError && c.callKind === 'main');
  if (!calls.length) return [];

  const turnIdToNum = new Map();
  let nextTurn = 1;
  const turnStepCounters = new Map();
  let prevContextTokens = 0;
  const tokenLimit = trace.meta?.contextWindow || tokenLimitFallback || 0;

  return calls.map((c, idx) => {
    const tKey = c.turnId || `call:${idx}`;
    if (!turnIdToNum.has(tKey)) turnIdToNum.set(tKey, nextTurn++);
    const turnNum = turnIdToNum.get(tKey);
    const stepNum = (turnStepCounters.get(turnNum) || 0) + 1;
    turnStepCounters.set(turnNum, stepNum);

    const promptTokens = Number(c.promptTokens || 0);
    const completionTokens = Number(c.completionTokens || 0);
    const totalTokens = Number(c.totalTokens || promptTokens + completionTokens);
    const cachedTokens = Number(c.cachedTokens || 0);
    const cacheReported = Boolean(c.cacheReported);
    const contextTokens = promptTokens + completionTokens;
    const contextDelta =
      prevContextTokens > 0 ? contextTokens - prevContextTokens : contextTokens;
    prevContextTokens = contextTokens;

    const tools = Array.isArray(c.tools) ? c.tools : [];
    const mcpTools = tools.filter((n) => n.startsWith('mcp__'));

    return {
      turn: turnNum, turnId: c.turnId,
      step: stepNum,
      modelRound: 1,
      timestamp: c.timestampMs || trace.updatedAtMs || trace.createdAtMs || 0,
      provider: c.provider || 'openai',
      model: c.model || 'unknown',
      tokenLimit,
      promptTokens,
      completionTokens,
      totalTokens,
      cachedTokens,
      cacheReported,
      cacheHitPct: calcCacheHitPct(cachedTokens, promptTokens, cacheReported),
      reasoningTokens: 0,
      contextTokens,
      contextDelta,
      isCompaction: false,
      inputTokens: promptTokens,
      outputTokens: completionTokens,
      contextPct:
        tokenLimit > 0 && contextTokens > 0
          ? Number(Math.min(100, (contextTokens / tokenLimit) * 100).toFixed(1))
          : 0,
      ttfbMs: c.ttfbMs ?? null,
      durationMs: c.durationMs || 0,
      tokPerSec: c.tokPerSec || 0,
      overallTokPerSec: c.overallTokPerSec || c.tokPerSec || 0,
      callKind: c.callKind || 'main',
      callKindLabel: c.callKindLabel || '',
      finishReason: c.finishReason || '',
      isError: false,
      tools,
      mcpTools,
      promptPreview: (c.turnId && trace.turnInputs?.[c.turnId]) || '',
      toolSchemaCount: c.toolCount || 0,
      historyTurns: 0,
    };
  });
}

function buildStepsFromSqlite(sqlSess) {
  const turns = sqlSess?.turns || [];
  if (!turns.length) return [];
  let prevContextTokens = 0;
  const tokenLimit = sqlSess.contextWindow || 0;
  const model = sqlSess.model || 'unknown';

  return turns
    .filter((t) => t.totalTokens > 0 || t.promptTokens > 0 || t.completionTokens > 0)
    .map((t) => {
      const m = t.model || model || 'unknown';
      const contextTokens = t.promptTokens + t.completionTokens;
      const contextDelta =
        prevContextTokens > 0 ? contextTokens - prevContextTokens : contextTokens;
      prevContextTokens = contextTokens;
      const dur = t.durationMs || 0;
      const tokSec =
        dur > 0 && t.completionTokens > 0
          ? Number((t.completionTokens / (dur / 1000)).toFixed(1))
          : 0;
      return {
        turn: t.turn, turnId: t.turnId, sqliteDuration: dur, aggregate: true, callCount: t.calls,
        step: 1,
        modelRound: 1,
        timestamp: t.timestampMs || sqlSess.updatedAtMs || sqlSess.createdAtMs || 0,
        provider: 'openai',
        model: m,
        tokenLimit,
        promptTokens: t.promptTokens,
        completionTokens: t.completionTokens,
        totalTokens: t.totalTokens,
        cachedTokens: t.cachedTokens,
        cacheReported: t.cacheReported,
        cacheHitPct: calcCacheHitPct(t.cachedTokens, t.promptTokens, t.cacheReported),
        reasoningTokens: 0,
        contextTokens,
        contextDelta,
        isCompaction: false,
        inputTokens: t.promptTokens,
        outputTokens: t.completionTokens,
        contextPct:
          tokenLimit > 0 && contextTokens > 0
            ? Number(Math.min(100, (contextTokens / tokenLimit) * 100).toFixed(1))
            : 0,
        ttfbMs: null,
        durationMs: dur,
        tokPerSec: tokSec,
        overallTokPerSec: tokSec,
        callKind: 'main',
        callKindLabel: t.toolCalls > 0 ? '主调用·工具' : '主回复',
        finishReason: 'stop',
        isError: false,
        tools: [],
        mcpTools: [],
        promptPreview: t.promptPreview || '',
        toolSchemaCount: 0,
        historyTurns: 0,
      };
    });
}

function enrichStepsWithTraceAndSqlite(steps, trace, sqlSess) {
  const cloned = steps.map((s) => ({ ...s }));
  const mainTraceCalls = (trace?.calls || []).filter((c) => !c.isError && c.callKind === 'main');

  if (mainTraceCalls.length > 0 && cloned.length > 0) {
    const used = new Set();
    for (let i = 0; i < cloned.length; i += 1) {
      const st = cloned[i];
      let matchedIdx = -1;
      for (let j = 0; j < mainTraceCalls.length; j += 1) {
        if (used.has(j)) continue;
        const tc = mainTraceCalls[j];
        if (tc.promptTokens === st.promptTokens && tc.completionTokens === st.completionTokens) {
          matchedIdx = j;
          break;
        }
      }

      if (matchedIdx >= 0) {
        used.add(matchedIdx);
        const tc = mainTraceCalls[matchedIdx];
        st.turnId = tc.turnId;
        if (tc.ttfbMs !== null && tc.ttfbMs !== undefined) st.ttfbMs = tc.ttfbMs;
        if (tc.durationMs > 0) {
          st.durationMs = tc.durationMs;
          st.tokPerSec = tc.tokPerSec || st.tokPerSec;
          st.overallTokPerSec = tc.overallTokPerSec || st.tokPerSec;
        }
        if (tc.finishReason) st.finishReason = tc.finishReason;
        if (tc.callKindLabel) st.callKindLabel = tc.callKindLabel;
        if (!st.promptPreview && tc.turnId && trace.turnInputs?.[tc.turnId]) {
          st.promptPreview = trace.turnInputs[tc.turnId];
        }
        if (!st.cacheReported && tc.cacheReported) {
          st.cachedTokens = tc.cachedTokens;
          st.cacheReported = true;
          st.cacheHitPct = calcCacheHitPct(tc.cachedTokens, st.promptTokens, true);
        }
      }
    }
  }

  if (sqlSess?.turns?.length && cloned.length > 0) {
    const turnStepsMap = new Map();
    for (const s of cloned) {
      const arr = turnStepsMap.get(s.turn) || [];
      arr.push(s);
      turnStepsMap.set(s.turn, arr);
    }
    for (const stTurn of sqlSess.turns) {
      const tSteps = turnStepsMap.get(stTurn.turn);
      if (!tSteps || !tSteps.length) continue;

      if (stTurn.durationMs > 0) tSteps[0].sqliteDuration = stTurn.durationMs;
      if (stTurn.promptPreview) {
        for (const st of tSteps) {
          if (!st.promptPreview) st.promptPreview = stTurn.promptPreview;
        }
      }

      if (stTurn.cacheReported && tSteps.every((s) => !s.cacheReported)) {
        const turnPromptSum = tSteps.reduce((acc, s) => acc + (s.promptTokens || 0), 0);
        const totalCached = Math.min(Math.round(stTurn.cachedTokens), turnPromptSum);
        let assigned = 0;
        for (let i = 0; i < tSteps.length; i += 1) {
          const st = tSteps[i];
          const share =
            i === tSteps.length - 1
              ? Math.max(0, totalCached - assigned)
              : turnPromptSum > 0
                ? Math.min(
                    st.promptTokens,
                    Math.round((st.promptTokens / turnPromptSum) * totalCached),
                  )
                : 0;
          assigned += share;
          st.cachedTokens = share;
          st.cacheReported = true;
          st.cacheHitPct = calcCacheHitPct(share, st.promptTokens, true);
        }
      }
    }
  }

  return cloned;
}

function reconcileSessionWithLiveTurns(session, liveTurns) {
  if (!session || !Array.isArray(liveTurns) || liveTurns.length === 0) return session;
  if (!session.steps.length) return session;

  const liveByTurn = new Map();
  for (const lt of liveTurns) {
    if (!lt || typeof lt !== 'object') continue;
    const tNum = Number(lt.turn);
    if (!Number.isSafeInteger(tNum) || tNum < 1) continue;
    liveByTurn.set(tNum, lt);
  }
  if (!liveByTurn.size) return session;

  const clonedSteps = session.steps.map((s) => ({ ...s }));
  const turnStepsMap = new Map();
  for (const s of clonedSteps) {
    const arr = turnStepsMap.get(s.turn) || [];
    arr.push(s);
    turnStepsMap.set(s.turn, arr);
  }

  let changed = false;
  for (const [tNum, tSteps] of turnStepsMap.entries()) {
    const lt = liveByTurn.get(tNum);
    if (!lt) continue;

    if (
      typeof lt.cachedTokens === 'number' &&
      Number.isFinite(lt.cachedTokens) &&
      lt.cachedTokens >= 0 &&
      tSteps.every((s) => !s.cacheReported)
    ) {
      const turnPromptSum = tSteps.reduce((acc, s) => acc + (s.promptTokens || 0), 0);
      const totalCached = Math.min(Math.round(lt.cachedTokens), turnPromptSum);
      let assigned = 0;
      for (let i = 0; i < tSteps.length; i += 1) {
        const st = tSteps[i];
        const share =
          i === tSteps.length - 1
            ? Math.max(0, totalCached - assigned)
            : turnPromptSum > 0
              ? Math.min(
                  st.promptTokens,
                  Math.round((st.promptTokens / turnPromptSum) * totalCached),
                )
              : 0;
        assigned += share;
        st.cachedTokens = share;
        st.cacheReported = true;
        st.cacheHitPct = calcCacheHitPct(share, st.promptTokens, true);
      }
      changed = true;
    }

    if (
      typeof lt.durationMs === 'number' &&
      Number.isFinite(lt.durationMs) &&
      lt.durationMs > 0 &&
      tSteps.length === 1 &&
      tSteps[0].durationMs <= 0
    ) {
      const st = tSteps[0];
      st.durationMs = Math.round(lt.durationMs);
      st.tokPerSec =
        st.durationMs > 0 && st.completionTokens > 0
          ? Number((st.completionTokens / (st.durationMs / 1000)).toFixed(1))
          : st.tokPerSec;
      st.overallTokPerSec = st.tokPerSec;
      changed = true;
    }
  }

  if (!changed) return session;
  const rollups = buildSessionRollups(clonedSteps, session.turnPrompts || {}, session.title);
  return {
    ...session,
    steps: clonedSteps,
    models: rollups.models,
    activeModel: rollups.activeModel,
    tokenLimit: rollups.tokenLimit || session.tokenLimit,
    contextTokens: rollups.contextTokens,
    contextPct: rollups.contextPct,
    lastTokPerSec: rollups.lastTokPerSec,
    avgTokPerSec: rollups.avgTokPerSec,
    lastTtfbMs: rollups.lastTtfbMs,
    avgTtfbMs: rollups.avgTtfbMs,
    lastDurationMs: rollups.lastDurationMs,
    slowestStepMs: rollups.slowestStepMs,
    promptTokens: rollups.promptTokens,
    completionTokens: rollups.completionTokens,
    totalTokens: rollups.totalTokens,
    cachedTokens: rollups.cachedTokens,
    reportedCachePromptTokens: rollups.reportedCachePromptTokens,
    cacheReported: rollups.cacheReported,
    cacheHitPct: rollups.cacheHitPct,
    reasoningTokens: rollups.reasoningTokens,
    turnsList: rollups.turnsList,
    modelBreakdown: rollups.modelBreakdown,
  };
}

function buildEphemeralSessionFromLiveTurns(sessionId, liveTurns, lsPoints, envData, nowMs) {
  if (!sessionId || !Array.isArray(liveTurns) || !liveTurns.length) return null;
  const valid = liveTurns
    .filter((lt) => lt && typeof lt === 'object' && Number.isSafeInteger(Number(lt.turn)) && Number(lt.turn) >= 1)
    .sort((a, b) => Number(a.turn) - Number(b.turn));
  if (!valid.length) return null;

  const steps = [];
  for (const lt of valid) {
    const promptTokens = Math.max(0, Math.round(Number(lt.promptTokens) || 0));
    const completionTokens = Math.max(0, Math.round(Number(lt.completionTokens) || 0));
    const cacheReported =
      typeof lt.cachedTokens === 'number' && Number.isFinite(lt.cachedTokens) && lt.cachedTokens >= 0;
    const cachedTokens = cacheReported ? Math.min(promptTokens, Math.round(lt.cachedTokens)) : 0;
    if (promptTokens <= 0 && completionTokens <= 0 && !cacheReported) continue;

    const durationMs =
      typeof lt.durationMs === 'number' && Number.isFinite(lt.durationMs) && lt.durationMs > 0
        ? Math.round(lt.durationMs)
        : 0;
    const tokPerSec =
      durationMs > 0 && completionTokens > 0
        ? Number((completionTokens / (durationMs / 1000)).toFixed(1))
        : 0;
    steps.push({
      id: `${sessionId}:live:t${Number(lt.turn)}`,
      timestamp: nowMs,
      turn: Number(lt.turn),
      step: 1,
      model: (typeof lt.model === 'string' && lt.model.trim()) || envData.defaultModel || 'unknown',
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      cachedTokens,
      cacheReported,
      cacheHitPct: calcCacheHitPct(cachedTokens, promptTokens, cacheReported),
      durationMs,
      ttfbMs: null,
      genMs: 0,
      tokPerSec,
      overallTokPerSec: tokPerSec,
      tools: [],
      reasoningTokens: 0,
      contextTokens: promptTokens,
      tokenLimit: 0,
      contextPct: 0,
    });
  }
  if (!steps.length) return null;

  const rollups = buildSessionRollups(steps, {}, '当前会话');
  const points = Number(lsPoints.pointsBySession?.[sessionId] || 0);
  const pointsExact = Boolean(
    lsPoints.exactBySession && Object.prototype.hasOwnProperty.call(lsPoints.exactBySession, sessionId),
  );

  return {
    id: sessionId,
    acpSessionId: '',
    hash: sha256Hex(sessionId),
    title: '当前会话',
    cwd: '',
    workspaceName: '',
    chatType: 'local_agent',
    modelLabel: '',
    routingMode: '',
    executionProfile: '',
    traceSource: 'live_memory',
    points,
    pointsExact,
    createdAt: nowMs,
    updatedAt: nowMs,
    turnCount: rollups.turnsList.length,
    stepCount: steps.length,
    toolCallCount: 0,
    subAgentCalls: 0,
    topTools: [],
    topMcp: [],
    usedSkills: [],
    turnPrompts: {},
    traceCalls: [],
    toolCalls: [],
    traceErrors: [],
    completionChecks: [],
    routingEvents: [],
    routingCount: 0,
    fingerprint: null,
    traceMeta: null,
    latestMainTraceCall: null,
    latestRequestBudget: null,
    models: rollups.models,
    activeModel: rollups.activeModel,
    tokenLimit: 0,
    compactLimitTokens: 0,
    contextTokens: rollups.contextTokens,
    contextPct: 0,
    lastTokPerSec: rollups.lastTokPerSec,
    avgTokPerSec: rollups.avgTokPerSec,
    lastTtfbMs: rollups.lastTtfbMs,
    avgTtfbMs: rollups.avgTtfbMs,
    lastDurationMs: rollups.lastDurationMs,
    slowestStepMs: rollups.slowestStepMs,
    promptTokens: rollups.promptTokens,
    completionTokens: rollups.completionTokens,
    totalTokens: rollups.totalTokens,
    cachedTokens: rollups.cachedTokens,
    reportedCachePromptTokens: rollups.reportedCachePromptTokens,
    cacheReported: rollups.cacheReported,
    cacheHitPct: rollups.cacheHitPct,
    reasoningTokens: rollups.reasoningTokens,
    steps,
    turnsList: rollups.turnsList,
    modelBreakdown: rollups.modelBreakdown,
  };
}

function resolveRangeStartMs(range, nowMs) {
  const d = new Date(nowMs);
  if (range === 'today') {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }
  if (range === '7d') {
    return nowMs - 7 * 24 * 60 * 60 * 1000;
  }
  if (range === '30d') {
    return nowMs - 30 * 24 * 60 * 60 * 1000;
  }
  return 0;
}

function dayKey(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function allocateInputSegments(inputTokens, weights) {
  if (inputTokens <= 0) {
    return Object.fromEntries(weights.map(([k]) => [k, 0]));
  }
  const out = {};
  const sum = weights.reduce((acc, [, v]) => acc + v, 0);
  if (sum <= 0) {
    for (const [k] of weights) out[k] = 0;
    out.user_messages = inputTokens;
    return out;
  }
  let assigned = 0;
  for (let i = 0; i < weights.length; i += 1) {
    const [k, w] = weights[i];
    if (sum > inputTokens) {
      const scaled =
        i === weights.length - 1
          ? Math.max(0, inputTokens - assigned)
          : Math.round((w / sum) * inputTokens);
      out[k] = scaled;
      assigned += scaled;
    } else {
      out[k] = w;
      assigned += w;
    }
  }
  if (assigned < inputTokens) {
    const diff = inputTokens - assigned;
    const preferTool = (out.tool_results || 0) > 0;
    if (preferTool) out.tool_results += diff;
    else out.user_messages = (out.user_messages || 0) + diff;
  }
  return out;
}

function buildContextBreakdown(step, latestMainTraceCall = null, fingerprint = null, traceMeta = null, tokenLimitOverride = 0) {
  const limit = tokenLimitOverride || traceMeta?.contextWindow || step?.tokenLimit || 0;
  const compactLimitTokens = Number(traceMeta?.contextTokenLimit || 0);
  const compactLimitPct =
    compactLimitTokens > 0 && limit > 0 ? Number(((compactLimitTokens / limit) * 100).toFixed(1)) : null;

  if (latestMainTraceCall && latestMainTraceCall.promptTokens > 0) {
    const rc = latestMainTraceCall.roleChars || {};
    const promptTokens = latestMainTraceCall.promptTokens;
    const completionTokens = latestMainTraceCall.completionTokens || 0;
    const total = promptTokens + completionTokens;
    const sysW = Number(rc.system || 0);
    const nativeToolW = Number(latestMainTraceCall.nativeToolChars || 0);
    const mcpToolW = Number(latestMainTraceCall.mcpToolChars || 0);
    const userW = Number(rc.user || 0);
    const assistantW = Number(rc.assistant || 0);
    const toolResW = Number(rc.tool || 0);
    const totalW = sysW + nativeToolW + mcpToolW + userW + assistantW + toolResW;

    if (totalW > 0) {
      const alloc = (w) => (w > 0 ? Math.round((promptTokens * w) / totalW) : 0);
      const charSum = (latestMainTraceCall.thinkChars || 0) + (latestMainTraceCall.replyChars || 0);
      const thinkTokens =
        completionTokens > 0 && charSum > 0
          ? Math.round((completionTokens * latestMainTraceCall.thinkChars) / charSum)
          : 0;
      const replyTokens = Math.max(0, completionTokens - thinkTokens);
      const freeTokens = limit > 0 ? Math.max(0, limit - total) : 0;

      const segments = [
        { key: 'tool_results', label: '工具返回', tokens: alloc(toolResW), color: '#10b981' },
        { key: 'assistant_reply', label: '模型回复与历史', tokens: alloc(assistantW) + replyTokens, color: '#3b82f6' },
        { key: 'thinking', label: '本轮思考', tokens: thinkTokens, color: '#a855f7' },
        { key: 'system_tools', label: '内置工具', tokens: alloc(nativeToolW), color: '#f59e0b' },
        { key: 'system', label: '系统提示词', tokens: alloc(sysW), color: '#06b6d4' },
        { key: 'mcp_tools', label: 'MCP 工具', tokens: alloc(mcpToolW), color: '#ec4899' },
        { key: 'user_messages', label: '用户输入', tokens: alloc(userW), color: '#8b5cf6' },
      ];
      if (limit > 0) {
        segments.push({ key: 'free', label: '剩余空间', tokens: freeTokens, color: '#cbd5e1' });
      }
      return {
        total,
        limit,
        pct: limit > 0 ? Number(Math.min(100, (total / limit) * 100).toFixed(1)) : 0,
        toolSchemaCount: latestMainTraceCall.toolCount || step?.toolSchemaCount || 0,
        mcpToolCount: latestMainTraceCall.mcpToolCount || fingerprint?.mcpToolCount || 0,
        historyTurns: step?.historyTurns || 0,
        compactLimitTokens,
        compactLimitPct,
        remainingToCompactTokens:
          compactLimitTokens > 0 ? Math.max(0, compactLimitTokens - total) : null,
        fromTrace: true,
        segments,
      };
    }
  }

  if (!step) {
    return {
      total: 0,
      limit,
      pct: 0,
      toolSchemaCount: 0,
      mcpToolCount: 0,
      historyTurns: 0,
      compactLimitTokens,
      compactLimitPct,
      remainingToCompactTokens: null,
      fromTrace: false,
      segments: [],
    };
  }
  const inputTokens = step.inputTokens || step.promptTokens || 0;
  const outputTokens = step.outputTokens || step.completionTokens || 0;
  const contextTotal = step.contextTokens || inputTokens + outputTokens;

  const alloc = allocateInputSegments(inputTokens, [
    ['system', step.systemTokensEst || approxTokensFromChars(fingerprint?.systemPromptChars || 0)],
    ['system_tools', step.systemToolsTokensEst || 0],
    ['mcp_tools', step.mcpToolsTokensEst || 0],
    ['skills', step.skillCatalogTokensEst || 0],
    ['runtime_memory', step.runtimeMemoryTokensEst || 0],
    ['tool_results', step.toolResultTokensEst || 0],
    ['user_messages', step.userMsgTokensEst || 0],
    ['prior_reply', step.priorReplyTokensEst || 0],
  ]);

  const assistantTokens = (alloc.prior_reply || 0) + outputTokens;
  const freeTokens = limit > 0 ? Math.max(0, limit - contextTotal) : 0;

  const segments = [
    { key: 'tool_results', label: '工具结果', tokens: alloc.tool_results || 0, color: '#10b981' },
    { key: 'assistant_reply', label: '模型回复', tokens: assistantTokens, color: '#3b82f6' },
    { key: 'system_tools', label: '系统工具', tokens: alloc.system_tools || 0, color: '#f59e0b' },
    { key: 'system', label: '系统提示词', tokens: alloc.system || 0, color: '#06b6d4' },
    { key: 'skills', label: 'Skill 目录', tokens: alloc.skills || 0, color: '#84cc16' },
    { key: 'mcp_tools', label: 'MCP 工具', tokens: alloc.mcp_tools || 0, color: '#ec4899' },
    { key: 'user_messages', label: '用户消息', tokens: alloc.user_messages || 0, color: '#8b5cf6' },
    { key: 'runtime_memory', label: '运行时/记忆', tokens: alloc.runtime_memory || 0, color: '#ef4444' },
  ];

  if (limit > 0) {
    segments.push({ key: 'free', label: '剩余空间', tokens: freeTokens, color: '#cbd5e1' });
  }

  return {
    total: contextTotal,
    limit,
    pct: step.contextPct || (limit > 0 && contextTotal > 0 ? Number(Math.min(100, (contextTotal / limit) * 100).toFixed(1)) : 0),
    toolSchemaCount: step.toolSchemaCount || fingerprint?.toolCount || 0,
    mcpToolCount: fingerprint?.mcpToolCount || 0,
    historyTurns: step.historyTurns || 0,
    compactLimitTokens,
    compactLimitPct,
    remainingToCompactTokens:
      compactLimitTokens > 0 ? Math.max(0, compactLimitTokens - contextTotal) : null,
    fromTrace: false,
    segments,
  };
}

function mergeTools(perm, trace) {
  const byId = new Map((perm?.permToolCalls || []).map(t => [t.id, t]));
  for (const t of trace?.toolCalls || []) {
    byId.set(t.id, { ...byId.get(t.id), ...t });
  }
  return [...byId.values()].sort((a, b) => a.timestampMs - b.timestampMs);
}

// Store structural data only. Do not duplicate rollups, raw messages or
// prompt previews. The latter can be fetched from the referenced JSONL rows.
const indexCache = new Map();
function openIndex(file) {
  if (file && indexCache.has(file)) return indexCache.get(file);
  let index = { version: 1, files: {} };
  if (!file) return index;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed?.version === 1 && parsed.files && typeof parsed.files === 'object') index = parsed;
  } catch { /* Missing or interrupted index: rebuild it from the source. */ }
  return remember(indexCache, file, index, 2);
}

function compactSession(summary, sig) {
  const { id, hash, title, cwd, workspaceName, createdAt, updatedAt, turnCount,
    toolCallCount, subAgentCalls, topTools, topMcp, usedSkills, latestRequestBudget,
    permToolCalls, children, compactions, tokenLimit } = summary;
  return {
    sig, refs: promptOffsets.get(summary),
    summary: { id, hash, title, cwd, workspaceName, createdAt, updatedAt, turnCount,
      toolCallCount, subAgentCalls, topTools, topMcp, usedSkills, latestRequestBudget,
      permToolCalls, children, compactions, tokenLimit,
      steps: summary.steps.map(({promptPreview, ...step}) => step) },
  };
}

function loadPermanentIndex(permDirs, file) {
  const index = openIndex(file);
  const current = {};
  let changed = false;
  const byKey = new Map();
  const list = [];

  for (const sessionsDir of permDirs || []) {
    let entries;
    try {
      entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const sessionFile = path.join(sessionsDir, entry.name, 'session.jsonl');
      if (!fs.existsSync(sessionFile)) continue;
      try {
        const sig = fileSignature(sessionFile);
        const prior = index.files[sessionFile];
        let parsed;
        if (prior?.sig === sig && prior.summary?.hash === entry.name &&
            Array.isArray(prior.summary.steps) && Array.isArray(prior.summary.permToolCalls)) {
          current[sessionFile] = prior;
          parsed = parsedFileCache.get(sessionFile);
          if (parsed?.sig === sig) parsed = parsed.summary;
          else {
            parsed = {...prior.summary, turnPrompts: {}, previewFile: sessionFile, previewRefs: prior.refs};
          }
        } else {
          parsed = parseSessionFile(sessionFile, entry.name);
          if (file) current[sessionFile] = compactSession(parsed, sig);
          changed = true;
        }
        list.push(parsed);
        if (parsed.id && !byKey.has(parsed.id)) byKey.set(parsed.id, parsed);
        if (parsed.hash && !byKey.has(parsed.hash)) byKey.set(parsed.hash, parsed);
        if (parsed.id) {
          const h = sha256Hex(parsed.id);
          if (!byKey.has(h)) byKey.set(h, parsed);
        }
      } catch {
        // skip corrupted session
      }
    }
  }

  if (file && (changed || Object.keys(index.files).length !== list.length)) {
    index.files = current;
    saveIndex(file, index);
  }
  return {
    list,
    find(...candidates) {
      for (const c of candidates) {
        if (!c) continue;
        if (byKey.has(c)) return byKey.get(c);
        const h = sha256Hex(c);
        if (byKey.has(h)) return byKey.get(h);
      }
      return null;
    },
  };
}

function withPreviews(session) {
  const src = session.previewSource;
  if (!src || !src.previewRefs) return session;
  try {
    const prompts = readPreviews(src.previewFile, src.previewRefs, d => extractTextPreview(d.content));
    const steps = session.steps.map(step => prompts[step.turn]
      ? { ...step, promptPreview: prompts[step.turn] } : step);
    const turnPrompts = { ...session.turnPrompts, ...prompts };
    const { turnsList } = buildSessionRollups(steps, turnPrompts, session.title);
    return { ...session, steps, turnPrompts, turnsList };
  } catch { return session; }
}

// Selection and billing must agree on the owner of each alias. Never attribute
// a shared alias to an arbitrary chat based on its last update time.
function sessionIdResolver(sessions) {
  const owners = new Map();
  for (const session of sessions) {
    for (const alias of [session.acpSessionId, session.hash, ...(session.aliases || [])]) {
      if (!alias) continue;
      const shared = owners.has(alias) && owners.get(alias) !== session.id;
      owners.set(alias, shared ? null : session.id);
    }
  }
  for (const session of sessions) owners.set(session.id, session.id);
  return id => owners.get(id) || id;
}

// Scan metadata on each request, never rely on directory mtimes for appends.
function directoryStamp(dir, kind) {
  if (!dir) return [];
  try {
    const rows = [];
    for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
      if (kind === 'session' ? !entry.isDirectory() : !entry.name.endsWith(kind)) continue;
      const file = kind === 'session' ? path.join(dir, entry.name, 'session.jsonl') : path.join(dir, entry.name);
      rows.push(entry.name, fileSignature(file));
    }
    return rows;
  } catch { return null; }
}

let lastBase;
function sourceStamp(roots) {
  return sha256Hex(JSON.stringify([
    roots, roots.permSessionsDirs.map(dir => directoryStamp(dir,'session')),
    roots.traceDirs.map(dir => directoryStamp(dir,'.jsonl')),
    ...[roots.chatDbPath,roots.memoryDbPath].flatMap(file =>
      [fileSignature(file),file && fileSignature(file+'-wal')]),
    fileSignature(roots.modelBindingPath), fileSignature(roots.boxAgentLogPath),
    roots.traceArchivePath && fileSignature(path.join(path.dirname(roots.traceArchivePath),'trace-archive.json')),
  ]));
}

function sourceBase(roots, nowMs, stamp, archive) {
  if (lastBase?.stamp === stamp && lastBase.archive === archive) return lastBase;
  const base = fuseSessions(roots, nowMs);
  if (base.chatDb.error) return base;
  // Importing traces can itself publish a new archive.
  lastBase = {...base, stamp, archive:fileSignature(roots.traceArchivePath)};
  return lastBase;
}

function fuseSessions(roots, nowMs) {
  const chatDb = readLocalChatDb(roots.chatDbPath, roots.chatIndexPath);
  const permIndex = loadPermanentIndex(roots.permSessionsDirs, roots.permanentIndexPath);
  const profileIds = new Set([
    ...chatDb.sessions.flatMap(s => [s.id, s.acpSessionId, s.runtimeSessionId]),
    ...permIndex.list.map(s => s.id),
  ].filter(Boolean));
  const traceCatalog = loadTracesAndSyncArchive(roots.traceDirs, roots.traceArchivePath, nowMs, profileIds);
  const logData = readBoxAgentLog(roots.boxAgentLogPath);
  const envData = readEnvironmentSources(roots.modelBindingPath, roots.memoryDbPath);

  const sessions = [];
  const claimedPermHashes = new Set();
  const claimedIds = new Set();

  // 1. Primary Index: local-chat.sqlite3 sessions fused with Trace + Permanent JSONL
  for (const sqlSess of chatDb.sessions) {
    const candidates = [sqlSess.acpSessionId, sqlSess.runtimeSessionId, sqlSess.id].filter(Boolean);
    const traceRes = traceCatalog.resolveTrace(...candidates);
    const trace = traceRes.trace;
    const perm = permIndex.find(...candidates);

    if (perm?.hash) claimedPermHashes.add(perm.hash);
    if (perm?.id) claimedIds.add(perm.id);
    claimedIds.add(sqlSess.id);
    if (sqlSess.acpSessionId) claimedIds.add(sqlSess.acpSessionId);

    let steps = [];
    if (perm && perm.steps.length > 0) {
      steps = enrichStepsWithTraceAndSqlite(perm.steps, trace, sqlSess);
    } else if (trace && trace.calls.some((c) => !c.isError && c.callKind === 'main')) {
      steps = buildStepsFromTrace(trace, sqlSess.contextWindow);
    } else if (sqlSess.turns.length > 0) {
      steps = buildStepsFromSqlite(sqlSess);
    }

    const tokenLimit =
      trace?.meta?.contextWindow || sqlSess.contextWindow || perm?.tokenLimit || 0;
    for (const st of steps) {
      if (!st.tokenLimit && tokenLimit > 0) {
        st.tokenLimit = tokenLimit;
        st.contextPct =
          st.contextTokens > 0
            ? Number(Math.min(100, (st.contextTokens / tokenLimit) * 100).toFixed(1))
            : 0;
      }
    }

    const turnPrompts = { ...(perm?.turnPrompts || {}) };
    for (const st of sqlSess.turns) {
      if (st.promptPreview && !turnPrompts[st.turn]) turnPrompts[st.turn] = st.promptPreview;
    }

    const workspaceDir =
      sqlSess.workspaceDir || trace?.meta?.workspace || perm?.cwd || '';
    const displayTitle = sqlSess.title || perm?.title || safeBaseName(workspaceDir);
    const rollups = buildSessionRollups(steps, turnPrompts, displayTitle);

    const traceToolCalls = mergeTools(perm, trace);
    const fp =
      (sqlSess.acpSessionId && logData.fingerprintsBySession.get(sqlSess.acpSessionId)) ||
      logData.fingerprintsBySession.get(sqlSess.id) ||
      null;

    const toolCounts = new Map();
    const mcpCounts = new Map();
    for (const tc of traceToolCalls) {
      if (!tc.toolName) continue;
      if (tc.isMcp || tc.toolName.startsWith('mcp__')) incrementCount(mcpCounts, tc.toolName, 1);
      else incrementCount(toolCounts, tc.toolName, 1);
    }
    const topTools = toolCounts.size ? topCountList(toolCounts, 10) : perm?.topTools || [];
    const topMcp = mcpCounts.size ? topCountList(mcpCounts, 8) : perm?.topMcp || [];
    const usedSkills = Array.from(
      new Set([...(perm?.usedSkills || []), ...(fp?.filteredSkills || [])]),
    );

    const traceCalls = (trace?.calls || []).map((tc) => ({
      callId: tc.callId,
      turnId: tc.turnId,
      step: tc.step,
      timestamp: tc.timestampMs,
      model: tc.model,
      provider: tc.provider,
      callKind: tc.callKind,
      callKindLabel: tc.callKindLabel,
      hasToolCalls: tc.hasToolCalls,
      toolCallCount: tc.toolCallCount,
      tools: tc.tools || [],
      finishReason: tc.finishReason,
      isError: tc.isError,
      errorType: tc.errorType || '',
      promptTokens: tc.promptTokens,
      cachedTokens: tc.cachedTokens,
      cacheReported: tc.cacheReported,
      cacheHitPct: tc.cacheHitPct,
      completionTokens: tc.completionTokens,
      totalTokens: tc.totalTokens,
      ttfbMs: tc.ttfbMs,
      durationMs: tc.durationMs,
      genMs: tc.genMs,
      tokPerSec: tc.tokPerSec,
      overallTokPerSec: tc.overallTokPerSec,
      roleChars: tc.roleChars,
      nativeToolChars: tc.nativeToolChars,
      mcpToolChars: tc.mcpToolChars,
      toolCount: tc.toolCount,
      mcpToolCount: tc.mcpToolCount,
      thinkChars: tc.thinkChars,
      replyChars: tc.replyChars,
      bodyBytes: tc.bodyBytes, budgetBytes: tc.budgetBytes,
      imageCount: tc.imageCount,
    }));

    const latestMainTraceCall =
      [...traceCalls].reverse().find((c) => !c.isError && c.callKind === 'main') || null;

    sessions.push({
      id: sqlSess.id,
      previewSource: perm?.previewFile ? perm : null,
      aliases: [perm?.id, sqlSess.runtimeSessionId].filter(Boolean),
      activity: sqlSess.activity,
      children: perm?.children, compactions: perm?.compactions, turnEnds: trace?.turnEnds,
      acpSessionId: sqlSess.acpSessionId || trace?.meta?.acpSessionId || '',
      hash: perm?.hash || sha256Hex(sqlSess.id),
      title: displayTitle,
      cwd: workspaceDir,
      workspaceName: safeBaseName(workspaceDir),
      chatType: sqlSess.chatType,
      modelLabel: sqlSess.modelLabel,
      customModel: sqlSess.customModel,
      routingMode: sqlSess.routingMode,
      executionProfile: trace?.meta?.executionProfile || '',
      traceSource: traceRes.source || (perm ? 'permanent' : 'sqlite'),
      createdAt: sqlSess.createdAtMs || perm?.createdAt || trace?.createdAtMs || nowMs,
      updatedAt:
        Math.max(
          sqlSess.lastChattedAtMs || 0,
          sqlSess.updatedAtMs || 0,
          perm?.updatedAt || 0,
          trace?.updatedAtMs || 0,
        ) || nowMs,
      turnCount: Math.max(
        rollups.turnsList.length,
        sqlSess.turns.length,
        perm?.turnCount || 0,
      ),
      stepCount: steps.length,
      toolCallCount: Math.max(traceToolCalls.length, perm?.toolCallCount || 0),
      subAgentCalls: perm?.subAgentCalls || 0,
      topTools,
      topMcp,
      usedSkills,
      turnPrompts,
      traceCalls,
      toolCalls: traceToolCalls,
      traceErrors: trace?.errors || [],
      completionChecks: trace?.completionChecks || [],
      routingEvents: trace?.routingEvents || [],
      routingCount: trace?.routingCount || 0,
      fingerprint: fp,
      traceMeta: trace?.meta || null,
      latestMainTraceCall,
      latestRequestBudget: perm?.latestRequestBudget || null,
      models: rollups.models.length
        ? rollups.models
        : sqlSess.model
          ? [sqlSess.model]
          : [],
      activeModel:
        rollups.activeModel !== 'unknown'
          ? rollups.activeModel
          : sqlSess.model || envData.defaultModel || 'unknown',
      tokenLimit,
      compactLimitTokens: trace?.meta?.contextTokenLimit || 0,
      contextTokens: rollups.contextTokens,
      contextPct: rollups.contextPct,
      lastTokPerSec: rollups.lastTokPerSec,
      avgTokPerSec: rollups.avgTokPerSec,
      lastTtfbMs: rollups.lastTtfbMs,
      avgTtfbMs: rollups.avgTtfbMs,
      lastDurationMs: rollups.lastDurationMs,
      slowestStepMs: rollups.slowestStepMs,
      promptTokens: rollups.promptTokens,
      completionTokens: rollups.completionTokens,
      totalTokens: rollups.totalTokens,
      cachedTokens: rollups.cachedTokens,
      reportedCachePromptTokens: rollups.reportedCachePromptTokens,
      cacheReported: rollups.cacheReported,
      cacheHitPct: rollups.cacheHitPct,
      reasoningTokens: rollups.reasoningTokens,
      steps,
      turnsList: rollups.turnsList,
      modelBreakdown: rollups.modelBreakdown,
    });
  }

  // 2. Fallback: Standalone permanent session.jsonl sessions not present in local-chat.sqlite3
  for (const perm of permIndex.list) {
    if (claimedPermHashes.has(perm.hash) || claimedIds.has(perm.id)) continue;
    const traceRes = traceCatalog.resolveTrace(perm.id, perm.hash);
    const trace = traceRes.trace;
    const steps = !perm.steps.length && trace
      ? buildStepsFromTrace(trace, perm.tokenLimit)
      : enrichStepsWithTraceAndSqlite(perm.steps, trace, null);
    const rollups = buildSessionRollups(steps, perm.turnPrompts, perm.title);
    const traceCalls = (trace?.calls || []).map((tc) => ({
      ...tc,
      timestamp: tc.timestampMs,
    }));
    const latestMainTraceCall =
      [...traceCalls].reverse().find((c) => !c.isError && c.callKind === 'main') || null;
    const traceToolCalls = mergeTools(perm, trace);

    sessions.push({
      id: perm.id,
      previewSource: perm.previewFile ? perm : null,
      children: perm.children, compactions: perm.compactions, turnEnds: trace?.turnEnds,
      acpSessionId: trace?.meta?.acpSessionId || perm.id,
      hash: perm.hash,
      title: perm.title,
      cwd: perm.cwd,
      workspaceName: perm.workspaceName,
      chatType: 'local_agent',
      modelLabel: '',
      routingMode: '',
      executionProfile: trace?.meta?.executionProfile || '',
      traceSource: traceRes.source || 'permanent',
      createdAt: perm.createdAt,
      updatedAt: Math.max(perm.updatedAt, trace?.updatedAtMs || 0),
      turnCount: perm.turnCount,
      stepCount: steps.length,
      toolCallCount: Math.max(traceToolCalls.length, perm.toolCallCount),
      subAgentCalls: perm.subAgentCalls,
      topTools: perm.topTools,
      topMcp: perm.topMcp,
      usedSkills: perm.usedSkills,
      turnPrompts: perm.turnPrompts,
      traceCalls,
      toolCalls: traceToolCalls,
      traceErrors: trace?.errors || [],
      completionChecks: trace?.completionChecks || [],
      routingEvents: trace?.routingEvents || [],
      routingCount: trace?.routingCount || 0,
      fingerprint: logData.fingerprintsBySession.get(perm.id) || null,
      traceMeta: trace?.meta || null,
      latestMainTraceCall,
      latestRequestBudget: perm.latestRequestBudget || null,
      models: rollups.models,
      activeModel: rollups.activeModel,
      tokenLimit: trace?.meta?.contextWindow || rollups.tokenLimit,
      compactLimitTokens: trace?.meta?.contextTokenLimit || 0,
      contextTokens: rollups.contextTokens,
      contextPct: rollups.contextPct,
      lastTokPerSec: rollups.lastTokPerSec,
      avgTokPerSec: rollups.avgTokPerSec,
      lastTtfbMs: rollups.lastTtfbMs,
      avgTtfbMs: rollups.avgTtfbMs,
      lastDurationMs: rollups.lastDurationMs,
      slowestStepMs: rollups.slowestStepMs,
      promptTokens: rollups.promptTokens,
      completionTokens: rollups.completionTokens,
      totalTokens: rollups.totalTokens,
      cachedTokens: rollups.cachedTokens,
      reportedCachePromptTokens: rollups.reportedCachePromptTokens,
      cacheReported: rollups.cacheReported,
      cacheHitPct: rollups.cacheHitPct,
      reasoningTokens: rollups.reasoningTokens,
      steps,
      turnsList: rollups.turnsList,
      modelBreakdown: rollups.modelBreakdown,
    });
  }

  sessions.sort((a, b) => b.updatedAt - a.updatedAt);

  return { sessions, resolveId: sessionIdResolver(sessions), chatDb, permIndex,
    traceCatalog, logData, envData, snapshots: new Map(), badgeRanges: new Map(), expiries: new Map() };
}

// Time itself can change the result even without a write: local midnight,
// future timestamps, stale logs and events leaving a rolling window.
function validUntil(base, range, now) {
  const cached = base.expiries.get(range);
  if (cached && cached.from <= now && cached.expiry > now) return cached.expiry;
  const midnight = new Date(now);
  midnight.setHours(24,0,0,0);
  let expiry = midnight.getTime();
  const span = now - resolveRangeStartMs(range, now);
  const rolling = range === '7d' || range === '30d';
  function visit(t) {
    if (t > now) expiry = Math.min(expiry,t);
    else if (rolling && t + span >= now) expiry = Math.min(expiry,t + span + 1);
  }
  for (const session of base.sessions) {
    for (const s of session.steps) visit(s.timestamp);
    for (const c of session.traceCalls) visit(c.timestamp);
    for (const t of session.toolCalls) visit(t.timestampMs);
    for (const skill of session.activity?.skills || []) visit(skill.timestamp);
    for (const file of session.activity?.files || []) for (const rev of file) visit(rev.timestamp);
  }
  const staleAt = base.logData.lastEventMs + 86400001;
  if (staleAt > now) expiry = Math.min(expiry, staleAt);
  base.expiries.set(range, {from: now, expiry});
  return expiry;
}

/**
 * Scan all 6 local telemetry sources and build a unified snapshot.
 */
export function buildDashboardSnapshot({
  search = '',
  includeAnalytics = true,
  pillOnly = false,
  range = '7d',
  sessionId = '',
  liveTurns = undefined,
  sessionPoints = undefined,
  boxAgentHome = '',
  raccoonRoot = '',
  dataDir = '',
  nowMs = Date.now(),
} = {}) {
  const validRange = ['today', '7d', '30d', 'all'].includes(range) ? range : '7d';
  const roots = resolveTelemetryRoots({ boxAgentHome, raccoonRoot, dataDir });
  const requestedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  const stamp = sourceStamp(roots);
  const archive = fileSignature(roots.traceArchivePath);
  const ledger = fileSignature(roots.pointsLedgerPath);
  const points = requestedSessionId && Number.isFinite(sessionPoints) && sessionPoints >= 0
    ? sessionPoints : null;
  const key = sha256Hex(JSON.stringify([validRange, requestedSessionId, points, liveTurns,
    pillOnly, includeAnalytics, search, directoryStamp(roots.leveldbDir,'.log'), fileSignature(roots.leveldbDir)]));
  // A badge may be the only request after restarting the stdio process.
  // Validate every source and host input before loading the much larger indexes.
  const badgeFile = pillOnly && roots.badgeIndexPath;
  if (badgeFile && !lastBase) {
    const hit = readLastBadge(badgeFile, {key, stamp, archive, ledger}, nowMs);
    if (hit) return hit;
  }
  const base = sourceBase(roots, nowMs, stamp, archive);
  const cached = base.snapshots.get(key);
  if (cached && cached.ledger === ledger && cached.result.generatedAt <= nowMs && nowMs < cached.expiry)
    return {...cached.result, generatedAt: nowMs};

  const selectedId = base.resolveId(requestedSessionId);
  const hostExactPoints = points === null ? null : {sessionId:selectedId, points};
  const result = collectSnapshot(base, {roots, validRange, requestedSessionId, selectedId,
    hostExactPoints, liveTurns, pillOnly, includeAnalytics, search, nowMs});
  if (!pillOnly) result.revision = sha256Hex(JSON.stringify([search, {...result, generatedAt: undefined}])).slice(0,24);
  const entry = {result, ledger:fileSignature(roots.pointsLedgerPath), expiry:validUntil(base,validRange,nowMs)};
  remember(base.snapshots, key, entry, 6);
  if (badgeFile && base.stamp && result.selectedSession) {
    // Never persist liveTurns, step objects, messages or the full app response.
    saveIndex(badgeFile, {version:1, stamp, archive:base.archive, key, ...entry});
  }
  return result;
}

let lastBadge;
function readLastBadge(file, expected, now) {
  try {
    if (lastBadge?.file !== file) lastBadge = {file, value:JSON.parse(fs.readFileSync(file,'utf8'))};
    const entry = lastBadge.value;
    if (entry?.version !== 1 || !entry.result?.overview ||
        !Array.isArray(entry.result.contextBreakdown?.segments) ||
        !(entry.result.generatedAt <= now && now < entry.expiry)) return;
    if (Object.entries(expected).every(([k,v]) => entry[k] === v))
      return {...entry.result, generatedAt:now};
  } catch { /* A missing or invalid badge is a cache miss. */ }
}

// The badge has exactly two historical comparisons. Cache the contribution
// from other sessions so a live turn never rebuilds their rankings or charts.
function badgeRange(base, index, selected, range, now) {
  const start = resolveRangeStartMs(range, now);
  function add(out, session) {
    for (const step of session.steps) {
      if (step.timestamp < start || step.timestamp > now) continue;
      out.cached += step.cachedTokens;
      if (step.cacheReported) {
        out.reported = true;
        out.prompt += step.promptTokens;
      }
      const ms = generationMs(step);
      if (ms > 0 && step.completionTokens > 0) {
        out.ms += ms;
        out.tokens += step.completionTokens;
      }
    }
  }
  const key = range + ':' + index;
  let prior = base.badgeRanges.get(key);
  if (!prior || now < prior.from || now >= prior.expiry) {
    prior = {from: now, expiry: validUntil(base, range, now),
      ms:0, tokens:0, cached:0, prompt:0, reported:false};
    base.sessions.forEach((session, i) => { if (i !== index) add(prior, session); });
    remember(base.badgeRanges, key, prior, 8);
  }
  const totals = {...prior};
  if (selected && base.sessions[index]) add(totals, selected);
  return {
    rangeAvgTokPerSec: totals.ms ? Number((totals.tokens / (totals.ms / 1000)).toFixed(1)) : 0,
    cacheHitPct: calcCacheHitPct(totals.cached, totals.prompt, totals.reported),
  };
}

function generationMs(step) {
  return typeof step.ttfbMs === 'number' && step.ttfbMs > 0 && step.durationMs > step.ttfbMs
    ? step.durationMs - step.ttfbMs : step.durationMs;
}

function collectSnapshot(base, {roots, validRange, requestedSessionId, selectedId,
  hostExactPoints, liveTurns, pillOnly, includeAnalytics, search, nowMs}) {
  const { chatDb, permIndex, traceCatalog, logData, envData, resolveId } = base;
  const lsPoints = readLocalStoragePoints(roots.leveldbDir, roots.pointsLedgerPath, hostExactPoints, resolveId);
  const sessions = base.sessions.slice();
  const index = requestedSessionId ? sessions.findIndex(s => s.id === selectedId)
    : Math.max(0,sessions.findIndex(s => s.stepCount > 0 || s.traceCalls.length > 0));
  const attach = session => ({
    ...session,
    pointsExact: Object.hasOwn(lsPoints.exactBySession, session.id),
    points: lsPoints.pointsBySession[session.id] ?? 0,
  });
  if (!pillOnly) {
    for (let i = 0; i < sessions.length; i++) {
      const needPreview = i === index || search;
      sessions[i] = attach(needPreview ? withPreviews(sessions[i]) : sessions[i]);
    }
  }
  let chosen = null;
  if (sessions[index]) {
    const selected = pillOnly ? attach(sessions[index]) : sessions[index];
    chosen = reconcileSessionWithLiveTurns(selected, liveTurns);
    sessions[index] = chosen;
  } else if (requestedSessionId) {
    chosen = buildEphemeralSessionFromLiveTurns(requestedSessionId, liveTurns, lsPoints, envData, nowMs);
  }
  if (chosen && !pillOnly) {
    // Decoration mutates turns; never let one request contaminate the shared base.
    chosen = {...chosen, turnsList: chosen.turnsList.map(t => ({...t, steps:t.steps.map(s => ({...s}))}))};
    decorateTurns(chosen);
    allocateSessionPoints(chosen);
  }
  const insights = chosen ? sessionInsights(chosen) : null;
  const lastStep = chosen && chosen.steps.length ? chosen.steps[chosen.steps.length - 1] : null;
  const contextBreakdown = chosen
    ? buildContextBreakdown(
        lastStep,
        chosen.latestMainTraceCall,
        chosen.fingerprint,
        chosen.traceMeta,
        chosen.tokenLimit,
      )
    : buildContextBreakdown(null);

  const sessionTraceCalls = chosen?.traceCalls?.length || chosen?.stepCount || 0;
  const sessionErrorCalls = (chosen?.traceErrors || []).filter(e => !/cancel/i.test(e.errorType)).length;
  const sessionBackgroundCalls = chosen?.traceCalls?.length
    ? chosen.traceCalls.filter((c) => !c.isError && c.callKind !== 'main').length
    : 0;

  // The client may know the billing total before the chat or its first step is on disk.
  const confirmedPoints = lsPoints.exactBySession[chosen?.id || requestedSessionId];
  const confirmedSessionCount = Object.keys(lsPoints.exactBySession).length;
  const sessionOverview = {
    activeModel: chosen?.activeModel || (requestedSessionId ? '' : envData.defaultModel) || 'N/A',
    modelLabel: chosen?.modelLabel || '',
    customModel: Boolean(chosen?.customModel),
    lastTokPerSec: chosen?.lastTokPerSec || 0,
    sessionAvgTokPerSec: chosen?.avgTokPerSec || 0,
    lastTtfbMs: chosen?.lastTtfbMs ?? null,
    avgTtfbMs: chosen?.avgTtfbMs ?? null,
    lastDurationMs: chosen?.lastDurationMs || 0,
    contextTokens: contextBreakdown.total || chosen?.contextTokens || 0,
    tokenLimit: contextBreakdown.limit || chosen?.tokenLimit || 0,
    contextPct: contextBreakdown.pct ?? chosen?.contextPct ?? 0,
    compactLimitTokens: contextBreakdown.compactLimitTokens || 0,
    compactLimitPct: contextBreakdown.compactLimitPct,
    remainingToCompactTokens: contextBreakdown.remainingToCompactTokens,
    sessionTokens: chosen?.totalTokens || 0,
    sessionPromptTokens: chosen?.promptTokens || 0,
    sessionCompletionTokens: chosen?.completionTokens || 0,
    sessionCachedTokens: chosen?.cachedTokens || 0,
    sessionCacheReported: chosen?.cacheReported || false,
    sessionCacheHitPct: chosen?.cacheHitPct ?? null,
    sessionReasoningTokens: chosen?.reasoningTokens || 0,
    sessionTurns: chosen?.turnCount || 0,
    sessionSteps: chosen?.stepCount || 0,
    sessionTraceCalls,
    sessionErrorCalls,
    sessionBackgroundCalls,
    sessionToolCalls: chosen?.toolCallCount || 0,
    sessionPoints: chosen?.points ?? (Number.isFinite(confirmedPoints) ? confirmedPoints : 0),
    sessionPointsExact: Number.isFinite(confirmedPoints),
    sessionPointsCached: Number.isFinite(confirmedPoints) && !hostExactPoints,
    availablePoints: lsPoints.availablePoints,
    enterpriseTopupPoints: lsPoints.enterpriseTopupPoints ?? null,
    totalTrackedPoints: lsPoints.totalTrackedPoints || 0,
    confirmedSessionCount,
    sessionBackgroundTokens: insights?.backgroundTokens ?? null,
    traceSource: chosen?.traceSource || 'none',
  };
  if (pillOnly) {
    return {
      generatedAt: nowMs,
      overview: { ...sessionOverview, ...badgeRange(base, index, chosen, validRange, nowMs) },
      contextBreakdown,
      selectedSession: chosen ? {
        title: chosen.title, workspaceName: chosen.workspaceName,
        steps: lastStep ? [{completionTokens: lastStep.completionTokens}] : [],
      } : null,
    };
  }
  const startMs = resolveRangeStartMs(validRange, nowMs);
  const analytics = includeAnalytics ? rangeInsights(sessions, startMs, nowMs, dayKey) : undefined;
  const dailyMap = new Map();
  const modelMap = new Map();
  const workspaceMap = new Map();
  const rangeToolMap = new Map();
  const sessionRankingRaw = [];

  let rangePromptTokens = 0;
  let rangeCompletionTokens = 0;
  let rangeTotalTokens = 0;
  let rangeCachedTokens = 0;
  let rangeReportedCachePromptTokens = 0;
  let rangeCacheReported = false;
  let rangeReasoningTokens = 0;
  let rangeSteps = 0;
  let rangeSpeedTokens = 0;
  let rangeSpeedMs = 0;
  let rangeTtfbSum = 0;
  let rangeTtfbCount = 0;
  let rangeToolCalls = 0;
  let rangePoints = 0;
  let rangeConfirmed = 0;
  let rangePointsKnown = 0;
  let slowestStepMs = 0;
  const rangeSessionIds = new Set();

  for (const sess of sessions) {
    const pointsKnown = sess.pointsExact || sess.points > 0;
    const confirmedZero = sess.pointsExact && sess.points === 0;
    let sessInRange = false;
    let sessInRangeSteps = 0;
    let sessInRangePromptTokens = 0;
    let sessInRangeCompletionTokens = 0;
    let sessInRangeTokens = 0;
    let sessInRangeCachedTokens = 0;
    let sessInRangeReportedCachePromptTokens = 0;
    let sessInRangeCacheReported = false;
    let sessInRangeUpdatedAt = 0;
    const sessModelTokensInRange = new Map();
    for (const st of sess.steps) {
      if (st.timestamp < startMs || st.timestamp > nowMs) continue;
      sessInRange = true;
      sessInRangeSteps += 1;
      sessInRangePromptTokens += st.promptTokens;
      sessInRangeCompletionTokens += st.completionTokens;
      sessInRangeTokens += st.totalTokens;
      sessInRangeCachedTokens += st.cachedTokens;
      if (st.cacheReported) {
        sessInRangeCacheReported = true;
        sessInRangeReportedCachePromptTokens += st.promptTokens;
      }
      if (st.timestamp > sessInRangeUpdatedAt) {
        sessInRangeUpdatedAt = st.timestamp;
      }
      rangeSessionIds.add(sess.id);
      rangeSteps += 1;
      rangePromptTokens += st.promptTokens;
      rangeCompletionTokens += st.completionTokens;
      rangeTotalTokens += st.totalTokens;
      rangeCachedTokens += st.cachedTokens;
      if (st.cacheReported) {
        rangeCacheReported = true;
        rangeReportedCachePromptTokens += st.promptTokens;
      }
      rangeReasoningTokens += st.reasoningTokens;
      if (!sess.toolCalls.length) rangeToolCalls += st.tools.length;
      if (st.durationMs > slowestStepMs) slowestStepMs = st.durationMs;
      if (typeof st.ttfbMs === 'number' && st.ttfbMs >= 0) {
        rangeTtfbSum += st.ttfbMs;
        rangeTtfbCount += 1;
      }
      const genMs = generationMs(st);
      if (genMs > 0 && st.completionTokens > 0) {
        rangeSpeedTokens += st.completionTokens;
        rangeSpeedMs += genMs;
      }

      const dk = dayKey(st.timestamp || sess.updatedAt);
      const dayRow = dailyMap.get(dk) || {
        date: dk,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        steps: 0,
      };
      dayRow.promptTokens += st.promptTokens;
      dayRow.completionTokens += st.completionTokens;
      dayRow.totalTokens += st.totalTokens;
      dayRow.cachedTokens += st.cachedTokens;
      dayRow.reportedInput = (dayRow.reportedInput || 0) + (st.cacheReported ? st.promptTokens : 0);
      dayRow.steps += 1;
      dailyMap.set(dk, dayRow);

      const mKey = st.model || 'unknown';
      sessModelTokensInRange.set(mKey, (sessModelTokensInRange.get(mKey) || 0) + st.totalTokens);
      const mRow = modelMap.get(mKey) || {
        model: mKey,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        reportedCachePromptTokens: 0,
        cacheReported: false,
        reasoningTokens: 0,
        steps: 0,
        speedTokens: 0,
        speedMs: 0,
        points: 0,
        allZero: true,
      };
      mRow.allZero &&= confirmedZero;
      mRow.promptTokens += st.promptTokens;
      mRow.completionTokens += st.completionTokens;
      mRow.totalTokens += st.totalTokens;
      mRow.cachedTokens += st.cachedTokens;
      if (st.cacheReported) {
        mRow.cacheReported = true;
        mRow.reportedCachePromptTokens += st.promptTokens;
      }
      mRow.reasoningTokens += st.reasoningTokens;
      mRow.steps += 1;
      if (genMs > 0 && st.completionTokens > 0) {
        mRow.speedTokens += st.completionTokens;
        mRow.speedMs += genMs;
      }
      modelMap.set(mKey, mRow);

      const wKey = sess.cwd || sess.workspaceName || 'Unknown Workspace';
      const wRow = workspaceMap.get(wKey) || {
        workspace: sess.workspaceName,
        cwd: sess.cwd,
        sessionIds: new Set(),
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        reportedCachePromptTokens: 0,
        cacheReported: false,
        steps: 0,
        speedTokens: 0,
        speedMs: 0,
        points: 0,
        allZero: true,
      };
      wRow.allZero &&= confirmedZero;
      wRow.sessionIds.add(sess.id);
      wRow.promptTokens += st.promptTokens;
      wRow.completionTokens += st.completionTokens;
      wRow.totalTokens += st.totalTokens;
      wRow.cachedTokens += st.cachedTokens;
      if (st.cacheReported) {
        wRow.cacheReported = true;
        wRow.reportedCachePromptTokens += st.promptTokens;
      }
      wRow.steps += 1;
      if (genMs > 0 && st.completionTokens > 0) {
        wRow.speedTokens += st.completionTokens;
        wRow.speedMs += genMs;
      }
      workspaceMap.set(wKey, wRow);
    }

    if (sessInRange) {
      // A session balance is cumulative. Only the share in this interval is attributable.
      const complete = sessInRangeSteps === sess.steps.length;
      const fraction = complete ? 1 : sess.totalTokens > 0 ? sessInRangeTokens / sess.totalTokens : 0;
      const sPts = Number(sess.points || 0) * fraction;
      if (sess.pointsExact && complete) rangeConfirmed += sPts;
      if (pointsKnown) rangePointsKnown++;
      for (const st of sess.steps) {
        if (st.timestamp < startMs || st.timestamp > nowMs) continue;
        const day = dailyMap.get(dayKey(st.timestamp || sess.updatedAt));
        if (day && sess.totalTokens && pointsKnown)
          day.points = (day.points || 0) + sess.points * st.totalTokens / sess.totalTokens;
      }
      rangePoints += sPts;
      if (sPts > 0) {
        const wKey = sess.cwd || sess.workspaceName || 'Unknown Workspace';
        const wRow = workspaceMap.get(wKey);
        if (wRow) wRow.points += sPts;
        if (sessInRangeTokens > 0) {
          for (const [mKey, mTok] of sessModelTokensInRange.entries()) {
            const mRow = modelMap.get(mKey);
            if (mRow) mRow.points += (sPts * mTok) / sessInRangeTokens;
          }
        }
      }
      for (const tc of sess.toolCalls || []) {
        if (tc.timestampMs && (tc.timestampMs < startMs || tc.timestampMs > nowMs)) continue;
        rangeToolCalls++;
        const name = tc.toolName || 'unknown';
        const toolKey = JSON.stringify([tc.serverName || '', name]);
        const row = rangeToolMap.get(toolKey) || {
          toolName: name,
          serverName: tc.serverName || null,
          isMcp: Boolean(tc.isMcp || name.startsWith('mcp__')),
          count: 0,
          errorCount: 0,
          totalDurationMs: 0, outputChars: 0, parallelCount: 0,
        };
        row.count += 1;
        if (!tc.success || tc.error) row.errorCount += 1;
        row.totalDurationMs += Number(tc.durationMs || 0);
        row.outputChars += Number(tc.outputChars || 0);
        if (tc.parallel) row.parallelCount++;
        rangeToolMap.set(toolKey, row);
      }

      sessionRankingRaw.push({
        id: sess.id,
        hash: sess.hash,
        title: sess.title,
        workspaceName: sess.workspaceName,
        totalTokens: sessInRangeTokens,
        promptTokens: sessInRangePromptTokens,
        completionTokens: sessInRangeCompletionTokens,
        cachedTokens: sessInRangeCachedTokens,
        cacheReported: sessInRangeCacheReported,
        cacheHitPct: calcCacheHitPct(
          sessInRangeCachedTokens,
          sessInRangeReportedCachePromptTokens,
          sessInRangeCacheReported,
        ),
        steps: sessInRangeSteps,
        points: +sPts.toFixed(2), pointsKnown, pointsExact: confirmedZero || (complete && sess.pointsExact),
        updatedAt: sessInRangeUpdatedAt || sess.updatedAt,
      });
    }
  }

  for (const day of dailyMap.values()) {
    day.cacheHitPct = calcCacheHitPct(day.cachedTokens, day.reportedInput, day.reportedInput > 0);
  }
  const dailySeries = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  const sessionRanking = sessionRankingRaw
    .sort((a, b) => b.totalTokens - a.totalTokens || b.updatedAt - a.updatedAt)
    .slice(0, 20);

  const modelRanking = Array.from(modelMap.values())
    .map((m) => ({
      model: m.model,
      promptTokens: m.promptTokens,
      completionTokens: m.completionTokens,
      totalTokens: m.totalTokens,
      cachedTokens: m.cachedTokens,
      cacheReported: m.cacheReported,
      cacheHitPct: calcCacheHitPct(m.cachedTokens, m.reportedCachePromptTokens, m.cacheReported),
      reasoningTokens: m.reasoningTokens,
      steps: m.steps,
      points: +m.points.toFixed(2),
      pointsKnown: m.points > 0 || m.allZero,
      pointsExact: m.allZero,
      avgTokPerSec:
        m.speedMs > 0 && m.speedTokens > 0
          ? Number((m.speedTokens / (m.speedMs / 1000)).toFixed(1))
          : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const workspaceRanking = Array.from(workspaceMap.values())
    .map((w) => ({
      workspace: w.workspace,
      cwd: w.cwd,
      sessions: w.sessionIds.size,
      promptTokens: w.promptTokens,
      completionTokens: w.completionTokens,
      totalTokens: w.totalTokens,
      cachedTokens: w.cachedTokens,
      cacheReported: w.cacheReported,
      cacheHitPct: calcCacheHitPct(w.cachedTokens, w.reportedCachePromptTokens, w.cacheReported),
      steps: w.steps,
      points: +w.points.toFixed(2),
      pointsKnown: w.points > 0 || w.allZero,
      pointsExact: w.allZero,
      avgTokPerSec:
        w.speedMs > 0 && w.speedTokens > 0
          ? Number((w.speedTokens / (w.speedMs / 1000)).toFixed(1))
          : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const toolRanking = Array.from(rangeToolMap.values())
    .map((t) => ({
      toolName: t.toolName,
      serverName: t.serverName,
      isMcp: t.isMcp,
      count: t.count,
      errorCount: t.errorCount, outputChars: t.outputChars, parallelCount: t.parallelCount,
      avgDurationMs: t.count > 0 ? Math.round(t.totalDurationMs / t.count) : 0,
    }))
    .sort((a, b) => b.count - a.count || b.avgDurationMs - a.avgDurationMs)
    .slice(0, 20);

  const rangeAvgTokPerSec =
    rangeSpeedMs > 0 && rangeSpeedTokens > 0
      ? Number((rangeSpeedTokens / (rangeSpeedMs / 1000)).toFixed(1))
      : 0;
  const cacheHitPct = calcCacheHitPct(
    rangeCachedTokens,
    rangeReportedCachePromptTokens,
    rangeCacheReported,
  );
  const rangeAvgTtfbMs = rangeTtfbCount > 0 ? Math.round(rangeTtfbSum / rangeTtfbCount) : null;

  const query = String(search || '').trim().slice(0, 96).toLowerCase();
  const contains = text => String(text || '').toLowerCase().includes(query);
  const matches = !query ? [] : sessions.filter(s =>
    contains(s.title) || contains(s.cwd) || s.turnsList.some(t => contains(t.promptPreview)) ||
    s.activity?.files.some(revs => revs.some(f => contains(f.name)))
  ).slice(0, 30).map(({ id, title, workspaceName, totalTokens }) => ({ id, title, workspaceName, totalTokens }));
  const diagnostics = {
    sources: [
      {
        key: 'chatDb',
        label: '桌面聊天主库 (SQLite)',
        exists: chatDb.exists,
        detail: chatDb.exists
          ? chatDb.error
            ? `只读异常: ${chatDb.error}`
            : `${chatDb.sessions.length} 会话`
          : hasSqliteSupport()
            ? '未发现数据库'
            : 'Node 无 sqlite 模块',
      },
      {
        key: 'trace',
        label: 'Agent Trace + 归档',
        exists: traceCatalog.liveCount > 0 || traceCatalog.archivedCount > 0,
        detail: `实时 ${traceCatalog.liveCount} · 归档 ${traceCatalog.archivedCount}`,
      },
      {
        key: 'permanent',
        label: '永久会话日志 (session.jsonl)',
        exists: permIndex.list.length > 0,
        detail: `${permIndex.list.length} 个会话文件`,
      },
      {
        key: 'points',
        label: '本地余额缓存',
        exists: lsPoints.availablePoints !== null,
        detail: (() => {
          const base =
            lsPoints.availablePoints !== null
              ? `余额 ${lsPoints.availablePoints} 点`
              : lsPoints.exists
                ? '当前日志中没有余额'
                : '未找到余额缓存目录';
          return confirmedSessionCount > 0 ? `${base} · 已确认 ${confirmedSessionCount} 个会话的点数` : base;
        })(),
      },
      {
        key: 'boxLog',
        label: '运行日志 · ' + (path.basename(roots.boxAgentLogPath) || 'Agent'),
        lastEventMs: logData.lastEventMs || null,
        stale: Boolean(logData.lastEventMs && nowMs - logData.lastEventMs > 86400000),
        exists: logData.exists,
        detail: logData.exists
          ? `指纹 ${logData.fingerprintsBySession.size} · 路由 ${logData.routingDecisions.length}`
          : '未发现日志',
      },
      {
        key: 'env',
        label: '路由池 & 记忆引擎 V2',
        exists: envData.bindingExists || envData.memoryV2.exists,
        detail: `路由池 ${envData.routingPool.length} 模型 · 记忆经验 ${envData.memoryV2.experienceJobsTotal}`,
      },
    ],
  };

  return {
    generatedAt: nowMs,
    boxAgentHome: roots.boxAgentHome,
    range: validRange,
    requestedSessionId,
    sessionFound: Boolean(chosen),
    overview: {
      ...sessionOverview,
      rangeAvgTokPerSec,
      slowestStepMs,
      rangePoints: +rangePoints.toFixed(2), rangeConfirmed: +rangeConfirmed.toFixed(2), rangePointsKnown,
      rangeAvgTtfbMs,
      sessionMainCalls: insights?.mainCalls || 0,
      lastTurnMs: chosen?.turnsList.at(-1)?.durationMs || null,
      rangePromptTokens,
      rangeCompletionTokens,
      rangeTotalTokens,
      rangeCachedTokens,
      rangeCacheReported,
      rangeReasoningTokens,
      cacheHitPct,
      rangeSteps,
      rangeToolCalls,
      rangeSessions: rangeSessionIds.size,
      totalSessionsDiscovered: sessions.length,
    },
    contextBreakdown,
    analytics, matches,
    dailySeries,
    modelRanking,
    workspaceRanking,
    toolRanking,
    sessionRanking,
    environment: {
      defaultModel: envData.defaultModel,
      routingPool: envData.routingPool,
      memoryV2: envData.memoryV2,
      routingDecisions: logData.routingDecisions,
      followUpCount: logData.followUpCount,
      injectedCount: logData.injectedCount,
    },
    diagnostics,
    sessions: sessions.slice(0, 60).map((s) => ({
      id: s.id,
      acpSessionId: s.acpSessionId,
      hash: s.hash,
      title: s.title,
      cwd: s.cwd,
      workspaceName: s.workspaceName,
      chatType: s.chatType,
      traceSource: s.traceSource,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      turnCount: s.turnCount,
      stepCount: s.stepCount,
      toolCallCount: s.toolCallCount,
      subAgentCalls: s.subAgentCalls,
      activeModel: s.activeModel,
      modelLabel: s.modelLabel,
      tokenLimit: s.tokenLimit,
      contextTokens: s.contextTokens,
      contextPct: s.contextPct,
      lastTokPerSec: s.lastTokPerSec,
      avgTokPerSec: s.avgTokPerSec,
      lastTtfbMs: s.lastTtfbMs,
      avgTtfbMs: s.avgTtfbMs,
      cacheReported: s.cacheReported,
      cacheHitPct: s.cacheHitPct,
      totalTokens: s.totalTokens,
      points: s.points,
    })),
    selectedSession: chosen
      ? {
          insights,
          id: chosen.id,
          acpSessionId: chosen.acpSessionId,
          hash: chosen.hash,
          title: chosen.title,
          cwd: chosen.cwd,
          workspaceName: chosen.workspaceName,
          chatType: chosen.chatType,
          modelLabel: chosen.modelLabel,
          routingMode: chosen.routingMode,
          executionProfile: chosen.executionProfile,
          traceSource: chosen.traceSource,
          points: chosen.points,
          createdAt: chosen.createdAt,
          updatedAt: chosen.updatedAt,
          activeModel: chosen.activeModel,
          tokenLimit: chosen.tokenLimit,
          compactLimitTokens: chosen.compactLimitTokens,
          contextTokens: chosen.contextTokens,
          contextPct: chosen.contextPct,
          avgTokPerSec: chosen.avgTokPerSec,
          lastTtfbMs: chosen.lastTtfbMs,
          avgTtfbMs: chosen.avgTtfbMs,
          turnCount: chosen.turnCount,
          stepCount: chosen.stepCount,
          traceCallCount: chosen.traceCalls.length,
          errorCallCount: chosen.traceErrors.length,
          toolCallCount: chosen.toolCallCount,
          subAgentCalls: chosen.subAgentCalls,
          cacheReported: chosen.cacheReported,
          cacheHitPct: chosen.cacheHitPct,
          promptTokens: chosen.promptTokens,
          completionTokens: chosen.completionTokens,
          cachedTokens: chosen.cachedTokens,
          reasoningTokens: chosen.reasoningTokens,
          totalTokens: chosen.totalTokens,
          topTools: chosen.topTools,
          topMcp: chosen.topMcp,
          usedSkills: chosen.usedSkills,
          completionChecks: chosen.completionChecks,
          routingEvents: chosen.routingEvents,
          latestRequestBudget: chosen.latestRequestBudget,
          modelBreakdown: chosen.modelBreakdown,
          turns: (chosen.turnsList || []).slice(-120).reverse(),
          steps: chosen.steps.slice(-250).reverse().map(toPublicStep),
          traceCalls: (chosen.traceCalls || []).slice(-250).reverse(),
          toolCalls: (chosen.toolCalls || []).slice(-200).reverse(),
        }
      : null,
  };
}
