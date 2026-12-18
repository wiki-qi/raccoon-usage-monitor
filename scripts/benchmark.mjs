// Run identical stdio requests in fresh processes. The benchmark never writes to
// an installed plugin's data directory and prints only timings, sizes and counts.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';

const root = path.resolve(import.meta.dirname, '..');
const baseline = process.argv[2] && path.resolve(process.argv[2]);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rum-bench-'));
const rounds = 3;
let reference;
function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(value.toFixed(2));
}
async function run(cwd, dataDir) {
  const start = performance.now();
  const server = spawn(process.execPath, ['src/mcp-server.mjs'], {
    cwd,
    env: { ...process.env, USAGE_MONITOR_DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const done = new Promise((resolve) => server.once('close', resolve));
  const responses = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  async function call(name, args) {
    const request = { jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } };
    const t = performance.now();
    server.stdin.write(JSON.stringify(request) + '\n');
    const line = (await responses.next()).value;
    if (!line) throw Error('MCP process closed without responding');
    const sc = JSON.parse(line).result?.structuredContent;
    if (!sc) throw Error('Tool did not return structured data');
    return { sc, ms: performance.now() - t, bytes: Buffer.byteLength(line) };
  }
  try {
    const args = { range: '7d', sessionId: process.env.RUM_SESSION_ID || '' };
    const pill = 'get_usage_pill',
      panel = 'usage_monitor_refresh';
    const first = await call(pill, args);
    const startup = performance.now() - start;
    const full = await call(panel, args);
    const fullReady = performance.now() - start;
    const { generatedAt, revision, ...snapshot } = full.sc;
    const check = {
      segments: first.sc.segments,
      overview: snapshot.overview,
      models: snapshot.modelRanking,
      ranking: snapshot.sessionRanking,
    };
    if (reference && !isDeepStrictEqual(reference, check))
      throw Error('Metric mismatch. Use a fixed dataset for comparison.');
    reference = check;
    const hot = [],
      refresh = [],
      sizes = [];
    for (let i = 0; i < 22; i++) {
      const p = await call(pill, args);
      const r = await call(panel, { ...args, ifRevision: revision });
      if (i >= 2) {
        hot.push(p.ms);
        refresh.push(r.ms);
        sizes.push(r.bytes);
      }
    }
    return {
      sessions: snapshot.overview.totalSessionsDiscovered,
      firstBadgeMs: startup,
      firstPanelMs: full.ms,
      bothReadyMs: fullReady,
      badgeHotMs: median(hot),
      panelHotMs: median(refresh),
      fullBytes: full.bytes,
      refreshBytes: median(sizes),
    };
  } finally {
    server.stdin.end();
    await done;
  }
}
try {
  for (const [label, folder] of [
    ['baseline', baseline],
    ['current', root],
  ]) {
    if (!folder) continue;
    const dataDir = path.join(temp, label);
    fs.mkdirSync(dataDir);
    const source = process.env.USAGE_MONITOR_DATA_DIR;
    if (source) {
      for (const name of ['points-ledger.json', 'trace-archive.json', 'trace-archive-v2.json']) {
        const file = path.join(source, name);
        if (fs.existsSync(file)) fs.copyFileSync(file, path.join(dataDir, name));
      }
    }
    const first = await run(folder, dataDir);
    const warm = [];
    for (let i = 0; i < rounds; i++) warm.push(await run(folder, dataDir));
    const summarize = (rows) =>
      Object.fromEntries(Object.keys(first).map((k) => [k, median(rows.map((v) => v[k]))]));
    console.log(label, { first: summarize([first]), restart: summarize(warm) });
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
