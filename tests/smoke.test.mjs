import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildDashboardSnapshot, resolveBoxAgentHome } from '../src/collector.mjs';
import { MCP_APP_MIME_TYPE, PANEL_RESOURCE_URI } from '../src/mcp-server.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.dirname(TESTS_DIR);
const MCP_SERVER_PATH = path.join(PLUGIN_ROOT, 'src', 'mcp-server.mjs');

function makeTempBoxHome({ omitCache = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rum-test-'));
  const sessionDir = path.join(root, 'sessions', 'deadbeef01');
  fs.mkdirSync(sessionDir, { recursive: true });
  const now = Date.now();
  const usage1 = {
    prompt_tokens: 10_000,
    completion_tokens: 400,
    total_tokens: 10_400,
    ...(omitCache ? {} : { prompt_tokens_details: { cached_tokens: 2_000 } }),
  };
  const usage2 = {
    prompt_tokens: 4_000,
    completion_tokens: 250,
    total_tokens: 4_250,
    ...(omitCache ? {} : { prompt_tokens_details: { cached_tokens: 3_200 } }),
  };
  const lines = [
    {
      type: 'session',
      version: 1,
      id: '11111111-2222-4333-8444-555555555555',
      createdAt: now - 15_000,
      cwd: '/tmp/sample-workspace',
    },
    {
      type: 'session/title',
      seq: 0,
      time: now - 14_000,
      data: { turnId: 't1', title: '样本监控会话' },
    },
    {
      type: 'user/message',
      seq: 1,
      time: now - 12_000,
      data: { role: 'user', source: 'user', content: 'FIRST_TURN_USER_QUESTION' },
    },
    {
      type: 'request/header',
      seq: 2,
      time: now - 10_000,
      data: {
        turn: 1,
        step: 1,
        header: {
          config: { provider: 'openai', model: 'sn-deepseek-v4-1-flash-1017', maxOutputTokens: 8192 },
          system: 'SECRET_SYSTEM_PROMPT_TEXT_' + 'x'.repeat(3500),
          tools: [{ name: 'read_file' }, { name: 'mcp__demo__ping' }],
        },
      },
    },
    {
      type: 'request/context',
      seq: 3,
      time: now - 9_000,
      data: {
        turn: 1,
        step: 1,
        provider: 'openai',
        model: 'sn-deepseek-v4-1-flash-1017',
        tokenLimit: 100_000,
      },
    },
    {
      type: 'tool/call',
      seq: 4,
      time: now - 7_500,
      data: { turn: 1, step: 1, name: 'read_file' },
    },
    {
      type: 'assistant/message',
      seq: 5,
      time: now - 7_000,
      data: {
        turn: 1,
        step: 1,
        modelRound: 1,
        message: {
          role: 'assistant',
          content: 'SECRET_ASSISTANT_REPLY_TEXT',
          thinking: 'SECRET_THINKING_TEXT',
          tool_calls: [{ function: { name: 'read_file' } }],
          usage: usage1,
        },
        contextUsage: {
          contextTokens: 10_400,
          inputTokens: 10_000,
          outputTokens: 400,
          history: [{}, {}],
          tools: { read_file: '1', write_file: '1' },
        },
      },
    },
    {
      type: 'user/message',
      seq: 6,
      time: now - 6_000,
      data: { role: 'user', source: 'user', content: 'SECOND_TURN_COMPACTION_QUESTION' },
    },
    {
      type: 'request/context',
      seq: 7,
      time: now - 4_000,
      data: {
        turn: 2,
        step: 1,
        provider: 'openai',
        model: 'sn-qwen4-max',
        tokenLimit: 100_000,
      },
    },
    {
      type: 'assistant/message',
      seq: 8,
      time: now - 2_000,
      data: {
        turn: 2,
        step: 1,
        modelRound: 1,
        message: {
          role: 'assistant',
          content: 'SECRET_SECOND_REPLY',
          usage: usage2,
        },
        contextUsage: {
          contextTokens: 4_250,
          inputTokens: 4_000,
          outputTokens: 250,
        },
      },
    },
  ];
  fs.writeFileSync(
    path.join(sessionDir, 'session.jsonl'),
    lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    'utf8',
  );
  return root;
}

function makeSixSourceFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rum-6src-'));
  const boxHome = path.join(tmp, 'box-agent');
  const raccoonRoot = path.join(tmp, 'office-raccoon');
  const dataDir = path.join(tmp, 'plugin-data');
  fs.mkdirSync(path.join(boxHome, 'log', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(boxHome, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(boxHome, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(raccoonRoot, 'Local Storage', 'leveldb'), { recursive: true });
  fs.mkdirSync(path.join(raccoonRoot, 'memory'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const now = Date.now();
  const desktopId = 'aaaaaaaa-1111-4222-8333-444444444444';
  const acpId = 'bbbbbbbb-5555-4666-8777-888888888888';

  // Source 1: local-chat.sqlite3 (with different desktop session ID -> acpSessionId binding)
  const dbPath = path.join(raccoonRoot, 'local-chat.sqlite3');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', chat_type TEXT NOT NULL DEFAULT 'local_agent',
      available INTEGER NOT NULL DEFAULT 1, workspace_dir TEXT, created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL, last_chatted_at_ms INTEGER NOT NULL,
      user_message_count INTEGER NOT NULL DEFAULT 0, assistant_message_count INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
      role TEXT NOT NULL, type TEXT, turn_id TEXT, created_at_ms INTEGER, updated_at_ms INTEGER,
      active INTEGER NOT NULL DEFAULT 1, payload_json TEXT NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO sessions (id, title, chat_type, available, workspace_dir, created_at_ms, updated_at_ms, last_chatted_at_ms, user_message_count, assistant_message_count, payload_json)
     VALUES (?, ?, 'local_agent', 1, ?, ?, ?, ?, 1, 1, ?)`,
  ).run(
    desktopId,
    '六源融合测试会话',
    '/tmp/fused-ws',
    now - 20_000,
    now - 1_000,
    now - 1_000,
    JSON.stringify({
      clientBinding: {
        acpSessionId: acpId,
        modelBinding: { model: 'sn-deepseek-v4-1-flash-1214', contextWindow: 1_000_000, routingMode: 'manual' },
      },
      modelDisplaySnapshot: { label: 'DeepSeek-V4.1-Flash-1214' },
    }),
  );
  db.prepare(
    `INSERT INTO messages (session_id, seq, role, type, turn_id, created_at_ms, updated_at_ms, active, payload_json)
     VALUES (?, 1, 'user', 'message', 'turn-1', ?, ?, 1, ?)`,
  ).run(desktopId, now - 15_000, now - 15_000, JSON.stringify({ content: 'SQLITE_PROMPT_TEXT' }));
  db.prepare(
    `INSERT INTO messages (session_id, seq, role, type, turn_id, created_at_ms, updated_at_ms, active, payload_json)
     VALUES (?, 2, 'assistant', 'message', 'turn-1', ?, ?, 1, ?)`,
  ).run(
    desktopId,
    now - 14_000,
    now - 1_000,
    JSON.stringify({
      content: {
        durationMs: 3000,
        stages: [
          {
            type: 'local_agent_progress',
            content: {
              usage: {
                tokenUsage: {
                  promptTokens: 20_000,
                  completionTokens: 300,
                  totalTokens: 20_300,
                  cachedTokens: 16_000,
                },
              },
            },
          },
        ],
      },
    }),
  );
  db.close();

  // Source 2: Trace log ~/.box-agent/log/sessions/<acpId>.jsonl
  const tracePath = path.join(boxHome, 'log', 'sessions', `${acpId}.jsonl`);
  const traceEvents = [
    {
      timestamp: new Date(now - 15_000).toISOString(),
      event: 'session.start',
      session_id: acpId,
      acp_session_id: acpId,
      data: { workspace: '/tmp/fused-ws', execution_profile: 'auto', context_window: 1_000_000, context_token_limit: 784_000 },
    },
    {
      timestamp: new Date(now - 14_500).toISOString(),
      event: 'turn.input',
      turn_id: 'turn-1',
      data: { prompt: 'TRACE_PROMPT_QUESTION' },
    },
    {
      timestamp: new Date(now - 14_000).toISOString(),
      event: 'llm.request',
      turn_id: 'turn-1',
      step: 1,
      llm_call_id: 'call-main-1',
      data: {
        streaming: true,
        call_kind: '',
        model: 'sn-deepseek-v4-1-flash-1214',
        messages: [{ role: 'system', content: 'x'.repeat(2000) }, { role: 'user', content: 'hello' }],
        tools: [{ name: 'read_file' }, { name: 'mcp__demo__ping' }],
      },
    },
    {
      timestamp: new Date(now - 11_000).toISOString(),
      event: 'llm.response',
      turn_id: 'turn-1',
      step: 1,
      llm_call_id: 'call-main-1',
      data: {
        provider: 'openai',
        model: 'sn-deepseek-v4-1-flash-1214',
        finish_reason: 'tool_calls',
        content: 'SECRET_TRACE_REPLY',
        thinking: 'SECRET_TRACE_THINK',
        tool_calls: [{ function: { name: 'read_file' } }],
        usage: { prompt_tokens: 20_000, completion_tokens: 300, total_tokens: 20_300, cached_tokens: 16_000 },
        timing: { ttfb_ms: 1000, duration_ms: 3000 },
      },
    },
    {
      timestamp: new Date(now - 10_900).toISOString(),
      event: 'tool.request',
      turn_id: 'turn-1',
      step: 1,
      tool_call_id: 'tc-1',
      data: { tool_name: 'read_file', parallel: false },
    },
    {
      timestamp: new Date(now - 10_750).toISOString(),
      event: 'tool.response',
      turn_id: 'turn-1',
      step: 1,
      tool_call_id: 'tc-1',
      data: { tool_name: 'read_file', duration_ms: 150, success: true, model_content: 'file-ok' },
    },
    {
      timestamp: new Date(now - 10_500).toISOString(),
      event: 'llm.request',
      turn_id: 'turn-1',
      llm_call_id: 'call-title-1',
      data: { streaming: false, call_kind: 'title_generate', model: 'sn-deepseek-v4-1-flash-1214', messages: [], tools: [] },
    },
    {
      timestamp: new Date(now - 10_000).toISOString(),
      event: 'llm.response',
      turn_id: 'turn-1',
      llm_call_id: 'call-title-1',
      data: {
        provider: 'openai',
        model: 'sn-deepseek-v4-1-flash-1214',
        finish_reason: 'stop',
        content: '标题',
        usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, cached_tokens: 0 },
        timing: { ttfb_ms: 500, duration_ms: 500 },
      },
    },
    {
      timestamp: new Date(now - 9_000).toISOString(),
      event: 'turn.end',
      turn_id: 'turn-1',
      data: { task_id: desktopId, stop_reason: 'end_turn', duration_ms: 5000 },
    },
  ];
  fs.writeFileSync(tracePath, traceEvents.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  // Source 4: LevelDB available_points
  fs.writeFileSync(
    path.join(raccoonRoot, 'Local Storage', 'leveldb', '000010.log'),
    `office-desktop:local-task-snapshot:v1:${desktopId} "available_points":5000 end "available_points":4988`,
    'latin1',
  );

  // Source 5: box-agent.log
  fs.writeFileSync(
    path.join(boxHome, 'logs', 'box-agent.log'),
    `${new Date(now - 8_000).toISOString()} [INFO] llm/cache_fingerprint session_id=${acpId} system_prompt_chars=2000 tool_count=2 mcp_tool_count=1 filtered_skill_count=1 filtered_skills=usage-helper\n`,
    'utf8',
  );

  // Source 6: memory-v2 & binding
  const memDb = new DatabaseSync(path.join(raccoonRoot, 'memory', 'memory-v2.sqlite'));
  memDb.exec("CREATE TABLE experience_jobs (id TEXT PRIMARY KEY); INSERT INTO experience_jobs VALUES ('j1'), ('j2');");
  memDb.close();
  fs.writeFileSync(
    path.join(raccoonRoot, 'default-session-model-binding.json'),
    JSON.stringify({ modelBinding: { model: 'sn-deepseek-v4-1-flash-1214', autoRouting: { models: [{ model: 'sn-deepseek-v4-1-flash-1214', abilityLevel: 4 }] } } }),
  );

  return { tmp, boxHome, raccoonRoot, dataDir, desktopId, acpId, tracePath };
}

test('collector parses synthetic permanent session accurately without leaking secrets', () => {
  const boxHome = makeTempBoxHome();
  try {
    const snap = buildDashboardSnapshot({ range: 'today', boxAgentHome: boxHome });
    assert.equal(snap.overview.activeModel, 'sn-qwen4-max');
    assert.equal(snap.overview.lastDurationMs, 2000);
    assert.equal(snap.overview.lastTokPerSec, 125);
    assert.equal(snap.overview.contextTokens, 4_250);
    assert.equal(snap.overview.tokenLimit, 100_000);
    assert.equal(snap.overview.contextPct, 4.3);
    assert.equal(snap.overview.rangeTotalTokens, 14_650);
    assert.equal(snap.overview.cacheHitPct, 37.1);
    assert.equal(snap.selectedSession.title, '样本监控会话');
    assert.equal(snap.selectedSession.workspaceName, 'sample-workspace');
    assert.equal(snap.selectedSession.turns.length, 2);
    assert.equal(snap.selectedSession.turns[0].turn, 2);
    assert.equal(snap.selectedSession.turns[0].promptPreview, 'SECOND_TURN_COMPACTION_QUESTION');
    assert.equal(snap.selectedSession.turns[0].contextDelta, 4250 - 10400);
    assert.equal(snap.selectedSession.turns[0].isCompaction, true);
    assert.equal(snap.selectedSession.turns[1].turn, 1);
    assert.equal(snap.selectedSession.turns[1].promptPreview, 'FIRST_TURN_USER_QUESTION');
    assert.deepEqual(snap.selectedSession.turns[1].steps[0].tools, ['read_file']);
    assert.equal(snap.selectedSession.modelBreakdown.length, 2);
    assert.ok(snap.workspaceRanking.some((w) => w.workspace === 'sample-workspace'));

    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes('SECRET_SYSTEM_PROMPT_TEXT'), false);
    assert.equal(serialized.includes('SECRET_ASSISTANT_REPLY_TEXT'), false);
    assert.equal(serialized.includes('SECRET_THINKING_TEXT'), false);
    assert.equal(serialized.includes('SECRET_SECOND_REPLY'), false);
  } finally {
    fs.rmSync(boxHome, { recursive: true, force: true });
  }
});

test('collector fuses all 6 local sources, resolves desktop->acp ID, tracks TTFT/cache/points, and persists trace archive', () => {
  const fix = makeSixSourceFixture();
  try {
    const snap = buildDashboardSnapshot({
      range: 'today',
      sessionId: fix.desktopId,
      boxAgentHome: fix.boxHome,
      raccoonRoot: fix.raccoonRoot,
      dataDir: fix.dataDir,
    });
    assert.equal(snap.selectedSession.id, fix.desktopId);
    assert.equal(snap.selectedSession.acpSessionId, fix.acpId);
    assert.equal(snap.selectedSession.traceSource, 'live');
    assert.equal(snap.overview.modelLabel, 'DeepSeek-V4.1-Flash-1214');
    assert.equal(snap.overview.lastTtfbMs, 500);
    assert.equal(snap.overview.availablePoints, 4988);
    assert.equal(snap.overview.sessionPoints, 12);
    assert.ok(snap.overview.totalTrackedPoints >= 12);
    assert.equal(snap.overview.rangePoints, 12);
    assert.equal(snap.overview.sessionCostUsd, undefined);
    assert.ok(snap.selectedSession.turns.some((t) => t.pointsAllocated && t.pointsEst > 0));
    assert.equal(snap.overview.compactLimitTokens, 784_000);
    assert.equal(snap.overview.sessionTraceCalls, 2);
    assert.equal(snap.overview.sessionBackgroundCalls, 1);
    assert.equal(snap.selectedSession.toolCalls.length, 1);
    assert.equal(snap.selectedSession.toolCalls[0].durationMs, 150);
    assert.ok(snap.selectedSession.usedSkills.includes('usage-helper'));
    assert.equal(snap.environment.memoryV2.experienceJobsTotal, 2);
    assert.ok(snap.diagnostics.sources.every((s) => s.key === 'permanent' || s.exists === true));

    const mainCall = snap.selectedSession.traceCalls.find((c) => c.callKind === 'main');
    assert.ok(mainCall);
    assert.equal(mainCall.cacheHitPct, 80);
    assert.equal(mainCall.ttfbMs, 1000);
    // Post-TTFT speed: 300 completion tokens / (3000 - 1000)ms = 150.0 tok/s
    assert.equal(mainCall.tokPerSec, 150);

    // Secrets must NEVER leak
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes('SECRET_TRACE_REPLY'), false);
    assert.equal(serialized.includes('SECRET_TRACE_THINK'), false);

    // Now delete live trace file and verify archive fallback preserves trace telemetry!
    fs.unlinkSync(fix.tracePath);
    const afterCleanup = buildDashboardSnapshot({
      range: 'today',
      sessionId: fix.desktopId,
      boxAgentHome: fix.boxHome,
      raccoonRoot: fix.raccoonRoot,
      dataDir: fix.dataDir,
    });
    assert.equal(afterCleanup.selectedSession.traceSource, 'archive');
    assert.equal(afterCleanup.selectedSession.traceCalls.length, 2);
    assert.equal(afterCleanup.selectedSession.toolCalls.length, 1);

    const withExact = buildDashboardSnapshot({
      range: 'today',
      sessionId: fix.desktopId,
      sessionPoints: 19,
      boxAgentHome: fix.boxHome,
      raccoonRoot: fix.raccoonRoot,
      dataDir: fix.dataDir,
    });
    assert.equal(withExact.overview.sessionPoints, 19);
    assert.equal(withExact.overview.sessionPointsExact, true);
    assert.equal(withExact.selectedSession.turns[0].pointsEst, 19);

    const persistedExact = buildDashboardSnapshot({
      range: 'today',
      sessionId: fix.desktopId,
      boxAgentHome: fix.boxHome,
      raccoonRoot: fix.raccoonRoot,
      dataDir: fix.dataDir,
    });
    assert.equal(persistedExact.overview.sessionPoints, 19);
    assert.equal(persistedExact.overview.sessionPointsExact, true);
  } finally {
    fs.rmSync(fix.tmp, { recursive: true, force: true });
  }
});

test('collector emits null cacheHitPct when omitted in session.jsonl and reconciles via liveTurns without mutating cache', () => {
  const boxHome = makeTempBoxHome({ omitCache: true });
  try {
    const plain = buildDashboardSnapshot({ range: 'today', boxAgentHome: boxHome });
    assert.equal(plain.overview.sessionCacheReported, false);
    assert.equal(plain.overview.sessionCacheHitPct, null);
    assert.equal(plain.overview.cacheHitPct, null);
    assert.equal(plain.selectedSession.turns[0].cacheHitPct, null);

    const reconciled = buildDashboardSnapshot({
      range: 'today',
      sessionId: '11111111-2222-4333-8444-555555555555',
      boxAgentHome: boxHome,
      liveTurns: [
        { turn: 1, promptTokens: 10_000, cachedTokens: 8_000, completionTokens: 400 },
        { turn: 2, promptTokens: 4_000, cachedTokens: 3_200, completionTokens: 250 },
      ],
    });
    assert.equal(reconciled.overview.sessionCacheReported, true);
    assert.equal(reconciled.overview.sessionCachedTokens, 11_200);
    assert.equal(reconciled.overview.sessionCacheHitPct, 80);
    assert.equal(reconciled.overview.cacheHitPct, 80);
    assert.equal(reconciled.overview.cacheSavedUsd, undefined);
    assert.equal(reconciled.overview.sessionCostUsd, undefined);
    assert.equal(reconciled.selectedSession.turns[0].cacheHitPct, 80);
    assert.equal(reconciled.selectedSession.turns[1].cacheHitPct, 80);

    const plainAfter = buildDashboardSnapshot({ range: 'today', boxAgentHome: boxHome });
    assert.equal(plainAfter.overview.sessionCacheHitPct, null);

    // P0 #1: non-existent sessionId must NOT leak another session's data
    const missingId = '99999999-9999-4999-8999-999999999999';
    const missingSnap = buildDashboardSnapshot({
      range: 'today',
      sessionId: missingId,
      boxAgentHome: boxHome,
    });
    assert.equal(missingSnap.requestedSessionId, missingId);
    assert.equal(missingSnap.sessionFound, false);
    assert.equal(missingSnap.selectedSession, null);
    assert.equal(missingSnap.overview.sessionTokens, 0);
    assert.equal(missingSnap.overview.sessionTurns, 0);
    assert.equal(missingSnap.overview.traceSource, 'none');

    // Non-existent sessionId with liveTurns creates isolated live_memory session without cross-talk
    const liveOnly = buildDashboardSnapshot({
      range: 'today',
      sessionId: missingId,
      boxAgentHome: boxHome,
      liveTurns: [{ turn: 1, promptTokens: 10_000, cachedTokens: 6_000, completionTokens: 500 }],
    });
    assert.equal(liveOnly.sessionFound, true);
    assert.equal(liveOnly.selectedSession.id, missingId);
    assert.equal(liveOnly.selectedSession.traceSource, 'live_memory');
    assert.equal(liveOnly.overview.sessionTokens, 10_500);
    assert.notEqual(liveOnly.selectedSession.title, '样本监控会话');
  } finally {
    fs.rmSync(boxHome, { recursive: true, force: true });
  }
});

test('collector sessionRanking aggregates per-range tokens and sorts descending', () => {
  const boxHome = makeTempBoxHome();
  try {
    // Add a second session with old step (10 days ago, huge tokens) + today step (small tokens)
    const oldSessionId = '22222222-3333-4444-8555-666666666666';
    const sessDir = path.join(boxHome, 'sessions', 'deadbeef02');
    fs.mkdirSync(sessDir, { recursive: true });
    const now = Date.now();
    const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;
    fs.writeFileSync(
      path.join(sessDir, 'session.jsonl'),
      [
        { type: 'session', version: 1, id: oldSessionId, createdAt: tenDaysAgo - 5000, cwd: '/tmp/ws-big' },
        { type: 'session/title', seq: 0, time: tenDaysAgo - 4000, data: { turnId: 't1', title: '跨天大会话' } },
        { type: 'user/message', seq: 1, time: tenDaysAgo - 3000, data: { role: 'user', source: 'user', content: 'OLD_Q' } },
        { type: 'request/context', seq: 2, time: tenDaysAgo - 1000, data: { turn: 1, step: 1, provider: 'openai', model: 'sn-qwen4-max', tokenLimit: 100_000 } },
        { type: 'assistant/message', seq: 3, time: tenDaysAgo, data: { turn: 1, step: 1, message: { role: 'assistant', content: 'OLD_A', usage: { prompt_tokens: 90_000, completion_tokens: 1_000, total_tokens: 91_000 } } } },
        { type: 'user/message', seq: 4, time: now - 2000, data: { role: 'user', source: 'user', content: 'NEW_Q' } },
        { type: 'request/context', seq: 5, time: now - 500, data: { turn: 2, step: 1, provider: 'openai', model: 'sn-qwen4-max', tokenLimit: 100_000 } },
        { type: 'assistant/message', seq: 6, time: now, data: { turn: 2, step: 1, message: { role: 'assistant', content: 'NEW_A', usage: { prompt_tokens: 1_000, completion_tokens: 200, total_tokens: 1_200 } } } },
      ].map((x) => JSON.stringify(x)).join('\n'),
    );

    const todaySnap = buildDashboardSnapshot({ range: 'today', boxAgentHome: boxHome, nowMs: now });
    assert.ok(todaySnap.sessionRanking.length === 2);
    assert.equal(todaySnap.sessionRanking[0].id, '11111111-2222-4333-8444-555555555555');
    assert.equal(todaySnap.sessionRanking[0].totalTokens, 14_650);
    assert.equal(todaySnap.sessionRanking[1].id, oldSessionId);
    assert.equal(todaySnap.sessionRanking[1].totalTokens, 1_200);
    assert.ok(todaySnap.sessionRanking.reduce((a, b) => a + b.totalTokens, 0) <= todaySnap.overview.rangeTotalTokens);

    const allSnap = buildDashboardSnapshot({ range: 'all', boxAgentHome: boxHome, nowMs: now });
    assert.equal(allSnap.sessionRanking[0].id, oldSessionId);
    assert.equal(allSnap.sessionRanking[0].totalTokens, 92_200);
    assert.equal(allSnap.sessionRanking[1].id, '11111111-2222-4333-8444-555555555555');
    assert.ok(allSnap.sessionRanking.reduce((a, b) => a + b.totalTokens, 0) <= allSnap.overview.rangeTotalTokens);
  } finally {
    fs.rmSync(boxHome, { recursive: true, force: true });
  }
});

test('collector parses real local 6-source environment cleanly if present', () => {
  const realHome = resolveBoxAgentHome();
  const realSessions = path.join(realHome, 'sessions');
  if (!fs.existsSync(realSessions)) return;
  for (const r of ['today', '7d', 'all']) {
    const snap = buildDashboardSnapshot({ range: r });
    assert.ok(snap.overview.totalSessionsDiscovered >= 1);
    assert.ok(Array.isArray(snap.sessions));
    assert.ok(Array.isArray(snap.sessionRanking));
    assert.ok(Array.isArray(snap.modelRanking));
    assert.equal(snap.diagnostics.sources.length, 6);
    for (let i = 1; i < snap.sessionRanking.length; i += 1) {
      assert.ok(snap.sessionRanking[i - 1].totalTokens >= snap.sessionRanking[i].totalTokens);
    }
    const rankSum = snap.sessionRanking.reduce((acc, s) => acc + (s.totalTokens || 0), 0);
    assert.ok(rankSum <= snap.overview.rangeTotalTokens);
  }
});

test('mcp-server stdio protocol, MCP Apps resource, liveTurns badge, and clean shutdown', async () => {
  const boxHome = makeTempBoxHome({ omitCache: true });
  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, BOX_AGENT_HOME: boxHome, USAGE_MONITOR_DATA_DIR: path.join(boxHome, 'data') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  let seq = 1;

  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = seq++;
      const timer = setTimeout(() => reject(new Error(`Timeout on ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test-host', version: '1.0.0' },
    });
    assert.equal(init.result.protocolVersion, '2025-11-25');
    assert.equal(init.result.serverInfo.name, 'raccoon-usage-monitor');

    const toolsRes = await rpc('tools/list', {});
    const toolNames = toolsRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ['open_usage_monitor', 'get_usage_summary', 'usage_monitor_refresh', 'get_usage_pill']);
    const openTool = toolsRes.result.tools.find((t) => t.name === 'open_usage_monitor');
    assert.equal(openTool._meta.ui.resourceUri, PANEL_RESOURCE_URI);
    assert.equal(openTool._meta.ui.preferredDisplayMode, 'panel');

    const pluginManifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    const raccoonExt = pluginManifest.extensions?.['com.raccoon'];
    assert.equal(pluginManifest.version, '1.6.3');
    assert.equal(raccoonExt?.slots, undefined);
    const header = raccoonExt?.conversationHeader;
    assert.ok(header && typeof header === 'object');
    assert.deepEqual(
      Object.keys(header).sort(),
      ['badgeTool', 'content', 'height', 'icon', 'locales', 'resourceUri', 'title', 'tool', 'width'],
    );
    assert.equal(header.icon, 'Activity');
    assert.equal(header.resourceUri, PANEL_RESOURCE_URI);
    assert.equal(header.tool, 'usage_monitor_refresh');
    assert.equal(header.badgeTool, 'get_usage_pill');
    assert.equal(header.width, 540);
    assert.equal(header.height, 600);
    const assertHeaderCopy = (copy) => {
      assert.equal(typeof copy.title, 'string');
      assert.ok(copy.title.trim().length > 0 && copy.title.length <= 80);
      assert.equal(typeof copy.content, 'string');
      assert.ok(copy.content.trim().length > 0 && copy.content.length <= 512);
      assert.equal(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(copy.title + copy.content), false);
      assert.ok(copy.content.includes('\u2028'));
      for (const placeholder of ['{{model}}', '{{cacheHitRate}}', '{{tokensPerSecond}}']) {
        assert.ok(copy.content.includes(placeholder), `missing ${placeholder}`);
      }
    };
    assertHeaderCopy(header);
    assert.deepEqual(Object.keys(header.locales).sort(), ['en', 'ja', 'zh-TW']);
    for (const copy of Object.values(header.locales)) {
      assert.deepEqual(Object.keys(copy).sort(), ['content', 'title']);
      assertHeaderCopy(copy);
    }

    const readRes = await rpc('resources/read', { uri: PANEL_RESOURCE_URI });
    const content = readRes.result.contents[0];
    assert.equal(content.mimeType, MCP_APP_MIME_TYPE);
    assert.ok(Buffer.byteLength(content.text, 'utf8') < 1024 * 1024);
    assert.ok(content.text.includes("PROTOCOL_VERSION = '2026-01-26'"));
    assert.equal(/https?:\/\//i.test(content.text), false, 'panel.html must have zero external URLs for strict CSP');
    assert.equal(/费用|CNY|USD|¥|显示币种/.test(content.text), false, 'panel.html must have zero monetary cost or currency strings');

    for (const toolName of ['open_usage_monitor', 'get_usage_summary', 'usage_monitor_refresh']) {
      const callRes = await rpc('tools/call', { name: toolName, arguments: { range: 'today' } });
      assert.ok(!callRes.result.isError);
      assert.equal(callRes.result.structuredContent.overview.activeModel, 'sn-qwen4-max');
      if (toolName !== 'get_usage_summary') {
        assert.ok(typeof callRes.result.structuredContent.markdownReport === 'string');
        assert.equal(callRes.result.structuredContent.markdownReport.includes('FIRST_TURN_USER_QUESTION'), false);
        assert.equal(callRes.result.structuredContent.markdownReport.includes('SECOND_TURN_COMPACTION_QUESTION'), false);
        assert.equal(/费用|CNY|USD|¥/.test(callRes.result.structuredContent.markdownReport), false);
      }
      assert.ok(Buffer.byteLength(JSON.stringify(callRes.result), 'utf8') < 2 * 1024 * 1024);
    }

    const pillNoCache = await rpc('tools/call', { name: 'get_usage_pill', arguments: { runningCount: 0 } });
    assert.ok(!pillNoCache.result.isError);
    assert.equal(pillNoCache.result.structuredContent.segments[2].preview.metrics[2].value, '—');

    const pillWithLive = await rpc('tools/call', {
      name: 'get_usage_pill',
      arguments: {
        sessionId: '11111111-2222-4333-8444-555555555555',
        runningCount: 2,
        liveTurns: [
          { turn: 1, promptTokens: 10_000, cachedTokens: 8_000, completionTokens: 400 },
          { turn: 2, promptTokens: 4_000, cachedTokens: 3_200, completionTokens: 250 },
        ],
      },
    });
    assert.ok(!pillWithLive.result.isError);
    const segs = pillWithLive.result.structuredContent.segments;
    assert.equal(segs.length, 4);
    assert.equal(segs[0].text, '2 运行中');
    assert.equal(segs[0].dot, 'green');
    assert.equal(segs[1].text, '125 t/s');
    assert.equal(segs[2].text, '2.0s');
    assert.equal(segs[2].preview.metrics[2].value, '80%');
    assert.equal(segs[3].text, '4.3%');
    assert.equal(segs[3].ringPct, 4.3);
    assert.equal(new Set(segs.map((s) => s.preview?.title)).size, 4);
    assert.equal(/费用|CNY|USD|¥/.test(JSON.stringify(pillWithLive.result)), false);

    child.stdin.end();
    const exitCode = await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(exitCode, 0);
  } finally {
    rl.close();
    child.kill();
    fs.rmSync(boxHome, { recursive: true, force: true });
  }
});
