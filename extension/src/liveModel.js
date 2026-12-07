'use strict';

/**
 * Live half of the world feed: reads the tail of events.jsonl and derives the
 * agent state the game shows (working / standing / sleeping / blocked).
 *
 * Deliberately free of the `vscode` module so it can be tested with plain node.
 */
const fs = require('node:fs');
const path = require('node:path');

const TAIL_BYTES = 32 * 1024;
const TOOL_SCAN_LINES = 200;
const SCAN_CONCURRENCY = 24;

function safeParse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function readTailLines(file, size) {
  const start = Math.max(0, size - TAIL_BYTES);
  const length = size - start;
  const buffer = Buffer.allocUnsafe(length);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buffer, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  let text = buffer.toString('utf8');
  if (start > 0) {
    // Первая строка почти наверняка обрезана — отбрасываем её.
    const newline = text.indexOf('\n');
    text = newline >= 0 ? text.slice(newline + 1) : '';
  }
  return text.split('\n').filter((line) => line.trim());
}

function analyze(lines) {
  let lastEventAt = 0;
  let lastEventType = '';
  let awaitingTurn = false;
  let ended = false;
  let finished = false;
  let permissionState = '';
  const turns = new Set();
  const tools = new Map();
  const permissions = new Set();
  const resolved = new Set();
  for (const line of lines.slice(-TOOL_SCAN_LINES)) {
    const event = safeParse(line);
    if (!event?.type) continue;
    const { type, data = {} } = event;
    switch (type) {
      case 'user.message':
        ended = false;
        awaitingTurn = true;
        finished = false;
        break;
      case 'assistant.turn_start':
        finished = false;
        awaitingTurn = false;
        turns.add(data.turnId);
        break;
      case 'assistant.turn_end':
        awaitingTurn = false;
        turns.delete(data.turnId);
        break;
      case 'assistant.message':
        awaitingTurn = false;
        break;
      case 'tool.execution_start':
        if (data.toolCallId) tools.set(data.toolCallId, data.toolName);
        break;
      case 'tool.execution_complete':
        tools.delete(data.toolCallId);
        if (data.toolCallId) resolved.add(data.toolCallId);
        break;
      case 'permission.requested':
        permissions.add(data.requestId);
        permissionState = 'requested';
        break;
      case 'permission.completed':
        permissions.delete(data.requestId);
        if (data.requestId) resolved.add(data.requestId);
        permissionState = permissions.size ? 'requested' : 'completed';
        break;
      case 'session.task_complete':
      case 'session.shutdown':
      case 'session.start':
      case 'session.resume':
        awaitingTurn = false;
        turns.clear();
        tools.clear();
        permissions.clear();
        ended = type === 'session.shutdown';
        finished = ended || type === 'session.task_complete';
        permissionState = finished ? 'completed' : '';
        break;
      case 'session.usage_record':
        break;
      default:
        continue;
    }
    const parsed = Date.parse(event.timestamp);
    if (Number.isFinite(parsed)) lastEventAt = parsed;
    lastEventType = type;
  }

  const waiting = new Set(permissions);
  for (const [id, tool] of tools) {
    if (tool === 'ask_user' || tool === 'askUser') waiting.add(id);
  }
  return {
    lastEventAt,
    lastEventType,
    working: !ended && (awaitingTurn || turns.size > 0 || tools.size > 0),
    toolRunning: !ended && tools.size > 0,
    tool: Array.from(tools.values()).pop() || '',
    permissionState,
    waiting,
    resolved,
    finished,
    ended,
  };
}

function restRecord(file, stat) {
  return {
    file,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    lastEventAt: stat.mtimeMs,
    lastEventType: '',
    toolRunning: false,
    tool: '',
    permissionState: '',
    ended: false,
    stale: true,
  };
}

/**
 * Возвращает закэшированную активность, если размер и mtime не изменились.
 * Файлы, не менявшиеся дольше `freshMs`, не читаются вовсе: их агент спит,
 * а время последней активности уже известно из индекса.
 */
