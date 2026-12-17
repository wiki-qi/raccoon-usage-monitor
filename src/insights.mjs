// Durations are wall-clock milliseconds. Never add overlapping requests to a turn.
function unionMs(intervals) {
  let end = -Infinity;
  let total = 0;
  for (const [a, b] of intervals.sort((x, y) => x[0] - y[0])) {
    total += Math.max(0, b - Math.max(a, end));
    end = Math.max(b, end);
  }
  return total;
}

export function timingForTurn(steps, tools, end, sqliteDuration, bounds) {
  const models = steps.filter(s => !s.aggregate && s.durationMs > 0)
    .map(s => [s.timestamp - s.durationMs, s.timestamp]);
  const actions = tools.filter(t => t.durationMs > 0)
    .map(t => [t.timestampMs, t.timestampMs + t.durationMs]);
  const all = [...models, ...actions];
  const span = all.length ? Math.max(...all.map(r => r[1])) - Math.min(...all.map(r => r[0])) : 0;
  const durationMs = end?.durationMs || sqliteDuration || bounds || span || 0;
  const source = end?.durationMs ? 'Trace' : sqliteDuration ? '客户端' : bounds ? '永久日志' : '估算';
  const modelMs = unionMs(models);
  const toolMs = unionMs(actions);
  const busy = unionMs(all);
  return {
    durationMs, source, modelMs, toolMs, overlapMs: modelMs + toolMs - busy,
    parallelMs: actions.reduce((n, [a,b]) => n + b - a, 0) - toolMs,
    otherMs: models.length === steps.length && busy <= durationMs ? durationMs - busy : null,
  };
}

export function decorateTurns(session) {
  const ends = new Map((session.turnEnds || []).map(t => [t.turnId, t]));
  const tools = session.toolCalls || [];
  let prior;
  for (const turn of session.turnsList) {
    const steps = turn.steps;
    const id = steps.find(s => s.turnId)?.turnId;
    const matched = tools.filter(t => id && t.turnId ? t.turnId === id : t.turn === turn.turn);
    const first = steps[0];
    turn.timing = timingForTurn(steps, matched, ends.get(id), first?.sqliteDuration, first?.turnDuration);
    if (turn.timing.durationMs) turn.durationMs = turn.timing.durationMs;
    if (turn.timing.durationMs && turn.startTimestamp === turn.timestamp && !first?.aggregate)
      turn.startTimestamp = turn.timestamp - turn.timing.durationMs;
    for (const step of steps) {
      if (step.cacheReported && prior?.cacheReported && step.cacheHitPct != null && prior.cacheHitPct != null) {
        const drop = prior.cacheHitPct - step.cacheHitPct;
        if (drop >= 15) {
          const signals = [];
          if (step.model !== prior.model) signals.push('模型切换');
          if (step.isCompaction) signals.push('记录到压缩');
          if (step.schemaChanged) signals.push('工具定义变化');
          if (step.promptTokens > prior.promptTokens) signals.push('输入增长');
          if (step.cachedTokens < prior.cachedTokens) signals.push('命中量减少');
          step.cacheDrop = { points: +drop.toFixed(1), signals };
        }
      }
      prior = step;
    }
  }
}

