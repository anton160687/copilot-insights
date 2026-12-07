'use strict';

/**
 * Проверяет живую ленту без VS Code: модель состояний агентов на фикстурах
 * events.jsonl и SSE-сервер (токен, снимок, патч).
 *
 * Run: node scripts/live-test.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const model = require(path.join(repoRoot, 'extension', 'src', 'liveModel.js'));
const { createLiveServer } = require(path.join(repoRoot, 'extension', 'src', 'liveServer.js'));

const TOKEN = 'test-token';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'insights-live-'));
const stateDir = path.join(tmpRoot, 'session-state');
const now = Date.now();
const ago = (ms) => new Date(now - ms).toISOString();

function writeSession(id, events) {
  const dir = path.join(stateDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const body = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'events.jsonl'), body, 'utf8');
}

function event(type, timestamp, data = {}) {
  return { type, id: `${type}-${timestamp}`, timestamp, data };
}

function agent(id, sessionId, objectId, lastActivity, extra = {}) {
  return {
    id,
    sessionId,
    objectId,
    objectLabel: objectId,
    district: 'demo',
    title: `чат ${id}`,
    tokens: 1000,
    archived: false,
    lastActivity,
    ...extra,
  };
}

const world = {
  protocol: 1,
  index: { sessions: 6, chats: 6, features: 2, pending: 1, tokens: 5000, usd: 0 },
  districts: [{ id: 'demo', label: 'demo', tokens: 5000 }],
  objects: [
    { id: 'demo:api', label: 'api', district: 'demo', tokens: 90_000_000, tier: 'factory', scale: 0.9 },
    { id: 'demo:ui', label: 'ui', district: 'demo', tokens: 1000, tier: 'bench', scale: 0.1 },
  ],
  agents: [
    agent('chat-working', 's-working', 'demo:api', ago(5000)),
    agent('chat-standing', 's-standing', 'demo:api', ago(600000)),
    agent('chat-sleeping', 's-sleeping', 'demo:api', ago(3 * 86400000)),
    agent('chat-ended', 's-ended', 'demo:api', ago(2000)),
    agent('chat-blocked', 's-blocked', 'demo:ui', ago(3 * 86400000)),
    // Индекс про это согласие ещё не знает — всё решает хвост лога.
    agent('chat-awaiting', 's-awaiting', 'demo:ui', ago(30000)),
  ],
  pending: [
    {
      requestId: 'r1',
      agentId: 'chat-blocked',
      sessionId: 's-blocked',
      kind: 'permission',
      tool: 'powershell',
      ts: ago(1000),
    },
  ],
};

writeSession('s-working', [
  event('session.start', ago(600000), { context: { cwd: 'C:\\demo' } }),
  event('user.message', ago(6000), { content: 'поправь api' }),
  event('tool.execution_start', ago(5000), { toolCallId: 't1', toolName: 'powershell' }),
]);
writeSession('s-standing', [
  event('session.start', ago(7200000)),
  event('assistant.message', ago(600000), { content: 'готово' }),
]);
writeSession('s-sleeping', [
  event('session.start', ago(3 * 86400000)),
  event('assistant.message', ago(3 * 86400000), { content: 'старое' }),
]);
writeSession('s-ended', [
  event('session.start', ago(3600000)),
  event('session.shutdown', ago(2000), { reason: 'closed' }),
]);
writeSession('s-blocked', [event('assistant.message', ago(3 * 86400000), { content: 'жду' })]);
writeSession('s-awaiting', [
  event('user.message', ago(60000), { content: 'запусти сборку' }),
  event('tool.execution_start', ago(40000), { toolCallId: 't9', toolName: 'powershell' }),
  event('permission.requested', ago(30000), { requestId: 'r9', kind: 'shell' }),
]);

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`ok   ${name}`);
}

function waitFor(client, name, timeoutMs = 4000) {
  const existing = client.events.find((item) => item.name === name && !item.consumed);
  if (existing) {
    existing.consumed = true;
    return Promise.resolve(existing.payload);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`не дождались события ${name}`)), timeoutMs);
    const listener = (payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    client.waiters.push({ name, listener });
  });
}

function openSse(url) {
  return new Promise((resolve, reject) => {
    const client = { waiters: [], events: [] };
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE ответил ${res.statusCode}`));
        return;
      }
      res.setEncoding('utf8');
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk;
        let split = buffer.indexOf('\n\n');
        while (split >= 0) {
          const frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          dispatch(frame);
          split = buffer.indexOf('\n\n');
        }
      });
      client.close = () => req.destroy();
      resolve(client);

      function dispatch(frame) {
        const lines = frame.split('\n');
        const nameLine = lines.find((line) => line.startsWith('event: '));
        const dataLine = lines.find((line) => line.startsWith('data: '));
        if (!nameLine) {
          return;
        }
        const name = nameLine.slice(7).trim();
        const payload = dataLine ? JSON.parse(dataLine.slice(6)) : null;
        client.events.push({ name, payload });
        for (const waiter of client.waiters.slice()) {
          if (waiter.name === name) {
            client.waiters.splice(client.waiters.indexOf(waiter), 1);
            for (const stored of client.events) {
              if (stored.name === name && !stored.consumed) {
                stored.consumed = true;
                break;
              }
            }
            waiter.listener(payload);
          }
        }
      }
    });
    req.on('error', reject);
  });
}

async function fetchJson(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json, text };
}

async function main() {
  const cache = new Map();
  const activities = model.scanSessions(stateDir, cache);
  check('скан находит все шесть сессий', () => {
    assert.strictEqual(activities.size, 6);
    assert.strictEqual(activities.get('s-working').toolRunning, true);
    assert.strictEqual(activities.get('s-working').tool, 'powershell');
    assert.strictEqual(activities.get('s-ended').ended, true);
    assert.ok(activities.get('s-working').lastEventAt >= now - 7000);
    assert.strictEqual(activities.get('s-awaiting').permissionState, 'requested');
    assert.strictEqual(activities.get('s-standing').permissionState, '');
  });

  check('открытый tool call означает работу, без него — покой', () => {
    assert.strictEqual(activities.get('s-standing').toolRunning, false);
    assert.strictEqual(activities.get('s-standing').lastEventType, 'assistant.message');
  });

  const asyncActivities = await model.scanSessionsAsync(stateDir, new Map());
  check('асинхронный скан (путь расширения) даёт то же самое', () => {
    assert.strictEqual(asyncActivities.size, activities.size);
    for (const [id, value] of activities) {
      assert.strictEqual(asyncActivities.get(id).lastEventAt, value.lastEventAt, id);
      assert.strictEqual(asyncActivities.get(id).toolRunning, value.toolRunning, id);
    }
  });

  const subsetCache = new Map();
  const subsetBase = await model.scanSessionsAsync(stateDir, subsetCache, { only: new Set() });
  const beforeAppend = subsetBase.get('s-sleeping').lastEventAt;
  fs.appendFileSync(
    path.join(stateDir, 's-sleeping', 'events.jsonl'),
    JSON.stringify(event('assistant.message', ago(1000), { content: 'проснулся' })) + '\n',
    'utf8'
  );
  const subset = await model.scanSessionsAsync(stateDir, subsetCache, {
    only: new Set(['s-sleeping']),
  });
  check('по watch перечитываются только изменённые сессии', () => {
    assert.ok(subset.get('s-sleeping').lastEventAt > beforeAppend);
    assert.strictEqual(subset.get('s-standing'), subsetBase.get('s-standing'));
  });

  const first = model.buildRuntime(world, activities, {
    now,
    activeSeconds: 120,
    recentSeconds: 3600,
  });
  check('состояния: работает / стоит / спит / завершился / ждёт', () => {
    assert.strictEqual(first.runtime.get('chat-working').state, 'working');
    assert.strictEqual(first.runtime.get('chat-standing').state, 'standing');
    assert.strictEqual(first.runtime.get('chat-sleeping').state, 'sleeping');
    assert.strictEqual(first.runtime.get('chat-ended').state, 'sleeping');
    assert.strictEqual(first.runtime.get('chat-blocked').state, 'blocked');
    assert.deepStrictEqual(first.counts, { working: 1, blocked: 2, standing: 1, sleeping: 2 });
  });

  check('согласие из хвоста лога переводит агента в «ждёт человека»', () => {
    const awaiting = first.runtime.get('chat-awaiting');
    assert.strictEqual(awaiting.state, 'blocked');
    assert.strictEqual(awaiting.pending, 1);
    assert.strictEqual(awaiting.awaiting, true);
    const working = first.runtime.get('chat-working');
    assert.strictEqual(working.pending, 0, 'открытый tool call без запроса согласия — не pending');
  });

  check('агент с ожидающим согласием не гуляет: pending виден и в объекте', () => {
    const blocked = first.runtime.get('chat-blocked');
    assert.strictEqual(blocked.pending, 1);
    const live = model.objectLive(world, first.runtime);
    assert.strictEqual(live.get('demo:ui').blocked, 2);
    assert.strictEqual(live.get('demo:api').working, 1);
    assert.strictEqual(live.get('demo:api').agents, 4);
  });

  const later = now + 300000;
  const second = model.buildRuntime(world, activities, {
    now: later,
    activeSeconds: 120,
    recentSeconds: 3600,
    previous: first.runtime,
  });
  check('без новых событий «работающий» становится «стоящим»', () => {
    assert.strictEqual(second.runtime.get('chat-working').state, 'standing');
    const changed = model.diffRuntime(first.runtime, second.runtime);
    assert.strictEqual(changed.length, 1);
    assert.strictEqual(changed[0].id, 'chat-working');
  });

  check('stateSince не сбрасывается, пока состояние то же', () => {
    const unchanged = model.buildRuntime(world, activities, {
      now: later + 1000,
      activeSeconds: 120,
      recentSeconds: 3600,
      previous: second.runtime,
    });

    check('незавершённый ход двигает только основной чат, завершение останавливает его сразу', () => {
      const shared = {
        agents: [
          agent('old', 's', null, ago(5000), { updatedAt: ago(5000) }),
          agent('active', 's', null, ago(1000), { updatedAt: ago(1000) }),
          agent('child', 's', null, ago(500), { updatedAt: ago(500), subagent: true }),
          agent('archived', 's', null, ago(200), { updatedAt: ago(200), archived: true }),
        ],
      };
      const events = [
        event('assistant.turn_start', ago(1200), { turnId: 'turn1' }),
        event('assistant.message', ago(1000)),
      ];
      const runtime = (lines) => model.buildRuntime(shared,
        new Map([['s', model.analyze(lines.map((item) => JSON.stringify(item)))]]), { now }).runtime;
      const before = runtime(events);
      assert.deepStrictEqual([...before.values()].map(({ state }) => state), ['standing', 'working', 'standing', 'sleeping']);
      const after = runtime([...events, event('assistant.turn_end', ago(500), { turnId: 'turn1' })]);
      assert.strictEqual(after.get('active').state, 'standing');
      const reopened = runtime([...events, event('session.resume', ago(500))]);
      assert.strictEqual(reopened.get('active').state, 'standing');
    });

    check('вопрос блокирует движение, параллельный вызов не закрывает его, ответ возобновляет ход', () => {
      const fixture = {
        agents: [agent('chat', 's', null, ago(5000))],
        pending: [{ agentId: 'chat', requestId: 'question' }, { agentId: 'chat', requestId: 'permission' }],
      };
      const events = [
        event('assistant.turn_start', ago(4500), { turnId: 'turn1' }),
        event('tool.execution_start', ago(4000), { toolCallId: 'question', toolName: 'ask_user' }),
        event('tool.execution_start', ago(4000), { toolCallId: 'work', toolName: 'powershell' }),
        event('permission.requested', ago(3500), { requestId: 'permission' }),
        event('permission.completed', ago(2000), { requestId: 'permission' }),
        event('tool.execution_complete', ago(1000), { toolCallId: 'work' }),
      ];
      const runtime = (lines) => model.buildRuntime(fixture,
        new Map([['s', model.analyze(lines.map((item) => JSON.stringify(item)))]]), { now }).runtime.get('chat');
      const waiting = runtime(events);
      assert.strictEqual(waiting.state, 'blocked');
      assert.strictEqual(waiting.pending, 1);
      assert.strictEqual(waiting.tool, 'ask_user');
      const resumed = runtime([...events, event('tool.execution_complete', ago(500), { toolCallId: 'question' })]);
      assert.strictEqual(resumed.state, 'working');
      assert.strictEqual(resumed.pending, 0);
    });
    assert.strictEqual(
      unchanged.runtime.get('chat-standing').stateSince,
      second.runtime.get('chat-standing').stateSince
    );
  });

  const snapshotData = () => ({
    protocol: 1,
    revision: 7,
    generatedAt: new Date().toISOString(),
    thresholds: { activeSeconds: 120, recentSeconds: 3600 },
    counts: first.counts,
    index: world.index,
    districts: world.districts,
    objects: world.objects.map((item) => ({ ...item, live: { agents: 0 } })),
    agents: world.agents.map((item) => ({ ...item, ...first.runtime.get(item.id) })),
    pending: world.pending,
  });

  let address;
  const server = createLiveServer({
    version: 'test',
    getSnapshot: snapshotData,
    getHealth: () => ({
      ok: true,
      name: 'copilot-insights',
      host: '127.0.0.1',
      port: address.port,
      thresholds: { activeSeconds: 120, recentSeconds: 3600 },
    }),
    authorize: (req, url) => url.searchParams.get('token') === TOKEN,
  });
  address = await server.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;

  const health = await fetchJson(`${base}/api/health`);
  check('health без токена отвечает и не отдаёт данные чатов', () => {
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.json.ok, true);
    assert.strictEqual(health.json.agents, undefined);
  });

  const denied = await fetchJson(`${base}/api/world`);
  check('без токена снимок закрыт', () => {
    assert.strictEqual(denied.status, 401);
    assert.strictEqual(denied.json.error, 'unauthorized');
  });

  const allowed = await fetchJson(`${base}/api/world?token=${TOKEN}`);
  check('с токеном отдаётся полный снимок мира', () => {
    assert.strictEqual(allowed.status, 200);
    assert.strictEqual(allowed.json.revision, 7);
    assert.strictEqual(allowed.json.agents.length, 6);
    assert.strictEqual(allowed.json.agents[0].state, 'working');
  });

  const page = await fetchJson(`${base}/?token=${TOKEN}`);
  check('диагностическая страница отдаётся с токеном', () => {
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('живая лента'), 'нет заголовка страницы');
    assert.ok(page.text.includes('EventSource'), 'нет клиента SSE');
  });

  const client = await openSse(`${base}/events?token=${TOKEN}`);
  const hello = await waitFor(client, 'hello');
  const snapshotEvent = await waitFor(client, 'snapshot');
  check('SSE: hello и полный снимок при подключении', () => {
    assert.strictEqual(hello.protocol, 1);
    assert.strictEqual(snapshotEvent.revision, 7);
    assert.strictEqual(server.clientCount(), 1);
  });

  const patch = waitFor(client, 'patch');
  server.broadcast('patch', { revision: 8, agents: [{ id: 'chat-working', state: 'sleeping' }] });
  const patchPayload = await patch;
  check('SSE: патч доходит до подключённого клиента', () => {
    assert.strictEqual(patchPayload.revision, 8);
    assert.strictEqual(patchPayload.agents[0].state, 'sleeping');
  });

  client.close();
  await new Promise((resolve) => setTimeout(resolve, 120));
  check('отключённый клиент убирается из счётчика', () => {
    assert.strictEqual(server.clientCount(), 0);
  });

  await server.close();
  check('сервер закрывается', () => {
    assert.strictEqual(server.server.listening, false);
  });
}

main()
  .then(() => {
    console.log(`\n${checks} проверок пройдено`);
  })
  .catch((error) => {
    console.error('\nОШИБКА:', error && error.stack ? error.stack : error);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