function readActivity(file, previous, freshMs) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) {
    return previous;
  }
  if (Number.isFinite(freshMs) && stat.mtimeMs < Date.now() - freshMs) {
    return restRecord(file, stat);
  }
  let analysis = {
    lastEventAt: 0,
    lastEventType: '',
    toolRunning: false,
    tool: '',
    permissionState: '',
    ended: false,
  };
  try {
    if (stat.size > 0) {
      analysis = analyze(readTailLines(file, stat.size));
    }
  } catch {
    /* хвост не читается: сессия остаётся в покое, скан не падает */
  }
  return { file, size: stat.size, mtimeMs: stat.mtimeMs, ...analysis };
}

async function readActivityAsync(file, previous, freshMs) {
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return null;
  }
  if (previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) {
    return previous;
  }
  if (Number.isFinite(freshMs) && stat.mtimeMs < Date.now() - freshMs) {
    return restRecord(file, stat);
  }
  let analysis = {
    lastEventAt: 0,
    lastEventType: '',
    toolRunning: false,
    tool: '',
    permissionState: '',
    ended: false,
  };
  try {
    if (stat.size > 0) {
      const start = Math.max(0, stat.size - TAIL_BYTES);
      const length = stat.size - start;
      const buffer = Buffer.allocUnsafe(length);
      const handle = await fs.promises.open(file, 'r');
      try {
        await handle.read(buffer, 0, length, start);
      } finally {
        await handle.close();
      }
      let text = buffer.toString('utf8');
      if (start > 0) {
        const newline = text.indexOf('\n');
        text = newline >= 0 ? text.slice(newline + 1) : '';
      }
      analysis = analyze(text.split('\n').filter((line) => line.trim()));
    }
  } catch {
    /* хвост не читается: сессия остаётся в покое, скан не падает */
  }
  return { file, size: stat.size, mtimeMs: stat.mtimeMs, ...analysis };
}

/**
 * Сканирует `<stateDir>/<session id>/events.jsonl`. Кэш обновляется на месте,
 * поэтому удалённые сессии перестают отслеживаться.
 */
function scanSessions(stateDir, cache, options = {}) {
  const freshMs = options.freshMs === undefined ? Infinity : options.freshMs;
  const next = new Map();
  let entries;
  try {
    entries = fs.readdirSync(stateDir, { withFileTypes: true });
  } catch {
    return next;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) {
      continue;
    }
    const activity = readActivity(
      path.join(stateDir, entry.name, 'events.jsonl'),
      cache.get(entry.name),
      freshMs
    );
    if (activity) {
      next.set(entry.name, activity);
    }
  }
  replaceCache(cache, next);
  return next;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) {
        return;
      }
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Асинхронный вариант для расширения: stat/read идут через пул libuv, поэтому
 * холодный кэш на сотнях логов не блокирует поток расширения.
 */
async function scanSessionsAsync(stateDir, cache, options = {}) {
  const freshMs = options.freshMs === undefined ? Infinity : options.freshMs;
  // `only` — перечитать эти сессии, остальные взять из кэша. null — полный проход.
  const only = options.only instanceof Set ? options.only : null;
  const next = new Map();
  let entries;
  try {
    entries = await fs.promises.readdir(stateDir, { withFileTypes: true });
  } catch {
    return next;
  }
  const dirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'));
  const activities = await mapLimit(dirs, SCAN_CONCURRENCY, (entry) => {
    const cached = cache.get(entry.name);
    if (only !== null && cached && !only.has(entry.name)) {
      return cached;
    }
    return readActivityAsync(path.join(stateDir, entry.name, 'events.jsonl'), cached, freshMs);
  });
  dirs.forEach((entry, index) => {
    if (activities[index]) {
      next.set(entry.name, activities[index]);
    }
  });
  replaceCache(cache, next);
  return next;
}

function replaceCache(cache, next) {
  if (!cache || typeof cache.clear !== 'function') {
    return;
  }
  cache.clear();
  for (const [key, value] of next) {
    cache.set(key, value);
  }
}

function lastActivityAt(agent, activity) {
  const stamps = [];
  if (activity && activity.lastEventAt) {
    stamps.push(activity.lastEventAt);
  }
  const indexed = Date.parse(agent.lastActivity || '');
  if (Number.isFinite(indexed)) {
    stamps.push(indexed);
  }
  return stamps.length ? Math.max(...stamps) : 0;
}