export function sessionInsights(session) {
  const calls = session.traceCalls || [];
  const background = new Map();
  let traceMain = 0;
  let cancelled = 0;
  for (const call of calls) {
    if (call.isError) {
      if (/cancel/i.test(call.errorType)) cancelled++;
      continue;
    }
    if (call.callKind === 'main') { traceMain++; continue; }
    const row = background.get(call.callKind) || { name: call.callKindLabel, count: 0, tokens: 0 };
    row.count++;
    row.tokens += call.totalTokens;
    background.set(call.callKind, row);
  }
  const reported = session.steps.filter(s => s.cacheReported);
  const children = session.children || [];
  const changes = session.activity?.changes || [];
  return {
    background: [...background.values()],
    backgroundTokens: calls.length ? [...background.values()].reduce((a, r) => a + r.tokens, 0) : null,
    mainCalls: session.steps.reduce((n, s) => n + (s.callCount || 1), 0),
    traceMain, cancelled, failedTools: session.toolCalls.filter(t => !t.success).length,
    cacheSteps: reported.length, cacheInput: session.reportedCachePromptTokens,
    uncached: reported.length ? Math.max(0, session.reportedCachePromptTokens - session.cachedTokens) : null,
    children, childTokens: children.reduce((a, c) => a + c.tokens, 0),
    compactions: session.compactions || [],
    skills: session.activity?.skills || [],
    files: (session.activity?.files || []).map(revs => ({ ...revs.at(-1), revisions: revs.length })),
    changes: ['added', 'modified', 'deleted'].map(k => changes.reduce((n, c) => n + c[k], 0)),
  };
}

export function rangeInsights(sessions, start, now, dayKey) {
  const models = new Map();
  const skills = new Map();
  const days = new Map();
  let artifacts = 0, revisions = 0, backgroundTokens = 0, backgroundCalls = 0, cacheSteps = 0;
  const calendar = new Date(now);
  calendar.setHours(0,0,0,0);
  calendar.setDate(calendar.getDate() - 83);
  for (let i = 0; i < 84; i++) {
    days.set(dayKey(calendar.getTime()), 0);
    calendar.setDate(calendar.getDate() + 1);
  }
  const inside = t => t >= start && t <= now;
  for (const session of sessions) {
    for (const step of session.steps) {
      const key = dayKey(step.timestamp);
      if (days.has(key) && step.timestamp <= now) days.set(key, days.get(key) + step.totalTokens);
      if (inside(step.timestamp) && step.cacheReported) cacheSteps++;
    }
    for (const c of session.traceCalls) {
      if (!inside(c.timestamp)) continue;
      const m = models.get(c.model) || { model: c.model, times: [], slow: 0, cancelled: 0, errors: 0, hours: Array.from({ length: 24 }, () => []) };
      models.set(c.model, m);
      if (c.isError) {
        if (/cancel/i.test(c.errorType)) m.cancelled++;
        else m.errors++;
      } else if (c.callKind !== 'main') {
        backgroundTokens += c.totalTokens;
        backgroundCalls++;
      } else if (Number.isFinite(c.ttfbMs)) {
        m.times.push(c.ttfbMs);
        m.hours[new Date(c.timestamp).getHours()].push(c.ttfbMs);
        if (c.ttfbMs > 5000) m.slow++;
      }
    }
    for (const skill of session.activity?.skills || []) {
      if (!inside(skill.timestamp)) continue;
      const row = skills.get(skill.name) || { name: skill.name, count: 0, preloaded: 0, succeeded: 0 };
      row.count++;
      if (skill.source === 'preloaded') row.preloaded++;
      if (skill.status === 'succeeded') row.succeeded++;
      skills.set(skill.name, row);
    }
    for (const file of session.activity?.files || []) {
      const n = file.filter(r => inside(r.timestamp)).length;
      if (n) artifacts++;
      revisions += n;
    }
  }
  function distribution(values) {
    values.sort((a,b) => a-b);
    const n = values.length;
    return { n, p50: n ? (values[Math.floor((n-1)/2)] + values[Math.floor(n/2)]) / 2 : null,
      p95: n ? values[Math.ceil(n * .95) - 1] : null };
  }
  return {
    models: [...models.values()].map(({ times, hours, ...m }) => ({
      ...m, ...distribution(times), hours: hours.map(distribution),
    })).filter(m => m.n || m.cancelled || m.errors).sort((a,b) => b.n - a.n),
    skills: [...skills.values()].sort((a,b) => b.count - a.count),
    calendar: [...days].map(([date,tokens]) => ({ date, tokens })),
    artifacts, revisions, backgroundTokens, backgroundCalls, cacheSteps,
  };
}
