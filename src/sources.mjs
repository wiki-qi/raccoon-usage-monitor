/**
 * @fileoverview Multi-source local read-only telemetry readers for Office Raccoon & Box-Agent.
 * Discovers both modern flat layout (`office-raccoon/` + `~/.box-agent/`) and legacy layout
 * (`office-raccoon/user-data/` + `office-raccoon/agent/`) without modifying any host directory.
 */

import fs from 'node:fs';
import { signature, fileSignature, remember, saveIndex, scanJsonl, readPreviews } from './telemetry-cache.mjs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const traceFileCache = new Map();
const fileCache = new Map();

function cachedFile(file, load) {
  if (!file) return load(file);
  const sig = fileSignature(file);
  const key = load.name + ':' + file;
  const prior = fileCache.get(key);
  if (sig !== '-' && prior?.sig === sig) return prior.value;
  const value = load(file);
  if (sig !== '-') remember(fileCache, key, {sig, value}, 16);
  return value;
}
const traceArchiveMemoryCache = new Map();
const chatDbCache = new Map();

export function hasSqliteSupport() {
  return typeof DatabaseSync === 'function';
}

export function safeJsonParse(str, fallback = null) {
  if (typeof str !== 'string' || !str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export function sanitizeSingleLineText(raw, maxLen = 68) {
  if (typeof raw !== 'string') return '';
  const clean = raw
    .replace(/[\p{Cc}\p{Cs}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  return chars.length > maxLen ? `${chars.slice(0, maxLen).join('')}…` : clean;
}

export function extractTextPreview(content, maxLen = 68) {
  let raw = '';
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    raw = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        if (typeof part.text === 'string') return part.text;
        if (typeof part.content === 'string') return part.content;
        return '';
      })
      .filter(Boolean)
      .join(' ');
  }
  return sanitizeSingleLineText(raw, maxLen);
}

function readTailText(filePath, maxBytes = 524288) {
  if (!filePath || !fs.existsSync(filePath)) return '';
  try {
    const st = fs.statSync(filePath);
    if (st.size <= 0) return '';
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buf, 0, len, start);
    } finally {
      fs.closeSync(fd);
    }
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

function pickExisting(...candidates) {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return '';
}

function uniqueExistingDirs(candidates) {
  const seen = new Set();
  const out = [];
  for (const c of candidates) {
    if (!c || !fs.existsSync(c)) continue;
    try {
      const real = fs.realpathSync(c);
      if (seen.has(real)) continue;
      seen.add(real);
      if (fs.statSync(real).isDirectory()) out.push(real);
    } catch {
      // ignore invalid directory
    }
  }
  return out;
}

/**
 * Resolve all local telemetry paths safely.
 * When `boxAgentHome` is passed explicitly for isolated tests without `raccoonRoot`,
 * skip probing the real host `~/Library/Application Support/office-raccoon` directory
 * to keep tests strictly hermetic.
 */
export function resolveTelemetryRoots({
  boxAgentHome = '',
  raccoonRoot = '',
  dataDir = '',
  env = process.env,
} = {}) {
  const homeDir = os.homedir();
  const defaultBoxHome = path.resolve(path.join(homeDir, '.box-agent'));
  const explicitBox = String(boxAgentHome || env?.BOX_AGENT_HOME || '').trim();
  const resolvedBoxHome = explicitBox ? path.resolve(explicitBox) : defaultBoxHome;
  const isDefaultBoxHome = resolvedBoxHome === defaultBoxHome;

  const explicitRaccoon = String(raccoonRoot || env?.RACCOON_DATA_DIR || '').trim();
  let resolvedRaccoonRoot = '';
  if (explicitRaccoon) {
    resolvedRaccoonRoot = path.resolve(explicitRaccoon);
  } else if (!explicitBox || isDefaultBoxHome) {
    resolvedRaccoonRoot = path.join(homeDir, 'Library', 'Application Support', 'office-raccoon');
  }


  const chatDbPath = resolvedRaccoonRoot
    ? pickExisting(
        path.join(resolvedRaccoonRoot, 'local-chat.sqlite3'),
        path.join(resolvedRaccoonRoot, 'user-data', 'local-chat.sqlite3'),
      )
    : '';

  const traceDirs = uniqueExistingDirs([
    path.join(resolvedBoxHome, 'log', 'sessions'),
    resolvedRaccoonRoot ? path.join(resolvedRaccoonRoot, 'agent', 'log', 'sessions') : '',
  ]);

  const permSessionsDirs = uniqueExistingDirs([
    path.join(resolvedBoxHome, 'sessions'),
    resolvedRaccoonRoot ? path.join(resolvedRaccoonRoot, 'agent', 'sessions') : '',
  ]);

  const boxAgentLogPath = pickExisting(
    resolvedRaccoonRoot ? path.join(resolvedRaccoonRoot, 'logs', 'box-agent-stderr.log') : '',
    path.join(resolvedBoxHome, 'logs', 'box-agent.log'),
    resolvedRaccoonRoot ? path.join(resolvedRaccoonRoot, 'agent', 'logs', 'box-agent.log') : '',
  );

  const leveldbDir = resolvedRaccoonRoot
    ? pickExisting(
        path.join(resolvedRaccoonRoot, 'Local Storage', 'leveldb'),
        path.join(resolvedRaccoonRoot, 'user-data', 'Local Storage', 'leveldb'),
      )
    : '';

  const modelBindingPath = resolvedRaccoonRoot
    ? pickExisting(
        path.join(resolvedRaccoonRoot, 'default-session-model-binding.json'),
        path.join(resolvedRaccoonRoot, 'user-data', 'default-session-model-binding.json'),
      )
    : '';

  const memoryDbPath = resolvedRaccoonRoot
    ? pickExisting(
        path.join(resolvedRaccoonRoot, 'memory', 'memory-v2.sqlite'),
        path.join(resolvedRaccoonRoot, 'user-data', 'memory', 'memory-v2.sqlite'),
      )
    : '';

  const resolvedDataDir = String(dataDir || env?.USAGE_MONITOR_DATA_DIR || '').trim();

  return {
    boxAgentHome: resolvedBoxHome,
    raccoonRoot: resolvedRaccoonRoot,
    chatDbPath,
    traceDirs,
    permSessionsDirs,
    boxAgentLogPath,
    leveldbDir,
    modelBindingPath,
    memoryDbPath,
    // The legacy archive could contain records from other desktop profiles.
    traceArchivePath: resolvedDataDir ? path.join(resolvedDataDir, 'trace-archive-v2.json') : '',
    badgeIndexPath: resolvedDataDir ? path.join(resolvedDataDir, 'badge-index-v1.json') : '',
    chatIndexPath: resolvedDataDir ? path.join(resolvedDataDir, 'chat-index-v1.json') : '',
    permanentIndexPath: resolvedDataDir ? path.join(resolvedDataDir, 'permanent-index-v1.json') : '',
    pointsLedgerPath: resolvedDataDir ? path.join(resolvedDataDir, 'points-ledger.json') : '',
  };
}

// Only derived assistant telemetry lives on disk. Rejoin user previews and
// session metadata from SQLite. A changed DB or WAL invalidates the whole index.
function readChatMetrics(file, sig) {
  if (!file || !sig) return null;
  try {
    const index = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (index.version === 1 && index.sig === sig && Array.isArray(index.rows) &&
        index.rows.every(r => Array.isArray(r.turns) && Array.isArray(r.activity?.skills) &&
          Array.isArray(r.activity.files) && Array.isArray(r.activity.changes))) {
      return new Map(index.rows.map(row => [row.id, row]));
    }
  } catch { /* Optional cache. */ }
  return null;
}

/** Read-only SQLite reader for local-chat.sqlite3. */
export function readLocalChatDb(dbPath, indexPath = '') {
  const empty = {
    exists: Boolean(dbPath && fs.existsSync(dbPath)),
    sqliteSupported: hasSqliteSupport(),
    sessions: [],
    error: null,
  };
  if (!dbPath || !empty.exists) return empty;
  if (!hasSqliteSupport()) {
    return { ...empty, error: 'node:sqlite unavailable' };
  }

  let sig = '';
  try {
    const st = fs.statSync(dbPath);
    const walPath = `${dbPath}-wal`;
    const walSt = fs.existsSync(walPath) ? fs.statSync(walPath) : null;
    sig = signature(st) + '/' + signature(walSt);
    const cached = chatDbCache.get(dbPath);
    if (cached && cached.sig === sig) {
      return cached.data;
    }
  } catch {
    // proceed to open
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const sessionRows = db
      .prepare(
        `SELECT id, title, chat_type, available, workspace_dir,
                created_at_ms, updated_at_ms, last_chatted_at_ms,
                user_message_count, assistant_message_count, payload_json
         FROM sessions
         ORDER BY last_chatted_at_ms DESC, updated_at_ms DESC`,
      )
      .all();

    const metrics = readChatMetrics(indexPath, sig);
    const nextMetrics = [];
    const msgRows = db
      .prepare(
        `SELECT id, session_id, seq, role, type, turn_id, created_at_ms, updated_at_ms,
                CASE WHEN role = 'user' OR ? = 0 THEN payload_json END AS payload_json
         FROM messages
         WHERE active = 1 AND role IN ('user', 'assistant')
         ORDER BY session_id ASC, seq ASC, id ASC`,
      )
      .iterate(metrics ? 1 : 0);

    const msgsBySession = new Map();
    for (const m of msgRows) {
      let arr = msgsBySession.get(m.session_id);
      if (!arr) {
        arr = [];
        msgsBySession.set(m.session_id, arr);
      }
      arr.push(m);
    }

    const sessions = sessionRows.map((row) => {
      const payload = safeJsonParse(row.payload_json, {}) || {};
      const cb = payload.clientBinding && typeof payload.clientBinding === 'object' ? payload.clientBinding : {};
      const mb = cb.modelBinding && typeof cb.modelBinding === 'object' ? cb.modelBinding : {};
      const ms = payload.modelSelection && typeof payload.modelSelection === 'object' ? payload.modelSelection : {};
      const disp =
        payload.modelDisplaySnapshot && typeof payload.modelDisplaySnapshot === 'object'
          ? payload.modelDisplaySnapshot
          : {};

      const acpSessionId = String(cb.acpSessionId || '');
      const runtimeSessionId = String(cb.runtimeSessionId || '');
      const workspaceDir = String(row.workspace_dir || cb.selectedWorkspaceDir || cb.workspaceDir || '');
      const model = String(mb.model || ms.model || '');
      const modelLabel = String(disp.label || '');
      const contextWindow = Number(mb.contextWindow || 0);
      const maxTokens = Number(mb.maxTokens || 0);
      const routingMode = String(mb.routingMode || '');

      const rawMsgs = msgsBySession.get(row.id) || [];
      const prior = metrics?.get(row.id);
      const userByTurn = new Map();
      const invocations = new Map();
      const artifacts = new Map();
      const changes = new Map();
      let lastUserPrompt = '';
      const turns = [];
      let turnIndex = 0;

      for (const m of rawMsgs) {
        const mp = m.payload_json ? safeJsonParse(m.payload_json, {}) || {} : {};
        if (m.role === 'user') {
          const preview = extractTextPreview(mp.content);
          if (preview) {
            lastUserPrompt = preview;
            if (m.turn_id) userByTurn.set(m.turn_id, preview);
          }
          continue;
        }
        if (m.role !== 'assistant') continue;
        turnIndex += 1;
        const promptPreview = (m.turn_id && userByTurn.get(m.turn_id)) || lastUserPrompt || '';
        if (metrics) {
          const cached = prior?.turns[turnIndex-1];
          if (!cached || cached.turn !== turnIndex) throw new Error('Stale message index');
          turns.push({ ...cached, promptPreview });
          continue;
        }
        const c = mp.content && typeof mp.content === 'object' ? mp.content : {};
        const stages = Array.isArray(c.stages) ? c.stages : [];

        let tokenUsage = null;
        let thinkChars = 0;
        let replyChars = 0;
        let toolCalls = 0;
        let displayDurationMs = 0;

        for (const st of stages) {
          if (!st || typeof st !== 'object') continue;
          const detail = st.content || {};
          if (st.type === 'local_agent_progress') {
            const items = detail.usage?.skillInvocations;
            for (const item of Array.isArray(items) ? items : []) {
              if (!item?.invocationId || !item.skillName) continue;
              invocations.set(item.invocationId, {
                name: sanitizeSingleLineText(item.skillName), source: item.activationSource || 'unknown',
                status: item.status, timestamp: Number(m.updated_at_ms),
              });
            }
          } else if (st.type === 'file') {
            const id = detail.artifactId || detail.artifact_id || detail.sha256;
            if (id) {
              const file = artifacts.get(id) || { revisions: new Map() };
              const revision = detail.artifactRevisionId || detail.artifact_revision_id || detail.sha256 || id;
              file.revisions.set(revision, {
                name: sanitizeSingleLineText(path.basename(String(detail.filename || '文件')), 96),
                size: Number(detail.size ?? detail.size_bytes) || 0, timestamp: Number(m.updated_at_ms),
              });
              artifacts.set(id, file);
            }
          } else if (st.type === 'change_set' && detail.operationId) {
            const summary = detail.summary || {};
            changes.set(detail.operationId, {
              added: Number(summary.added) || 0, modified: Number(summary.modified) || 0,
              deleted: Number(summary.deleted) || 0, timestamp: Number(m.updated_at_ms),
            });
          }
          if (st.type === 'local_agent_progress' && st.content?.usage?.tokenUsage) {
            tokenUsage = st.content.usage.tokenUsage;
          } else if (st.type === 'think') {
            thinkChars += typeof st.content === 'string' ? st.content.length : 0;
          } else if (st.type === 'generate') {
            replyChars += Number(st.outputChars || (typeof st.content === 'string' ? st.content.length : 0));
          } else if (st.type === 'message_display' && st.content?.durationMs) {
            displayDurationMs = Number(st.content.durationMs || 0);
          } else if (
            typeof st.type === 'string' &&
            /tool|mcp|command|search|browser|exec|file/i.test(st.type) &&
            st.type !== 'local_agent_progress'
          ) {
            toolCalls += 1;
          }
        }

        const promptTokens = Number(tokenUsage?.promptTokens || 0);
        const completionTokens = Number(tokenUsage?.completionTokens || 0);
        const totalTokens = Number(tokenUsage?.totalTokens || promptTokens + completionTokens);
        const hasCachedKey =
          tokenUsage &&
          typeof tokenUsage === 'object' &&
          (tokenUsage.cachedTokens !== undefined || tokenUsage.cached_tokens !== undefined);
        const cachedTokens = hasCachedKey
          ? Math.max(0, Math.round(Number(tokenUsage.cachedTokens ?? tokenUsage.cached_tokens) || 0))
          : 0;
        const calls = Number(tokenUsage?.calls || (totalTokens > 0 ? 1 : 0));
        const startedAtMs = Number(c.startedAt || m.created_at_ms || row.created_at_ms || 0);
        const updatedAtMs = Number(m.updated_at_ms || startedAtMs);
        const durationMs = Number(
          c.durationMs || displayDurationMs || (updatedAtMs > startedAtMs ? updatedAtMs - startedAtMs : 0),
        );

        turns.push({
          turn: turnIndex,
          turnId: String(m.turn_id || mp.turn_id || ''),
          promptPreview,
          startedAtMs,
          timestampMs: updatedAtMs || startedAtMs,
          durationMs,
          promptTokens,
          completionTokens,
          totalTokens,
          cachedTokens,
          cacheReported: Boolean(hasCachedKey),
          calls,
          thinkChars,
          replyChars,
          toolCalls,
          status: String(c.status || 'complete'),
          model: String(c.model || mp.model || model || ''),
        });
      }

      const activity = prior?.activity || {
        skills: [...invocations.values()], changes: [...changes.values()],
        files: [...artifacts.values()].map(f => [...f.revisions.values()]),
      };
      if (!metrics && indexPath) {
        nextMetrics.push({ id:row.id, activity, turns:turns.map(({promptPreview, ...rest}) => rest) });
      }
      return {
        id: String(row.id),
        title: String(row.title || ''),
        chatType: String(row.chat_type || 'agent'),
        available: Boolean(row.available),
        workspaceDir,
        acpSessionId,
        runtimeSessionId,
        createdAtMs: Number(row.created_at_ms || 0),
        updatedAtMs: Number(row.updated_at_ms || 0),
        lastChattedAtMs: Number(row.last_chatted_at_ms || row.updated_at_ms || 0),
        userMessageCount: Number(row.user_message_count || 0),
        assistantMessageCount: Number(row.assistant_message_count || 0),
        activity,
        model,
        modelLabel,
        customModel: mb.source === 'profile' && typeof mb.profileId === 'string' &&
          Boolean(mb.profileId.trim()) && !mb.profileId.startsWith('hosted:'),
        routingMode,
        contextWindow,
        maxTokens,
        turns,
      };
    });

    const result = {
      exists: true,
      sqliteSupported: true,
      sessions,
      error: null,
    };
    if (!metrics && indexPath && sig &&
        sig === fileSignature(dbPath) + '/' + fileSignature(dbPath + '-wal')) {
      saveIndex(indexPath, {version:1, sig, rows:nextMetrics});
    }
    if (sig) {
      if (chatDbCache.size > 16) chatDbCache.clear();
      chatDbCache.set(dbPath, { sig, data: result });
    }
    return result;
  } catch (err) {
    if (indexPath && err.message === 'Stale message index') return readLocalChatDb(dbPath);
    return {
      exists: true,
      sqliteSupported: true,
      sessions: [],
      error: String(err?.message || err),
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

function classifyTraceCall(rawKind, streaming, hasToolCalls) {
  const kindStr = String(rawKind || '').trim();
  if (kindStr === 'title_generate') return { callKind: 'title', callKindLabel: '标题生成' };
  if (kindStr === 'turn_continuation_judge') return { callKind: 'judge', callKindLabel: '续写判断' };
  if (kindStr === 'memory_experience') return { callKind: 'memory', callKindLabel: '记忆提取' };
  if (kindStr === 'utility') return { callKind: 'utility', callKindLabel: '辅助/追问' };
  if (streaming || !kindStr) {
    return { callKind: 'main', callKindLabel: hasToolCalls ? '主调用·工具' : '主回复' };
  }
  return { callKind: kindStr, callKindLabel: kindStr };
}

/**
 * Source 2: Parse a single `~/.box-agent/log/sessions/<id>.jsonl` trace file.
 */
export function parseTraceFile(filePath, stemSessionId = '') {
  if (!filePath || !fs.existsSync(filePath)) return null;
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    return null;
  }
  const sig = signature(st);
  const cached = traceFileCache.get(filePath);
  if (cached?.sig === sig && cached.trace.stemId === stemSessionId) return cached.trace;
  try {
    const trace = scanJsonl(filePath, st, () => traceParser(filePath, stemSessionId));
    traceFileCache.set(filePath, {sig, trace});
    return trace;
  } catch { return null; }
}

function traceParser(filePath, stemSessionId) {
  const previewRefs = Object.create(null);
  let meta = {
    sessionId: stemSessionId,
    acpSessionId: stemSessionId,
    taskIds: [],
    workspace: '',
    executionProfile: '',
    contextWindow: 0,
    maxOutputTokens: 0,
    contextTokenLimit: 0,
  };
  const taskIdSet = new Set();
  const calls = [];
  const toolCalls = [];
  const errors = [];
  const completionChecks = [];
  const routingEvents = [];
  const turnInputs = new Map();
  const turnEnds = new Map();
  let routingCount = 0;
  let minTs = 0;
  let maxTs = 0;

  const reqs = new Map();
  const payloads = new Map();
  const inFlight = new Map();
  const recorded = new Set();
  const pendingTools = new Map();
  const knownMcpTools = new Set();

  function consume(lines) {
    for (const {line, offset, length} of lines) {
      if (!line) continue;
      const obj = safeJsonParse(line, null);
      if (!obj || typeof obj !== 'object') continue;
      const ev = obj.event;
      const d = obj.data && typeof obj.data === 'object' ? obj.data : {};
      const timestampMs = obj.timestamp ? Date.parse(obj.timestamp) : 0;
      if (timestampMs > 0) {
        if (!minTs || timestampMs < minTs) minTs = timestampMs;
        if (timestampMs > maxTs) maxTs = timestampMs;
      }

      if (obj.session_id && !meta.sessionId) meta.sessionId = String(obj.session_id);
      if (obj.acp_session_id && !meta.acpSessionId) meta.acpSessionId = String(obj.acp_session_id);

      if (ev === 'session.start') {
        meta = {
          ...meta,
          sessionId: String(obj.session_id || meta.sessionId || stemSessionId),
          acpSessionId: String(obj.acp_session_id || meta.acpSessionId || stemSessionId),
          workspace: String(d.workspace || meta.workspace || ''),
          executionProfile: String(d.execution_profile || ''),
          contextWindow: Number(d.context_window || 0),
          maxOutputTokens: Number(d.max_output_tokens || 0),
          contextTokenLimit: Number(d.context_token_limit || 0),
        };
        continue;
      }

      if (ev === 'turn.input' && obj.turn_id) {
        const preview = extractTextPreview(d.prompt ?? d.content ?? d.text ?? '');
        if (preview) {
          turnInputs.set(String(obj.turn_id), preview);
          previewRefs[String(obj.turn_id)] = [offset, length];
        }
        continue;
      }

      if (ev === 'turn.end' && obj.turn_id) {
        if (d.task_id) taskIdSet.add(String(d.task_id));
        turnEnds.set(String(obj.turn_id), {
          turnId: String(obj.turn_id),
          taskId: String(d.task_id || ''),
          stopReason: String(d.stop_reason || ''),
          durationMs: Number(d.duration_ms || 0),
          usage: d.usage && typeof d.usage === 'object' ? d.usage : null,
          timestampMs,
        });
        continue;
      }

      if (ev === 'model.routing') {
        if (d.phase === 'bound') {
          routingCount += 1;
          routingEvents.push({
            timestampMs,
            turnId: String(obj.turn_id || ''),
            strategy: String(d.strategy || ''),
            mode: String(d.decision?.mode || ''),
            reason: String(d.decision?.reason || ''),
            previousModel: String(d.previous_model || ''),
            actualModel: String(d.actual_model || ''),
          });
        }
        continue;
      }

      if (ev === 'completion.check') {
        completionChecks.push({
          timestampMs,
          turnId: String(obj.turn_id || d.turn_id || ''),
          passed: Boolean(d.passed),
          checks: Array.isArray(d.checks) ? d.checks : [],
          issues: Array.isArray(d.issues) ? d.issues : [],
        });
        continue;
      }

      if (ev === 'tool.request') {
        const tcid = obj.tool_call_id;
        if (!tcid) continue;
        const toolName = String(d.tool_name || '');
        const toolId = d.tool_id || null;
        const serverName = d.server_name || null;
        const isMcp = Boolean(serverName || (typeof toolId === 'string' && toolId.startsWith('mcp:')));
        if (isMcp && toolName) knownMcpTools.add(toolName);
        pendingTools.set(tcid, {
          id: String(tcid),
          turnId: String(obj.turn_id || ''),
          step: Number(obj.step || 0),
          timestampMs,
          toolName,
          toolId,
          serverName,
          isMcp,
          parallel: Boolean(d.parallel),
        });
        continue;
      }

      if (ev === 'tool.response') {
        const tcid = obj.tool_call_id;
        if (!tcid) continue;
        const req = pendingTools.get(tcid);
        const toolName = String(req?.toolName || d.tool_name || '');
        const toolId = req?.toolId ?? d.tool_id ?? null;
        const serverName = req?.serverName ?? d.server_name ?? null;
        const isMcp = Boolean(
          req?.isMcp || serverName || (typeof toolId === 'string' && toolId.startsWith('mcp:')),
        );
        if (isMcp && toolName) knownMcpTools.add(toolName);
        const rawOut =
          typeof d.model_content === 'string'
            ? d.model_content
            : typeof d.content === 'string'
              ? d.content
              : '';
        toolCalls.push({
          id: String(tcid),
          turnId: req?.turnId || String(obj.turn_id || ''),
          step: req?.step ?? Number(obj.step || 0),
          timestampMs: req?.timestampMs || timestampMs,
          toolName,
          toolId,
          serverName,
          isMcp,
          parallel: req ? req.parallel : Boolean(d.parallel),
          durationMs: Number(d.duration_ms || 0),
          success: d.success !== false && !d.error,
          error: d.error ? '工具未成功' : null,
          exitCode: Number.isInteger(d.exit_code) ? d.exit_code : null,
          policy: d.policy_decision?.type || '',
          outputChars: rawOut.length,
        });
        pendingTools.delete(tcid);
        continue;
      }

      let cid = obj.llm_call_id;
      // Some clients omit the call ID on payload events. Never guess among parallel requests.
      if (!cid && ev === 'llm.request_payload' && obj.turn_id && d.model) {
        const candidates = [...inFlight].filter(([, r]) =>
          r.turnId === obj.turn_id && r.model === d.model && timestampMs >= r.at);
        if (candidates.length === 1 && !payloads.has(candidates[0][0])) cid = candidates[0][0];
      }
      if (!cid) continue;
      if (ev === 'llm.response' || ev === 'llm.error') {
        inFlight.delete(cid);
        if (recorded.has(cid)) continue;
        recorded.add(cid);
      }

      if (ev === 'llm.request') {
        inFlight.set(cid, { turnId: obj.turn_id, model: d.model, at: timestampMs });
        const msgs = Array.isArray(d.messages) ? d.messages : [];
        const roleChars = { system: 0, user: 0, assistant: 0, tool: 0 };
        for (const msg of msgs) {
          if (!msg || typeof msg !== 'object') continue;
          const role = String(msg.role || 'other');
          const c = msg.content;
          const len =
            typeof c === 'string' ? c.length : c != null ? JSON.stringify(c).length : 0;
          if (role === 'system' || role === 'user' || role === 'assistant' || role === 'tool') {
            roleChars[role] += len;
          }
        }
        const tools = Array.isArray(d.tools) ? d.tools : [];
        const toolSpecs = tools.map((t) => ({
          name: String(t?.name || t?.function?.name || ''),
          len: JSON.stringify(t || {}).length,
        }));
        reqs.set(cid, {
          streaming: Boolean(d.streaming),
          callKindRaw: d.call_kind || '',
          thinkingEnabled: Boolean(d.thinking_enabled),
          roleChars,
          toolSpecs,
          toolCount: tools.length,
        });
      } else if (ev === 'llm.request_payload') {
        payloads.set(cid, {
          budgetBytes: Number(d.budget_bytes || d.max_body_bytes || 0),
          bodyBytes: Number(d.body_bytes || d.original_body_bytes || 0),
          imageCount: Number(d.image_count || 0),
        });
      } else if (ev === 'llm.response') {
        const u = d.usage || {};
        const t = d.timing || {};
        const req = reqs.get(cid) || {};
        const pl = payloads.get(cid) || {};
        reqs.delete(cid);
        payloads.delete(cid);
        const toolCallsArr = Array.isArray(d.tool_calls) ? d.tool_calls : [];
        const hasToolCalls = toolCallsArr.length > 0;
        const { callKind, callKindLabel } = classifyTraceCall(req.callKindRaw, req.streaming, hasToolCalls);

        const promptTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
        const rawCached =
          u.prompt_tokens_details?.cached_tokens ??
          u.cache_read_input_tokens ??
          u.cached_tokens;
        const cacheReported = rawCached !== undefined && rawCached !== null && Number.isFinite(Number(rawCached));
        const cachedTokens = cacheReported ? Math.max(0, Math.round(Number(rawCached))) : 0;
        const cacheHitPct =
          cacheReported && promptTokens > 0
            ? Number(Math.min(100, (cachedTokens / promptTokens) * 100).toFixed(1))
            : null;
        const completionTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
        const totalTokens = Number(u.total_tokens || promptTokens + completionTokens);

        const rawTtfb = t.first_content_ms ?? (req.streaming === false ? null : t.first_event_ms ?? t.ttfb_ms);
        const ttfbMs = rawTtfb != null && Number.isFinite(Number(rawTtfb)) ? Math.max(0, Number(rawTtfb)) : null;
        const durationMs = Math.max(0, Number(t.duration_ms || 0));
        const genMs = durationMs > 0 && ttfbMs != null && durationMs > ttfbMs ? durationMs - ttfbMs : durationMs;
        const tokPerSec =
          completionTokens > 0 && genMs > 0 ? Number((completionTokens / (genMs / 1000)).toFixed(1)) : 0;
        const overallTokPerSec =
          completionTokens > 0 && durationMs > 0
            ? Number((completionTokens / (durationMs / 1000)).toFixed(1))
            : 0;

        const thinkChars = typeof d.thinking === 'string' ? d.thinking.length : 0;
        const replyChars = typeof d.content === 'string' ? d.content.length : 0;
        const calledToolNames = toolCallsArr
          .map((tc) => tc?.function?.name || tc?.name || '')
          .filter(Boolean);

        calls.push({
          callId: String(cid),
          turnId: String(obj.turn_id || ''),
          step: Number(obj.step || 0),
          timestampMs,
          model: String(d.model || 'unknown'),
          provider: String(d.provider || 'openai'),
          callKind,
          callKindLabel,
          hasToolCalls,
          toolCallCount: toolCallsArr.length,
          tools: calledToolNames,
          finishReason: String(d.finish_reason || ''),
          isError: false,
          errorType: '',
          promptTokens,
          cachedTokens,
          cacheReported,
          cacheHitPct,
          completionTokens,
          totalTokens,
          ttfbMs,
          durationMs,
          genMs,
          tokPerSec,
          overallTokPerSec,
          thinkChars,
          replyChars,
          budgetBytes: pl.budgetBytes || 0,
          bodyBytes: pl.bodyBytes || 0,
          imageCount: pl.imageCount || 0,
          roleChars: req.roleChars || { system: 0, user: 0, assistant: 0, tool: 0 },
          toolCount: req.toolCount || 0,
          toolSpecs: req.toolSpecs || [],
          mcpToolCount: 0,
          toolsChars: 0,
          nativeToolChars: 0,
          mcpToolChars: 0,
        });
      } else if (ev === 'llm.error') {
        const t = d.timing || {};
        const req = reqs.get(cid) || {};
        const pl = payloads.get(cid) || {};
        reqs.delete(cid);
        payloads.delete(cid);
        const errorType = String(d.error_type || 'Error');
        const durationMs = Math.max(0, Number(t.duration_ms || 0));

        errors.push({
          callId: String(cid),
          turnId: String(obj.turn_id || ''),
          timestampMs,
          model: String(d.model || 'unknown'),
          errorType,

          durationMs,
        });

        calls.push({
          callId: String(cid),
          turnId: String(obj.turn_id || ''),
          step: Number(obj.step || 0),
          timestampMs,
          model: String(d.model || 'unknown'),
          provider: String(d.provider || 'openai'),
          callKind: 'error',
          callKindLabel: `异常·${errorType}`,
          hasToolCalls: false,
          toolCallCount: 0,
          tools: [],
          finishReason: errorType,
          isError: true,
          errorType,
          promptTokens: 0,
          cachedTokens: 0,
          cacheReported: false,
          cacheHitPct: null,
          completionTokens: 0,
          totalTokens: 0,
          ttfbMs: null,
          durationMs,
          genMs: 0,
          tokPerSec: 0,
          overallTokPerSec: 0,
          thinkChars: 0,
          replyChars: 0,
          budgetBytes: pl.budgetBytes || 0,
          bodyBytes: pl.bodyBytes || 0,
          imageCount: pl.imageCount || 0,
          roleChars: req.roleChars || { system: 0, user: 0, assistant: 0, tool: 0 },
          toolCount: req.toolCount || 0,
          toolSpecs: req.toolSpecs || [],
          mcpToolCount: 0,
          toolsChars: 0,
          nativeToolChars: 0,
          mcpToolChars: 0,
        });
      }
    }

  }

  function snapshot(st) {
    const isMcpTool = (n) =>
      knownMcpTools.has(n) || /^mcp|^connector|__|^(web_search|web_extract)$/i.test(n);

    const summaries = calls.map(c => {
      let mcpToolCount = 0;
      let toolsChars = 0;
      let nativeToolChars = 0;
      let mcpToolChars = 0;
      for (const spec of c.toolSpecs || []) {
        toolsChars += spec.len;
        if (isMcpTool(spec.name)) {
          mcpToolCount += 1;
          mcpToolChars += spec.len;
        } else {
          nativeToolChars += spec.len;
        }
      }
      const {toolSpecs, ...summary} = c;
      return { ...summary, mcpToolCount, toolsChars, nativeToolChars, mcpToolChars };
    });

    const trace = {
      exists: true,
      filePath,
      stemId: stemSessionId,
      mtimeMs: st.mtimeMs,
      size: st.size,
      createdAtMs: minTs || st.birthtimeMs || st.mtimeMs,
      updatedAtMs: maxTs || st.mtimeMs,
      meta: {...meta, taskIds: Array.from(taskIdSet)},
      previewRefs: {...previewRefs},
      calls: summaries,
      toolCalls: toolCalls.slice(),
      errors: errors.slice(),
      completionChecks: completionChecks.slice(),
      routingCount,
      routingEvents: routingEvents.slice(),
      turnInputs: Object.fromEntries(turnInputs),
      turnEnds: Array.from(turnEnds.values()),
    };

    return trace;
  }
  return { consume, snapshot };
}

function loadTraceArchive(archivePath) {
  if (!archivePath) return { version: 1, sessions: {} };
  const sig = fileSignature(archivePath);
  const prior = traceArchiveMemoryCache.get(archivePath);
  if (prior?.sig === sig) return prior.value;
  const empty = { version: 1, sessions: {} };
  if (!fs.existsSync(archivePath)) {
    remember(traceArchiveMemoryCache, archivePath, {sig, value:empty}, 8);
    return empty;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
      const normalized = { version: 1, sessions: { ...parsed.sessions } };
      remember(traceArchiveMemoryCache, archivePath, {sig, value:normalized}, 8);
      return normalized;
    }
  } catch {
    // ignore corrupted archive
  }
  remember(traceArchiveMemoryCache, archivePath, {sig, value:empty}, 8);
  return empty;
}

/**
 * Scan all trace files in `traceDirs`, sync compact privacy-safe telemetry into `trace-archive.json`,
 * and return a fast lookup map keyed by stemId / sessionId / acpSessionId / taskId.
 */
export function loadTracesAndSyncArchive(traceDirs, archivePath, nowMs = Date.now(), profileIds = new Set()) {
  const archive = loadTraceArchive(archivePath);
  let archiveDirty = false;

  const archivedFiles = new Map(Object.values(archive.sessions)
    .filter(item => item?.fileSig && item.stemId)
    .map(item => [item.stemId, item]));
  const liveByKey = new Map();
  const liveList = [];
  const liveFiles = new Set();

  for (const dir of traceDirs || []) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const stemId = entry.name.slice(0, -'.jsonl'.length);
      const fp = path.join(dir, entry.name);
      liveFiles.add(fp);
      const fileSig = fileSignature(fp);
      const prior = archivedFiles.get(stemId);
      let trace = traceFileCache.get(fp)?.sig === fileSig ? traceFileCache.get(fp).trace : null;
      if (!trace && prior?.fileSig === fileSig && Array.isArray(prior.calls) && prior.meta) {
        try {
          const turnInputs = readPreviews(fp, prior.previewRefs,
            d => extractTextPreview(d.prompt ?? d.content ?? d.text ?? ''));
          trace = { ...prior, exists: true, filePath: fp, turnInputs };
          traceFileCache.set(fp, {sig:fileSig, trace});
        } catch { /* Rebuild from the source on a stale index. */ }
      }
      trace ??= parseTraceFile(fp, stemId);
      if (!trace) continue;
      liveList.push(trace);

      const keys = [
        stemId,
        trace.meta.sessionId,
        trace.meta.acpSessionId,
        ...(trace.meta.taskIds || []),
      ].filter(Boolean);

      for (const k of keys) {
        if (!liveByKey.has(k)) liveByKey.set(k, trace);
      }

      if (archivePath) {
        const archiveKey = trace.meta.acpSessionId || stemId;
        const existing = archive.sessions[archiveKey];
        if (!existing || existing.fileSig !== fileSig) {
          // Persist privacy-safe structural trace telemetry only (never user prompts or reply text)
          archive.sessions[archiveKey] = {
            fileSig, stemId, previewRefs: trace.previewRefs,
            mtimeMs: trace.mtimeMs,
            size: trace.size,
            archivedAtMs: nowMs,
            createdAtMs: trace.createdAtMs,
            updatedAtMs: trace.updatedAtMs,
            meta: trace.meta,
            calls: trace.calls,
            toolCalls: trace.toolCalls,
            errors: trace.errors,
            completionChecks: trace.completionChecks,
            routingCount: trace.routingCount,
            routingEvents: trace.routingEvents,
            turnEnds: trace.turnEnds,
          };
          archiveDirty = true;
        }
      }
    }
  }

  // Sweep vanished files after scanning, rather than evicting the next
  // file in directory order on each cache miss.
  for (const file of traceFileCache.keys()) {
    if (!liveFiles.has(file)) traceFileCache.delete(file);
  }
  if (archiveDirty && archivePath) {
    saveIndex(archivePath, archive);
    remember(traceArchiveMemoryCache, archivePath, {sig:fileSignature(archivePath), value:archive}, 8);
  }

  const archivedByKey = new Map();
  // Retain access to earlier local traces, without copying mixed-profile data to v2.
  const legacy = archivePath && profileIds.size
    ? loadTraceArchive(path.join(path.dirname(archivePath), 'trace-archive.json')).sessions
    : {};
  const entries = new Map(Object.entries(archive.sessions || {}));
  for (const [key, item] of Object.entries(legacy)) {
    if (entries.has(key) || !item?.meta) continue;
    if (![key, item.meta.acpSessionId, item.meta.sessionId, ...(item.meta.taskIds || [])]
        .some(id => id && profileIds.has(id))) continue;
    entries.set(key, {
      ...item,
      toolCalls: (item.toolCalls || []).map(t => ({ ...t, error: t.error ? '工具未成功' : null })),
      calls: (item.calls || []).map(c => c.callKind === 'main' ? c : { ...c, ttfbMs: null }),
    });
  }
  for (const [k, entry] of entries) {
    const hydrated = {
      exists: true,
      archived: true,
      stemId: k,
      mtimeMs: entry.mtimeMs || 0,
      size: entry.size || 0,
      createdAtMs: entry.createdAtMs || 0,
      updatedAtMs: entry.updatedAtMs || 0,
      meta: entry.meta || { sessionId: k, acpSessionId: k, taskIds: [] },
      calls: Array.isArray(entry.calls) ? entry.calls : [],
      toolCalls: Array.isArray(entry.toolCalls) ? entry.toolCalls : [],
      errors: Array.isArray(entry.errors) ? entry.errors : [],
      completionChecks: Array.isArray(entry.completionChecks) ? entry.completionChecks : [],
      routingCount: Number(entry.routingCount || 0),
      routingEvents: Array.isArray(entry.routingEvents) ? entry.routingEvents : [],
      turnInputs: {},
      turnEnds: Array.isArray(entry.turnEnds) ? entry.turnEnds : [],
    };
    const keys = [
      k,
      hydrated.meta.sessionId,
      hydrated.meta.acpSessionId,
      ...(hydrated.meta.taskIds || []),
    ].filter(Boolean);
    for (const key of keys) {
      if (!archivedByKey.has(key)) archivedByKey.set(key, hydrated);
    }
  }

  return {
    liveCount: liveList.length,
    archivedCount: entries.size,
    resolveTrace(...candidateIds) {
      for (const id of candidateIds) {
        if (!id) continue;
        if (liveByKey.has(id)) return { trace: liveByKey.get(id), source: 'live' };
      }
      for (const id of candidateIds) {
        if (!id) continue;
        if (archivedByKey.has(id)) return { trace: archivedByKey.get(id), source: 'archive' };
      }
      return { trace: null, source: '' };
    },
  };
}

