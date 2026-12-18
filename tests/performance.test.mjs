import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { buildDashboardSnapshot, parseSessionFile } from '../src/collector.mjs';
import { parseTraceFile, loadTracesAndSyncArchive } from '../src/sources.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rum-perf-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'sessions', 'sample');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.jsonl');
  const options = {
    boxAgentHome: root,
    raccoonRoot: root,
    dataDir: path.join(root, 'data'),
    sessionId: 'abc',
  };
  const rows = [
    { type: 'session', id: 'abc', createdAt: 1 },
    { type: 'user/message', data: { turn: 1, content: 'private-question' } },
    { type: 'request/header', data: { turn: 1, step: 1, header: { system: 'x'.repeat(200000) } } },
    {
      type: 'assistant/message',
      time: Date.now() - 100,
      data: {
        turn: 1,
        step: 1,
        message: {
          content: 'private-answer',
          usage: { prompt_tokens: 10, completion_tokens: 2 },
          tool_calls: [{ id: 'call', name: 'read' }],
        },
      },
    },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r) + '\n').join(''));
  return { root, file, options };
}

test('permanent disk index survives restart without storing chat content', (t) => {
  const { file, options } = fixture(t);
  const first = buildDashboardSnapshot(options);
  const index = path.join(options.dataDir, 'permanent-index-v1.json');
  assert.doesNotMatch(fs.readFileSync(index, 'utf8'), /private-question|private-answer|xxxxx/);
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import fs from 'node:fs';
    import {buildDashboardSnapshot} from './src/collector.mjs';
    const read = fs.readSync;
    let bytes = 0;
    fs.readSync = (...args) => {const n=read(...args); bytes+=n;return n};
    const s = buildDashboardSnapshot(${JSON.stringify(options)});
    console.log(JSON.stringify([bytes,s.selectedSession.turns[0].promptPreview,s.overview.sessionTokens]));
  `,
    ],
    { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  const [bytes, preview, tokens] = JSON.parse(child.stdout);
  assert.ok(bytes < 5000, String(bytes));
  assert.equal(preview, 'private-question');
  assert.equal(tokens, first.overview.sessionTokens);
  fs.unlinkSync(file);
  assert.equal(buildDashboardSnapshot(options).selectedSession, null);
});

test('incremental permanent parser handles partial UTF8, late execution, truncation and replacement', (t) => {
  const { file, root } = fixture(t);
  const read = () => parseSessionFile(file, 'sample');
  const first = read();
  const suffix = Buffer.from(
    '{"type":"tool/call","data":{"turn":1,"step":1,"name":"read","callId":"call"}}\n{"type":"session/title","data":{"title":"新标题"}}',
  );
  fs.appendFileSync(file, suffix.subarray(0, -5));
  assert.equal(read().toolCallCount, 1);
  fs.appendFileSync(file, suffix.subarray(-5));
  assert.equal(read().title, '新标题');
  assert.equal(read().toolCallCount, 1);
  assert.notEqual(first.title, '新标题');
  fs.writeFileSync(file, '{"type":"session","id":"new"}\n');
  assert.equal(read().id, 'new');
  fs.renameSync(file, path.join(root, 'old'));
  fs.writeFileSync(file, '{"type":"session","id":"newer-and-longer"}\n');
  assert.equal(read().id, 'newer-and-longer');
});

test('trace requests survive append and >201 unchanged files do not churn', (t) => {
  const { root } = fixture(t);
  const dir = path.join(root, 'traces');
  fs.mkdirSync(dir);
  for (let i = 0; i < 240; i++) fs.writeFileSync(path.join(dir, i + '.jsonl'), '{}\n');
  const file = path.join(dir, '0.jsonl');
  fs.appendFileSync(file, '{"event":"tool.request","tool_call_id":"id","data":{"tool_name":"read"}}\n');
  const prior = parseTraceFile(file);
  fs.appendFileSync(file, '{"event":"tool.response","tool_call_id":"id","data":{}}\n');
  assert.equal(parseTraceFile(file).toolCalls[0].toolName, 'read');
  assert.equal(prior.toolCalls.length, 0);
  loadTracesAndSyncArchive([dir], '');
  const original = fs.openSync;
  const readFile = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).endsWith('.jsonl')) reads++;
    return readFile(file, ...args);
  });
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (String(file).endsWith('.jsonl')) reads++;
    return original(file, ...args);
  });
  loadTracesAndSyncArchive([dir], '');
  assert.equal(reads, 0);
});

test('snapshot revision ignores the clock and invalidates on new points and source changes', (t) => {
  const { file, options } = fixture(t);
  const read = (opts) => buildDashboardSnapshot({ ...options, ...opts });
  const a = read({ sessionPoints: 7 });
  assert.ok(a.revision);
  assert.equal(read({ sessionPoints: 7 }).revision, a.revision);
  const b = read({ sessionPoints: 0 });
  assert.notEqual(a.revision, b.revision);
  assert.equal(b.overview.sessionPoints, 0);
  assert.equal(read().overview.sessionPointsCached, true);
  fs.appendFileSync(file, '{"type":"session/title","data":{"title":"changed"}}\n');
  assert.equal(read().selectedSession.title, 'changed');
  const badge = read({ pillOnly: true });
  assert.equal(badge.sessionRanking, undefined);
  assert.equal(badge.sessions, undefined);
  assert.equal(badge.overview.sessionTokens, a.overview.sessionTokens);
});

test('JSONL append reads only the delta and retains context across chunk boundaries', (t) => {
  const { file } = fixture(t);
  const rows = [
    { type: 'request/context', time: 120, data: { turn: 2, step: 1, model: 'demo' } },
    {
      type: 'tool/result',
      time: 130,
      data: { turn: 1, callId: 'call', name: 'read', result: { success: true } },
    },
    {
      type: 'assistant/message',
      time: 140,
      data: { turn: 2, step: 1, message: { usage: { prompt_tokens: 18, completion_tokens: 7 } } },
    },
  ];
  parseSessionFile(file, 'sample');
  const read = fs.readSync;
  let bytes = 0;
  t.mock.method(fs, 'readSync', (...args) => {
    const n = read(...args);
    bytes += n;
    return n;
  });
  for (const row of rows) {
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
    parseSessionFile(file, 'sample');
  }
  const after = parseSessionFile(file, 'sample');
  assert.equal(after.steps[1].model, 'demo');
  assert.equal(after.steps[1].contextDelta, 13);
  assert.equal(after.totalTokens, 37);
  assert.equal(after.permToolCalls.length, 1);
  assert.ok(bytes < 3000, String(bytes));
});

test('cached ranges expire when a step leaves seven days, without touching the source', (t) => {
  const { options } = fixture(t);
  const initial = buildDashboardSnapshot(options);
  const end = initial.selectedSession.steps[0].timestamp + 7 * 86400000;
  assert.equal(buildDashboardSnapshot({ ...options, nowMs: end }).overview.rangeTotalTokens, 12);
  assert.equal(buildDashboardSnapshot({ ...options, nowMs: end + 1 }).overview.rangeTotalTokens, 0);
});

test('archive coalesces writes and flushes the latest events without prompts', async (t) => {
  const { root } = fixture(t);
  const { flushTelemetry } = await import('../src/telemetry-cache.mjs');
  const file = path.join(root, 'abc.jsonl');
  const archive = path.join(root, 'archive.json');
  fs.writeFileSync(file, '{"event":"turn.input","turn_id":"t","data":{"prompt":"private-secret"}}\n');
  const load = () => loadTracesAndSyncArchive([root], archive);
  load();
  const prior = fs.readFileSync(archive, 'utf8');
  fs.appendFileSync(file, '{"event":"turn.end","turn_id":"t","data":{"task_id":"a"}}\n');
  load();
  assert.equal(fs.readFileSync(archive, 'utf8'), prior);
  flushTelemetry();
  const final = fs.readFileSync(archive, 'utf8');
  assert.notEqual(final, prior);
  assert.doesNotMatch(final, /private-secret/);
  assert.equal(JSON.parse(final).sessions.abc.turnEnds[0].taskId, 'a');
});

test('conditional MCP refresh only skips identical results, including exact points', async (t) => {
  const { options } = fixture(t);
  const { handleJsonRpcMessage } = await import('../src/mcp-server.mjs');
  const call = (args) =>
    handleJsonRpcMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'usage_monitor_refresh', arguments: { sessionId: 'abc', ...args } },
      },
      options,
    ).result.structuredContent;
  const a = call({ sessionPoints: 7 });
  const b = call({ sessionPoints: 7, ifRevision: a.revision });
  assert.equal(b.unchanged, true);
  assert.equal(b.selectedSession, undefined);
  const c = call({ sessionPoints: 0, ifRevision: a.revision });
  assert.equal(c.overview.sessionPoints, 0);
  assert.equal(c.overview.sessionPointsExact, true);
  const d = call({ sessionPoints: 0, ifRevision: c.revision, search: 'nonexistent' });
  assert.deepEqual(d.matches, []);
});

test('persisted badge is isolated by session, live input and ledger after restart', (t) => {
  const { options, file } = fixture(t);
  const first = buildDashboardSnapshot({ ...options, pillOnly: true, sessionPoints: 11 });
  assert.equal(first.overview.sessionPoints, 11);
  const index = fs.readFileSync(path.join(options.dataDir, 'badge-index-v1.json'), 'utf8');
  assert.doesNotMatch(index, /private-question|private-answer|xxxxx/);
  const restart = (extra) => {
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import {buildDashboardSnapshot} from './src/collector.mjs';
      const snap=buildDashboardSnapshot(${JSON.stringify({ ...options, pillOnly: true, ...extra })});
      console.log(JSON.stringify(snap.overview));
    `,
      ],
      { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' },
    );
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  assert.equal(restart({ sessionPoints: 11 }).sessionPoints, 11);
  assert.equal(restart({ sessionId: 'other' }).sessionPointsExact, false);
  assert.equal(restart({ sessionPoints: 0 }).sessionPoints, 0);
  assert.equal(restart({}).sessionPoints, 0);
  fs.appendFileSync(
    file,
    '{"type":"assistant/message","data":{"turn":2,"step":1,"message":{"usage":{"prompt_tokens":10}}}}\n',
  );
  assert.equal(restart({}).sessionTokens, 22);
});
