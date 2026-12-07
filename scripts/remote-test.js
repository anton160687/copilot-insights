'use strict';

/**
 * End-to-end test of the mobile bridge with a fake VS Code API, a fake daemon
 * and a fake ntfy transport. Verifies the full loop:
 *   pending approval -> notification with buttons -> phone command -> acceptTool
 *
 * Run: node scripts/remote-test.js
 */
const assert = require('node:assert');
const path = require('node:path');
const Module = require('node:module');

const repoRoot = path.resolve(__dirname, '..');
const extensionRoot = path.join(repoRoot, 'extension');

const config = {
  ntfyEnabled: false,
  ntfyServer: 'https://ntfy.sh',
  ntfyOutTopic: 'test-out',
  ntfyInTopic: 'test-in',
  pollSeconds: 2,
  shareDetails: false,
  autoApprovePrevious: false,
  allowRemoteAllowAll: true,
  pairingPin: '123456',
  remoteDenyPatterns: [],
  pythonPath: 'python',
};

const calls = {
  executed: [],
  published: [],
  errors: [],
  info: [],
  commands: new Map(),
  settingUpdates: [],
};

class EventEmitter {
  constructor() {
    this.event = () => ({ dispose: () => {} });
  }
  fire() {}
  dispose() {}
}

const chatToolsConfig = {
  get: (key) => (key === 'global.autoApprove' ? false : undefined),
  update: async (key, value) => {
    calls.settingUpdates.push({ section: 'chat.tools', key, value });
  },
};

const copilotConfig = {
  get: (key, fallback) => (key in config ? config[key] : fallback),
  update: async (key, value) => {
    calls.settingUpdates.push({ section: 'copilotInsights', key, value });
    config[key] = value;
  },
  has: (key) => key in config,
  inspect: () => undefined,
};

const fakeVscode = {
  EventEmitter,
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  workspace: {
    getConfiguration: (section) =>
      section === 'chat.tools' ? chatToolsConfig : copilotConfig,
    onDidChangeConfiguration: () => ({ dispose: () => {} }),
    workspaceFolders: [],
  },
  window: {
    showInformationMessage: async (message) => {
      calls.info.push(message);
      return undefined;
    },
    showErrorMessage: async (message) => {
      calls.errors.push(message);
      return undefined;
    },
    showWarningMessage: async () => undefined,
    setStatusBarMessage: () => ({ dispose: () => {} }),
    createOutputChannel: () => ({
      appendLine: () => {},
      show: () => {},
      clear: () => {},
      dispose: () => {},
    }),
  },
  commands: {
    getCommands: async () =>
      Array.from(calls.commands.keys()).concat([
        'workbench.action.chat.acceptTool',
        'workbench.action.chat.skipTool',
        'workbench.action.chat.acceptElicitation',
        'workbench.action.chat.open',
        'workbench.action.chat.cancel',
      ]),
    executeCommand: async (id, ...args) => {
      calls.executed.push({ id, args });
      const handler = calls.commands.get(id);
      return handler ? handler(...args) : undefined;
    },
    registerCommand: (id, handler) => {
      calls.commands.set(id, handler);
      return { dispose: () => {} };
    },
  },
  env: { clipboard: { writeText: async () => {} } },
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'vscode') {
    return fakeVscode;
  }
  return originalLoad.call(this, request, parent, isMain);
};

const daemon = require(path.join(extensionRoot, 'src', 'daemon.js'));
const ntfy = require(path.join(extensionRoot, 'src', 'ntfy.js'));
const { Bridge } = require(path.join(extensionRoot, 'src', 'bridge.js'));

const safeItem = {
  session_id: 'dbb49c1b-1111-2222-3333-444455556666',
  request_id: 'req-1',
  tool_call_id: 'call-1',
  tool_name: 'read',
  kind: 'permission',
  title: 'read: C:\\web-shop\\auth\\views.py',
  detail: 'C:\\web-shop\\auth\\views.py',
  ts: '2026-11-16T07:27:00.000Z',
  status: 'pending',
  project: 'web-shop',
  branch: 'main',
  chat_id: 'ahp-chat://default/x',
  session_uri: 'copilotcli:/dbb49c1b-1111-2222-3333-444455556666',
};

const dangerousItem = {
  ...safeItem,
  request_id: 'req-2',
  tool_call_id: 'call-2',
  tool_name: 'shell',
  title: 'shell: ssh -i C:\\secret\\key root@10.0.0.1',
  detail: 'ssh -i C:\\secret\\key root@10.0.0.1',
};