function loadPointsLedger(ledgerPath) {
  const empty = { version: 1, archivedBySession: {}, exactBySession: {}, activeLog: null };
  if (!ledgerPath || !fs.existsSync(ledgerPath)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        version: 1,
        archivedBySession:
          parsed.archivedBySession && typeof parsed.archivedBySession === 'object'
            ? { ...parsed.archivedBySession }
            : {},
        exactBySession:
          parsed.exactBySession && typeof parsed.exactBySession === 'object'
            ? { ...parsed.exactBySession }
            : {},
        activeLog: parsed.activeLog && typeof parsed.activeLog === 'object' ? parsed.activeLog : null,
      };
    }
  } catch {
    // ignore
  }
  return empty;
}

/**
 * Source 4: Read `available_points` and per-session points consumption from Chromium Local Storage LevelDB `.log`,
 * overlaid with authoritative per-session points passed from the host billing API when available.
 */
export function readLocalStoragePoints(leveldbDir, ledgerPath = '', hostExactPoints = null, resolveId = id => id) {
  const exists = Boolean(leveldbDir && fs.existsSync(leveldbDir));
  const empty = {
    exists,
    lastTouchedSessionId: null,
    leveldbMtimeMs: 0,
    availablePoints: null,
    enterpriseTopupPoints: null,
    totalTrackedPoints: 0,
    exactBySession: {},
    pointsBySession: {},
  };
  const ledger = cachedFile(ledgerPath, loadPointsLedger);
  // Old ledgers have cumulative readings but no timestamps. Prefer a canonical
  // entry over its aliases until the host provides a fresh reading (including 0).
  const confirmed = new Map();
  for (const [id, value] of Object.entries(ledger.exactBySession)) {
    if (!Number.isFinite(value) || value < 0) continue;
    const owner = resolveId(id);
    if (id === owner || !confirmed.has(owner)) confirmed.set(owner, value);
  }
  if (
    hostExactPoints &&
    typeof hostExactPoints.sessionId === 'string' &&
    hostExactPoints.sessionId.trim() &&
    typeof hostExactPoints.points === 'number' &&
    Number.isFinite(hostExactPoints.points) &&
    hostExactPoints.points >= 0
  ) {
    confirmed.set(resolveId(hostExactPoints.sessionId.trim()), Math.round(hostExactPoints.points * 100) / 100);
  }
  const exactBySession = Object.fromEntries(confirmed);

  const persistLedger = (nextLedger) => {
    if (!ledgerPath || JSON.stringify(ledger) === JSON.stringify(nextLedger)) return;
    try {
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.writeFileSync(ledgerPath, JSON.stringify(nextLedger, null, 2), 'utf8');
    } catch {
      // ignore ledger write error
    }
  };

  const finalize = (basePointsBySession, nextLedger, extras = {}) => {
    persistLedger(nextLedger);
    // Balance deltas are additive. A confirmed total supersedes all of the
    // session's deltas, even when the log used a different ID.
    const estimates = new Map();
    for (const [id, delta] of Object.entries(basePointsBySession)) {
      const owner = resolveId(id);
      if (!confirmed.has(owner)) estimates.set(owner, (estimates.get(owner) || 0) + (Number(delta) || 0));
    }
    const pointsBySession = { ...Object.fromEntries(estimates), ...exactBySession };
    const totalTrackedPoints = Object.values(pointsBySession).reduce(
      (acc, v) => acc + (Number(v) || 0),
      0,
    );
    return {
      ...empty,
      ...extras,
      exactBySession,
      totalTrackedPoints,
      pointsBySession,
    };
  };

  const fromLedger = (extras) =>
    finalize(ledger.archivedBySession, { ...ledger, exactBySession }, extras);

  if (!exists) return fromLedger();
  try {
    const files = fs
      .readdirSync(leveldbDir)
      .filter((name) => name.endsWith('.log'))
      .map((name) => {
        const full = path.join(leveldbDir, name);
        const st = fs.statSync(full);
        return { name, full, mtimeMs: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (!files.length) return fromLedger();

    const newest = files[0];
    const parsed = cachedFile(newest.full, parseBalanceLog);
    if (!parsed) return fromLedger({ leveldbMtimeMs: newest.mtimeMs });
    const { events, enterpriseTopupPoints } = parsed;
    const sameActiveLog = ledger.activeLog && ledger.activeLog.name === newest.name;
    const archivedBySession = { ...ledger.archivedBySession };
    let seedBalance = null;
    let seedSessionId = null;

    if (sameActiveLog && ledger.activeLog) {
      if (typeof ledger.activeLog.seedBalance === 'number') seedBalance = ledger.activeLog.seedBalance;
      if (ledger.activeLog.seedSessionId) seedSessionId = ledger.activeLog.seedSessionId;
    } else if (ledger.activeLog) {
      for (const [sid, pts] of Object.entries(ledger.activeLog.bySession || {})) {
        archivedBySession[sid] = (Number(archivedBySession[sid]) || 0) + (Number(pts) || 0);
      }
      if (typeof ledger.activeLog.lastBalance === 'number') seedBalance = ledger.activeLog.lastBalance;
      if (ledger.activeLog.lastSessionId) seedSessionId = ledger.activeLog.lastSessionId;
    }

    let prevPoints = seedBalance;
    let currentSessionId = seedSessionId;
    const activeBySession = {};
    let lastTouchedSessionId = currentSessionId;
    // A previous file's last balance can seed deltas, but is not a reading from this log.
    let availablePoints = null;

    for (const ev of events) {
      if (ev.kind === 'snap') {
        currentSessionId = ev.val;
        lastTouchedSessionId = ev.val;
      } else if (ev.kind === 'pts') {
        const pts = ev.val;
        if (prevPoints !== null && pts < prevPoints) {
          const delta = prevPoints - pts;
          const sid = currentSessionId || '__unattributed__';
          activeBySession[sid] = (Number(activeBySession[sid]) || 0) + delta;
        }
        prevPoints = pts;
        availablePoints = pts;
      }
    }

    const nextLedger = {
      version: 1,
      archivedBySession,
      exactBySession,
      activeLog: {
        name: newest.name,
        seedBalance,
        seedSessionId,
        lastBalance: prevPoints,
        lastSessionId: currentSessionId,
        bySession: activeBySession,
      },
    };

    const pointsBySession = { ...archivedBySession };
    for (const [sid, pts] of Object.entries(activeBySession)) {
      pointsBySession[sid] = (Number(pointsBySession[sid]) || 0) + (Number(pts) || 0);
    }

    return finalize(pointsBySession, nextLedger, {
      exists: true,
      lastTouchedSessionId,
      leveldbMtimeMs: newest.mtimeMs,
      availablePoints,
      enterpriseTopupPoints,
    });
  } catch {
    // Chromium can rotate the file between listing and reading it. Keep host totals.
    return fromLedger();
  }
}

function parseBalanceLog(file) {
  const maxBytes = 4 * 1024 * 1024;
  const rawText =
    fs.statSync(file).size <= maxBytes ? fs.readFileSync(file, 'latin1') : readTailText(file, maxBytes);
  if (!rawText) return null;

  const events = [];
  const sessRe =
    /(?:office-desktop:local-task-snapshot:v1:|raccoon-desktop:conversation-thinking:)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
  let m;
  while ((m = sessRe.exec(rawText)) !== null) {
    events.push({ offset: m.index, kind: 'snap', val: m[1] });
  }
  const ptsRe = /"available_points":(\d+)/g;
  while ((m = ptsRe.exec(rawText)) !== null) {
    events.push({ offset: m.index, kind: 'pts', val: Number(m[1]) });
  }
  events.sort((a, b) => a.offset - b.offset);

  let enterpriseTopupPoints = null;
  const topupRe = /"enterprise_topup_points":(\d+)/g;
  while ((m = topupRe.exec(rawText)) !== null) {
    enterpriseTopupPoints = Number(m[1]);
  }
  return {events, enterpriseTopupPoints};
}

function parseRoutingLogDict(routingStr) {
  if (!routingStr) return null;
  const head = routingStr.split("'candidates':")[0] || routingStr;
  const mode = head.match(/'mode'\s*:\s*'([^']*)'/)?.[1] || '';
  const reason = head.match(/'reason'\s*:\s*'([^']*)'/)?.[1] || '';
  const selectedModel = head.match(/'selected_model'\s*:\s*'([^']*)'/)?.[1] || '';
  const tagsRaw = head.match(/'task_tags'\s*:\s*\[([^\]]*)\]/)?.[1] || '';
  const taskTags = [];
  let tm;
  const tagRe = /'([^']+)'/g;
  while ((tm = tagRe.exec(tagsRaw)) !== null) taskTags.push(tm[1]);
  const candPart = routingStr.split("'candidates':")[1] || '';
  const candidates = [];
  for (const chunk of candPart.split(/(?=\{'model'\s*:)/)) {
    const mModel = chunk.match(/^\{\s*'model'\s*:\s*'([^']+)'/);
    if (!mModel) continue;
    candidates.push({
      model: mModel[1],
      abilityLevel: Number(chunk.match(/'ability_level'\s*:\s*(\d+)/)?.[1] || 0),
      score: Number(chunk.match(/'score'\s*:\s*(-?\d+)/)?.[1] || 0),
      selected: /'selected'\s*:\s*True/.test(chunk),
    });
  }
  return { mode, reason, selectedModel, taskTags, candidates };
}