function stateFor(agent, activity, options) {
  const { now, activeSeconds, recentSeconds, pending } = options;
  if (agent.archived || activity?.ended) {
    return 'sleeping';
  }
  if (pending > 0) {
    return 'blocked';
  }
  const lastAt = lastActivityAt(agent, activity);
  if (!lastAt) {
    return 'sleeping';
  }
  const age = now - lastAt;
  if (activity?.working && now - activity.lastEventAt <= activeSeconds * 1000) {
    return 'working';
  }
  return age <= recentSeconds * 1000 ? 'standing' : 'sleeping';
}

function buildRuntime(world, activities, options = {}) {
  const now = options.now || Date.now();
  const activeSeconds = options.activeSeconds || 120;
  const recentSeconds = options.recentSeconds || 3600;
  const previous = options.previous instanceof Map ? options.previous : new Map();

  const pendingByAgent = new Map();
  for (const item of world.pending || []) {
    if (item.agentId) {
      const requests = pendingByAgent.get(item.agentId) || new Set();
      requests.add(item.requestId);
      pendingByAgent.set(item.agentId, requests);
    }
  }

  const primaryBySession = new Map();
  const rank = (agent) => (agent.archived ? 0 : agent.subagent ? 1 : 2);
  for (const agent of world.agents || []) {
    const current = primaryBySession.get(agent.sessionId);
    if (!current || rank(agent) > rank(current) ||
        (rank(agent) === rank(current) && (agent.updatedAt || '') > (current.updatedAt || ''))) {
      primaryBySession.set(agent.sessionId, agent);
    }
  }

  const runtime = new Map();
  const counts = { working: 0, blocked: 0, standing: 0, sleeping: 0 };
  for (const agent of world.agents || []) {
    const primary = primaryBySession.get(agent.sessionId) === agent && !agent.archived;
    const activity = primary ? activities?.get(agent.sessionId) : null;
    const timing = primary ? agent : { ...agent, lastActivity: agent.updatedAt || agent.lastActivity };
    const waiting = new Set(activity?.waiting);
    if (!agent.archived && !activity?.finished) {
      for (const id of pendingByAgent.get(agent.id) || []) {
        if (!activity?.resolved?.has(id)) waiting.add(id);
      }
    }
    const pending = waiting.size;
    const state = stateFor(timing, activity, { now, activeSeconds, recentSeconds, pending });
    const lastAt = lastActivityAt(timing, activity);
    const prior = previous.get(agent.id);
    runtime.set(agent.id, {
      state,
      stateSince: prior && prior.state === state ? prior.stateSince : new Date(prior ? now : lastAt || now).toISOString(),
      lastActivity: lastAt ? new Date(lastAt).toISOString() : null,
      lastEventType: activity ? activity.lastEventType || null : null,
      toolRunning: Boolean(activity && activity.toolRunning),
      tool: activity && activity.tool ? activity.tool : null,
      awaiting: Boolean(activity?.waiting?.size),
      ended: Boolean(activity && activity.ended),
      pending,
      archived: Boolean(agent.archived),
    });
    counts[state] += 1;
  }
  return { runtime, counts };
}

const COMPARED = ['state', 'pending', 'toolRunning', 'tool', 'lastEventType', 'lastActivity', 'ended', 'awaiting'];

function diffRuntime(previous, next) {
  const changed = [];
  for (const [id, entry] of next) {
    const prior = previous.get(id);
    if (!prior || COMPARED.some((key) => prior[key] !== entry[key])) {
      changed.push({ id, ...entry });
    }
  }
  return changed;
}

function objectLive(world, runtime) {
  const live = new Map();
  for (const agent of world.agents || []) {
    if (!agent.objectId) {
      continue;
    }
    const entry = runtime.get(agent.id);
    if (!entry) {
      continue;
    }
    const bucket = live.get(agent.objectId) || {
      agents: 0,
      working: 0,
      blocked: 0,
      standing: 0,
      sleeping: 0,
    };
    bucket.agents += 1;
    bucket[entry.state] += 1;
    live.set(agent.objectId, bucket);
  }
  return live;
}

module.exports = {
  analyze,
  buildRuntime,
  diffRuntime,
  lastActivityAt,
  objectLive,
  readActivity,
  readActivityAsync,
  scanSessions,
  scanSessionsAsync,
  stateFor,
};