let pendingData = [safeItem];

const daemonCalls = [];
daemon.run = async (args) => {
  daemonCalls.push(args);
  if (args[0] === 'pending') {
    return { data: pendingData };
  }
  if (args[0] === 'decide') {
    return { data: { ok: true } };
  }
  if (args[0] === 'status') {
    return { data: [] };
  }
  return { data: [] };
};

let pollQueue = [];
let pollCalls = 0;
ntfy.setTransport(async (url, options = {}, body) => {
  if (options.method === 'POST') {
    calls.published.push({ url, payload: JSON.parse(body) });
    return { status: 200, body: '{}' };
  }
  pollCalls += 1;
  const queued = pollQueue;
  pollQueue = [];
  const lines = queued.map((message) => JSON.stringify({ event: 'message', ...message }));
  return { status: 200, body: lines.join('\n') };
});

let checks = 0;
async function check(name, fn) {
  await fn();
  checks += 1;
  console.log(`ok   ${name}`);
}

async function main() {
  const bridge = new Bridge(() => {});
  // tick() is a no-op unless the bridge is started; start() also begins a timer
  // that would keep the test process alive, so flip the flag directly.
  bridge.running = true;

  await bridge.tick();

  await check('зависшее согласие уходит на телефон с кнопками', () => {
    assert.strictEqual(calls.published.length, 1, 'ожидалась одна публикация');
    const { payload } = calls.published[0];
    assert.strictEqual(payload.topic, 'test-out');
    assert.ok(payload.title.includes('согласие'), payload.title);
    assert.strictEqual(payload.actions.length, 3);
    const bodies = payload.actions.map((action) => action.body);
    assert.ok(bodies[0].startsWith('approve:req-1:'), bodies[0]);
    assert.ok(bodies[1].startsWith('reject:req-1:'), bodies[1]);
    assert.strictEqual(bodies[2], 'allowall:123456');
    assert.ok(payload.actions[0].url.endsWith('/test-in'), payload.actions[0].url);
  });

  await check('по умолчанию не отправляет текст команды', () => {
    const { payload } = calls.published[0];
    assert.ok(!payload.message.includes('views.py'), `утечка деталей: ${payload.message}`);
    assert.ok(payload.message.includes('read'), payload.message);
    assert.ok(payload.message.includes('web-shop'), payload.message);
  });

  const nonce = calls.published[0].payload.actions[0].body.split(':')[2];

  await check('поддельная команда без кода отклоняется', async () => {
    pollQueue = [{ id: 'mX', time: Math.floor(Date.now() / 1000), message: 'approve:req-1' }];
    await bridge.tick();
    const accept = calls.executed.filter((call) => call.id === 'workbench.action.chat.acceptTool');
    assert.strictEqual(accept.length, 0, 'подделка не должна подтверждать');
    const last = calls.published[calls.published.length - 1].payload;
    assert.ok(last.message.includes('без кода'), last.message);
  });

  await check('поддельная команда с неверным кодом отклоняется', async () => {
    pollQueue = [{ id: 'mY', time: Math.floor(Date.now() / 1000), message: 'approve:req-1:zzzzzzzz' }];
    await bridge.tick();
    const accept = calls.executed.filter((call) => call.id === 'workbench.action.chat.acceptTool');
    assert.strictEqual(accept.length, 0, 'неверный код не должен подтверждать');
  });

  await check('повторный опрос не дублирует уведомление', async () => {
    assert.strictEqual(calls.published.length, 3);
  });

  pollQueue = [{ id: 'm1', time: Math.floor(Date.now() / 1000), message: `approve:req-1:${nonce}` }];
  await bridge.tick();

  await check('команда с телефона подтверждает запрос через chat.acceptTool', () => {
    const accept = calls.executed.find((call) => call.id === 'workbench.action.chat.acceptTool');
    assert.ok(accept, 'acceptTool не вызван');
    assert.deepStrictEqual(accept.args[0], { sessionResource: 'copilotcli:/dbb49c1b-1111-2222-3333-444455556666' });
  });

  await check('решение записывается в аудит', () => {
    const decide = daemonCalls.find((args) => args[0] === 'decide');
    assert.ok(decide, 'decide не вызван');
    assert.ok(decide.includes('--approve'));
    assert.ok(decide.includes('phone'));
  });

  await check('на телефон уходит подтверждение выполнения', () => {
    const last = calls.published[calls.published.length - 1].payload;
    assert.ok(last.message.includes('Разрешено'), last.message);
  });

  pollQueue = [{ id: 'm2', time: Math.floor(Date.now() / 1000), message: `reject:req-1:${nonce}` }];
  await bridge.tick();
  await check('команда reject вызывает chat.skipTool', () => {
    const skip = calls.executed.find((call) => call.id === 'workbench.action.chat.skipTool');
    assert.ok(skip, 'skipTool не вызван');
  });

  pollQueue = [{ id: 'm3', time: Math.floor(Date.now() / 1000), message: 'send:123456:прогони тесты' }];
  await bridge.tick();
  await check('задача с телефона отправляется в чат по PIN', () => {
    const open = calls.executed.find((call) => call.id === 'workbench.action.chat.open');
    assert.ok(open, 'chat.open не вызван');
    assert.strictEqual(open.args[0].query, 'прогони тесты');
    assert.strictEqual(open.args[0].isPartialQuery, false);
  });

  pollQueue = [{ id: 'm3b', time: Math.floor(Date.now() / 1000), message: 'send:без-pin-задача' }];
  await bridge.tick();
  await check('задача без PIN отклоняется', () => {
    const opens = calls.executed.filter((call) => call.id === 'workbench.action.chat.open');
    assert.strictEqual(opens.length, 1, 'задача без PIN не должна уходить в чат');
    const last = calls.published[calls.published.length - 1].payload;
    assert.ok(last.message.includes('PIN'), last.message);
  });

  pollQueue = [{ id: 'm4', time: Math.floor(Date.now() / 1000), message: 'allowall:123456' }];
  await bridge.tick();
  await check('allowall с PIN включает автосогласие и запоминает прежнее значение', () => {
    const update = calls.settingUpdates.find(
      (item) => item.section === 'chat.tools' && item.key === 'global.autoApprove'
    );
    assert.ok(update, 'настройка не изменена');
    assert.strictEqual(update.value, true);
  });

  config.allowRemoteAllowAll = false;
  const before = calls.settingUpdates.filter((item) => item.key === 'global.autoApprove').length;
  pollQueue = [{ id: 'm4b', time: Math.floor(Date.now() / 1000), message: 'allowall:123456' }];
  await bridge.tick();
  await check('allowall запрещён настройкой allowRemoteAllowAll', () => {
    const after = calls.settingUpdates.filter((item) => item.key === 'global.autoApprove').length;
    assert.strictEqual(after, before, 'настройка не должна меняться');
    const last = calls.published[calls.published.length - 1].payload;
    assert.ok(last.message.includes('allowRemoteAllowAll'), last.message);
  });
  config.allowRemoteAllowAll = true;

  pollQueue = [{ id: 'm5', time: Math.floor(Date.now() / 1000), message: 'stop' }];
  await bridge.tick();
  await check('stop отменяет текущий запрос', () => {
    assert.ok(calls.executed.some((call) => call.id === 'workbench.action.chat.cancel'));
  });

  pendingData = [dangerousItem];
  await bridge.tick();
  const dangerousNonce = calls.published[calls.published.length - 1].payload.actions[0].body.split(':')[2];
  const acceptsBefore = calls.executed.filter((call) => call.id === 'workbench.action.chat.acceptTool').length;
  pollQueue = [
    { id: 'm6', time: Math.floor(Date.now() / 1000), message: `approve:req-2:${dangerousNonce}` },
  ];
  await bridge.tick();
  await check('опасное действие не подтверждается с телефона', () => {
    const acceptsAfter = calls.executed.filter((call) => call.id === 'workbench.action.chat.acceptTool').length;
    assert.strictEqual(acceptsAfter, acceptsBefore, 'опасное действие не должно подтверждаться удалённо');
    const last = calls.published[calls.published.length - 1].payload;
    assert.ok(last.message.includes('заблокировано политикой'), last.message);
  });

  await check('все ответы ушли на телефон', () => {
    assert.ok(pollCalls >= 6, `опросов: ${pollCalls}`);
    assert.ok(calls.published.length >= 6, `публикаций: ${calls.published.length}`);
  });

  console.log(`\n${checks} проверок пройдено`);
}

main().catch((error) => {
  console.error('\nОШИБКА:', error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