/**
 * Source 5: Parse tail of `logs/box-agent.log` for cache fingerprints, routing decisions & background counts.
 */
export function readBoxAgentLog(logPath) {
  return cachedFile(logPath, parseAgentLog);
}

function parseAgentLog(logPath) {
  const empty = {
    exists: Boolean(logPath && fs.existsSync(logPath)),
    fingerprintsBySession: new Map(),
    activePromptBySession: new Map(),
    routingDecisions: [],
    followUpCount: 0,
    injectedCount: 0,
  };
  const text = readTailText(logPath, 524288);
  if (!text) return empty;

  const fingerprintsBySession = new Map();
  const activePromptBySession = new Map();
  const routingDecisions = [];
  let lastEventMs = 0;
  let followUpCount = 0;
  let injectedCount = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const tsMatch = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/);
    const tsMs = tsMatch ? Date.parse(tsMatch[1]) : 0;

    if (tsMs) lastEventMs = Math.max(tsMs, lastEventMs);
    if (line.includes('llm/cache_fingerprint')) {
      if (line.includes('payload_redacted')) continue;
      const sid = line.match(/session_id=(\S+)/)?.[1] || '';
      const sysChars = Number(line.match(/system_prompt_chars=(\d+)/)?.[1] || 0);
      const toolCount = Number(line.match(/\btool_count=(\d+)/)?.[1] || 0);
      const mcpToolCount = Number(line.match(/\bmcp_tool_count=(\d+)/)?.[1] || 0);
      const filteredSkillCount = Number(line.match(/\bfiltered_skill_count=(\d+)/)?.[1] || 0);
      const preloadedSkillCount = Number(line.match(/\bpreloaded_skill_count=(\d+)/)?.[1] || 0);
      const filteredSkillsRaw = line.match(/\bfiltered_skills=([^\s]+)/)?.[1] || '';
      const filteredSkills =
        filteredSkillsRaw && filteredSkillsRaw !== 'none'
          ? filteredSkillsRaw.split(',').map((x) => x.trim()).filter(Boolean)
          : [];
      if (sid) {
        fingerprintsBySession.set(sid, {
          acpSessionId: sid,
          systemPromptChars: sysChars,
          toolCount,
          mcpToolCount,
          filteredSkillCount,
          preloadedSkillCount,
          filteredSkills,
          updatedAtMs: tsMs,
        });
      }
    } else if (line.includes('session/prompt')) {
      const upstream = line.match(/upstream_session_id=(\S+)/)?.[1] || '';
      const turnId = line.match(/turn_id=(\S+)/)?.[1] || '';
      if (upstream) {
        activePromptBySession.set(upstream, { startedAtMs: tsMs, turnId, running: true });
      }
    } else if (line.includes('session/done')) {
      const upstream = line.match(/upstream_session_id=(\S+)/)?.[1] || '';
      const turnId = line.match(/turn_id=(\S+)/)?.[1] || '';
      if (upstream) {
        const prev = activePromptBySession.get(upstream);
        if (!prev || !turnId || prev.turnId === turnId || tsMs >= prev.startedAtMs) {
          activePromptBySession.set(upstream, {
            startedAtMs: prev?.startedAtMs || tsMs,
            doneAtMs: tsMs,
            turnId,
            running: false,
          });
        }
      }
    } else if (
      line.includes('context_summary/model_routing') ||
      line.includes('llm/prompt_model_routing')
    ) {
      const isPromptRouting = line.includes('llm/prompt_model_routing');
      const sid = line.match(/session_id=(\S+)/)?.[1] || '';
      const model = line.match(/\bmodel=(\S+)/)?.[1] || '';
      const routingIdx = line.indexOf('routing={');
      const parsedRouting =
        routingIdx >= 0 ? parseRoutingLogDict(line.slice(routingIdx + 8)) : null;
      routingDecisions.push({
        timestampMs: tsMs,
        kind: isPromptRouting ? 'prompt' : 'context_summary',
        sessionId: sid,
        model: model || parsedRouting?.selectedModel || '',
        mode: parsedRouting?.mode || '',
        reason: parsedRouting?.reason || '',
        taskTags: parsedRouting?.taskTags || [],
        candidates: parsedRouting?.candidates || [],
      });
    } else if (line.includes('follow_up_suggestions/generated')) {
      followUpCount += 1;
    } else if (line.includes('session/injected')) {
      injectedCount += 1;
    }
  }

  return {
    exists: true,
    fingerprintsBySession,
    activePromptBySession,
    lastEventMs,
    routingDecisions: routingDecisions.slice(-20),
    followUpCount,
    injectedCount,
  };
}

/**
 * Source 6: Read `default-session-model-binding.json` & `memory/memory-v2.sqlite`.
 */
export function readEnvironmentSources(modelBindingPath, memoryDbPath) {
  let defaultModel = '';
  let routingPool = [];
  const bindingExists = Boolean(modelBindingPath && fs.existsSync(modelBindingPath));
  if (bindingExists) {
    try {
      const raw = JSON.parse(fs.readFileSync(modelBindingPath, 'utf8'));
      const mb = raw?.modelBinding || {};
      const models = Array.isArray(mb?.autoRouting?.models) ? mb.autoRouting.models : [];
      defaultModel = String(mb.model || '');
      routingPool = models.map((m) => ({
        model: String(m.model || ''),
        abilityLevel: Number(m.abilityLevel || 0),
        contextWindow: Number(m.contextWindow || 1000000),
        maxTokens: Number(m.maxTokens || 100000),
        tags: Array.isArray(m.tags) ? m.tags : [],
      }));
    } catch {
      // ignore
    }
  }

  const memoryV2 = {
    exists: Boolean(memoryDbPath && fs.existsSync(memoryDbPath)),
    experienceJobsTotal: 0,
    qaHandoffsCount: 0,
    turnBindingsCount: 0,
    entryCacheCount: 0,
  };

  if (memoryV2.exists && hasSqliteSupport()) {
    let db = null;
    try {
      db = new DatabaseSync(memoryDbPath, { readOnly: true });
      const count = (tbl) => {
        try {
          return Number(db.prepare(`SELECT COUNT(*) AS c FROM "${tbl}"`).get()?.c || 0);
        } catch {
          return 0;
        }
      };
      memoryV2.experienceJobsTotal = count('experience_jobs');
      memoryV2.qaHandoffsCount = count('qa_handoffs');
      memoryV2.turnBindingsCount = count('turn_bindings');
      memoryV2.entryCacheCount = count('entry_cache');
    } catch {
      // ignore
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    bindingExists,
    defaultModel,
    routingPool,
    memoryV2,
  };
}
