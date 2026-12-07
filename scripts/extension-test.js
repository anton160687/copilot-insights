'use strict';

/**
 * Runs the extension against a minimal in-process emulation of the VS Code API.
 * It catches activation errors, wrong API usage and wiring problems without
 * starting an editor.
 *
 * Run: node scripts/extension-test.js
 */
const assert = require('node:assert');
const path = require('node:path');
const Module = require('node:module');

const repoRoot = path.resolve(__dirname, '..');
// INSIGHTS_TEST_INSTALLED=1 проверяет установленный .vsix: расширение вне
// проекта, без workspace-папки, с отдельным хранилищем.
const installed = process.env.INSIGHTS_TEST_INSTALLED === '1';
const extensionVersion = require(path.join(repoRoot, 'extension', 'package.json')).version;
const extensionRoot = installed
  ? process.env.INSIGHTS_TEST_EXTENSION_PATH ||
    path.join(
      process.env.USERPROFILE || '',
      '.vscode',
      'extensions',
      `local.copilot-insights-${extensionVersion}`
    )
  : path.join(repoRoot, 'extension');
const workspaceFolders = installed ? [] : [path.join(repoRoot)].map((root, index) => ({
  uri: { fsPath: root, toString: () => `file:///${root.replace(/\\/g, '/')}` },
  name: path.basename(root),
  index,
}));

const config = {
  pythonPath: 'python',
  daemonPath: '',
  dbPath: '',
  pricesPath: '',
  autoSync: false,
  maxSessionsPerFeature: 5,
  openChatStrategy: 'clipboard',
  showArchived: false,
};

const calls = {
  statusBarMessages: [],
  information: [],
  warnings: [],
  errors: [],
  executedCommands: [],
  clipboard: [],
  webviews: [],
  treeProviders: [],
  commands: new Map(),
  output: [],
};

class EventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (listener) => {
      this.listeners.push(listener);
      return { dispose: () => {} };
    };
  }

  fire(value) {
    for (const listener of this.listeners) {
      listener(value);
    }
  }

  dispose() {}
}

class MarkdownString {
  constructor() {
    this.value = '';
  }

  appendMarkdown(text) {
    this.value += text;
    return this;
  }
}

class TreeItem {
  constructor(label, collapsibleState) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

class ThemeIcon {
  constructor(id) {
    this.id = id;
  }
}

const Uri = {
  parse: (value) => ({
    scheme: String(value).split(':')[0],
    toString: () => value,
  }),
};

function createStatusBarItem() {
  return {
    text: '',
    tooltip: '',
    command: undefined,
    show() {},
    hide() {},
    dispose() {},
  };
}

function createTreeView(id, options) {
  calls.treeProviders.push({ id, provider: options.treeDataProvider });
  return { dispose() {}, reveal() {} };
}

function createWebviewPanel(type, title, column, options) {
  const panel = {
    type,
    title,
    webview: {
      html: '',
      cspSource: 'vscode-webview:',
      options,
      onDidReceiveMessage(handler) {
        panel.onMessage = handler;
        return { dispose: () => {} };
      },
      postMessage() {
        return Promise.resolve(true);
      },
      asWebviewUri: (uri) => uri,
    },
    onDidDispose(handler) {
      panel.onDispose = handler;
      return { dispose: () => {} };
    },
    dispose() {
      if (panel.onDispose) {
        panel.onDispose();
      }
    },
  };
  calls.webviews.push(panel);
  return panel;
}

const fakeVscode = {
  EventEmitter,
  MarkdownString,
  TreeItem,
  ThemeIcon,
  Uri,
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ViewColumn: { Active: -1 },
  ProgressLocation: { Notification: 15 },
  window: {
    createOutputChannel: (name) => ({
      name,
      appendLine(line) {
        calls.output.push(line);
      },
      clear() {
        calls.output.length = 0;
      },
      show() {},
      dispose() {},
    }),
    createStatusBarItem,
    createTreeView,
    createWebviewPanel,
    setStatusBarMessage: (message) => {
      calls.statusBarMessages.push(message);
      return { dispose: () => {} };
    },
    showInformationMessage: async (message) => {
      calls.information.push(message);
      return undefined;
    },
    showWarningMessage: async (message) => {
      calls.warnings.push(message);
      return undefined;
    },
    showErrorMessage: async (message) => {
      calls.errors.push(message);
      return undefined;
    },
    showInputBox: async () => 'фича',
    showQuickPick: async (items) => items[0],
    withProgress: async (_options, task) => task({ report: () => {} }),
  },
  workspace: {
    getConfiguration: () => ({
      get: (key, fallback) => (key in config ? config[key] : fallback),
      update: async () => {},
      has: (key) => key in config,
      inspect: () => undefined,
    }),
    onDidChangeConfiguration: () => ({ dispose: () => {} }),
    workspaceFolders,
  },
  commands: {
    registerCommand: (id, handler) => {
      calls.commands.set(id, handler);
      return { dispose: () => calls.commands.delete(id) };
    },
    executeCommand: async (id, ...args) => {
      calls.executedCommands.push(id);
      const handler = calls.commands.get(id);
      if (handler) {
        return handler(...args);
      }
      return undefined;
    },
    getCommands: async () =>
      Array.from(calls.commands.keys()).concat([
        'workbench.action.chat.openAgentHostChat',
        'vscode.open',
      ]),
  },
  env: {
    clipboard: {
      writeText: async (text) => {
        calls.clipboard.push(text);
      },
    },
  },
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'vscode') {
    return fakeVscode;
  }
  return originalLoad.call(this, request, parent, isMain);
};

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`ok   ${name}`);
}

async function checkAsync(name, fn) {
  await fn();
  checks += 1;
  console.log(`ok   ${name}`);
}

const extension = require(path.join(extensionRoot, 'extension.js'));
const context = {
  extensionPath: extensionRoot,
  subscriptions: [],
  globalState: { get: () => undefined, update: async () => {} },
  globalStorageUri: {
    fsPath: installed
      ? path.join(repoRoot, 'data', 'test-global-storage')
      : path.join(repoRoot, 'data', 'test-global-storage'),
  },
};
async function main() {
  await extension.activate(context);
  check('активация регистрирует все команды', () => {
    const expected = [
      'copilotInsights.sync',
      'copilotInsights.refresh',
      'copilotInsights.search',
      'copilotInsights.showTop',
      'copilotInsights.openSession',
      'copilotInsights.openChat',
      'copilotInsights.copySessionId',
      'copilotInsights.copyChatLink',
      'copilotInsights.diagnose',
      'copilotInsights.liveOn',
      'copilotInsights.liveOff',
      'copilotInsights.liveOpen',
      'copilotInsights.liveCopyUrl',
    ];
    for (const id of expected) {
      assert.ok(calls.commands.has(id), `команда ${id} не зарегистрирована`);
    }
    assert.strictEqual(calls.errors.length, 0, `ошибки при активации: ${calls.errors.join('; ')}`);
  });

  check('созданы два дерева и статус-бар', () => {
    const ids = calls.treeProviders.map((entry) => entry.id).sort();
    assert.deepStrictEqual(ids, ['copilotInsights.features', 'copilotInsights.top']);
  });

  const features = calls.treeProviders.find((entry) => entry.id === 'copilotInsights.features').provider;
  const top = calls.treeProviders.find((entry) => entry.id === 'copilotInsights.top').provider;

  await calls.commands.get('copilotInsights.sync')();

  const featureNodes = await features.getChildren();
  check('дерево фич загружает данные демона', () => {
    assert.ok(Array.isArray(featureNodes) && featureNodes.length > 0);
    assert.strictEqual(featureNodes[0].kind, 'feature');
    const item = features.getTreeItem(featureNodes[0]);
    assert.ok(item.label);
    assert.ok(item.description.includes('·'));
  });

  const sessionNodes = await features.getChildren(featureNodes[0]);
  check('внутри фичи есть сессии с указателем на чат', () => {
    assert.ok(sessionNodes.length > 0);
    const withChat = sessionNodes.find((node) => node.data.chat_id);
    assert.ok(withChat, 'ожидалась сессия с chat_id');
    const item = features.getTreeItem(withChat);
    assert.strictEqual(item.contextValue, 'session');
    assert.strictEqual(item.command.command, 'copilotInsights.openSession');
  });

  const topNodes = await top.getChildren();
  check('дерево топа заполняется', () => {
    assert.ok(topNodes.length > 0);
    assert.strictEqual(top.getTreeItem(topNodes[0]).contextValue, 'session');
  });

  const target = sessionNodes.find((node) => node.data.chat_id).data;
  await calls.commands.get('copilotInsights.openSession')(target);
  check('карточка сессии отдаёт HTML с метриками', () => {
    assert.strictEqual(calls.webviews.length, 1);
    const html = calls.webviews[0].webview.html;
    assert.ok(html.includes('<!DOCTYPE html>'));
    assert.ok(html.includes('Инструменты'));
    assert.ok(html.includes('Кэш') || html.includes('кэш'));
    assert.ok(html.includes('nonce-'));
    assert.ok(!html.includes('script-src \'unsafe-inline\''), 'CSP не должен разрешать inline script');
  });

  await calls.commands.get('copilotInsights.openChat')(target);
  check('открытие чата в режиме clipboard копирует deep-link', () => {
    assert.strictEqual(calls.clipboard.length, 1);
    const link = calls.clipboard[0];
    assert.ok(link.startsWith('agent-host-session://copilotcli/'), link);
    assert.ok(link.includes('?chat=ahp-chat%3A%2F%2Fdefault%2F'), link);
  });

  await calls.commands.get('copilotInsights.copyChatLink')(target);
  check('копирование ссылки добавляет вторую запись', () => {
    assert.strictEqual(calls.clipboard.length, 2);
  });

  await calls.commands.get('copilotInsights.copySessionId')(target);
  check('копирование id сессии работает', () => {
    assert.strictEqual(calls.clipboard[2], target.id);
  });

  await calls.commands.get('copilotInsights.search')();
  check('поиск открывает карточку найденной сессии', () => {
    assert.ok(calls.webviews.length >= 2, 'ожидалась карточка после поиска');
  });

  await calls.commands.get('copilotInsights.diagnose')();
  check('диагностика пишет отчёт в канал вывода', () => {
    const text = calls.output.join('\n');
    assert.ok(text.includes('диагностика'));
    assert.ok(text.includes('workbench.action.chat.openAgentHostChat'));
    assert.ok(text.includes('agent-host-session://'));
    assert.ok(text.includes('кандидаты daemon'));
  });

  config.liveFeedEnabled = true;
  await calls.commands.get('copilotInsights.liveOn')();
  const sseUrl = calls.clipboard[calls.clipboard.length - 1];
  await checkAsync('живая лента публикует модель мира по SSE-адресу', async () => {
    assert.ok(typeof sseUrl === 'string' && sseUrl.startsWith('http://127.0.0.1:'), sseUrl);
    const origin = new URL(sseUrl).origin;
    const health = await (await fetch(`${origin}/api/health`)).json();
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.name, 'copilot-insights');
    assert.ok(health.agents > 0, 'ожидались проиндексированные агенты');
    const worldUrl = sseUrl.replace('/events', '/api/world');
    const world = await (await fetch(worldUrl)).json();
    assert.strictEqual(world.protocol, 1);
    assert.ok(world.agents.length > 0);
    assert.ok(world.objects.length > 0);
    assert.ok(world.districts.length > 0);
    assert.ok(world.agents.every((agent) => typeof agent.state === 'string'));
    assert.ok(world.objects.every((item) => typeof item.tier === 'string'));
  });

  await calls.commands.get('copilotInsights.liveOff')();
  await checkAsync('выключение освобождает порт', async () => {
    const origin = new URL(sseUrl).origin;
    let reachable = true;
    try {
      await fetch(`${origin}/api/health`);
    } catch {
      reachable = false;
    }
    assert.strictEqual(reachable, false);
  });

  if (process.env.INSIGHTS_TEST_INSTALLED) {
    const daemon = require(path.join(extensionRoot, 'src', 'daemon.js'));
    check('найдены демон и база в установленном расширении', () => {
      const info = daemon.describe();
      assert.ok(info.daemonDir, `демон не найден; кандидаты: ${JSON.stringify(info.candidates)}`);
      assert.ok(info.daemonDir.includes('daemon'), info.daemonDir);
      assert.strictEqual(info.daemonSource, 'встроен в расширение');
      assert.ok(info.dbPath.endsWith('insights.db'), info.dbPath);
      assert.ok(!info.dbPath.includes(path.join('extension', 'data')), info.dbPath);
    });
  }

  check('за всё время не было ошибок VS Code', () => {
    assert.deepStrictEqual(calls.errors, []);
  });

  extension.deactivate();
  console.log(`\n${checks} проверок пройдено`);
}

main().catch((error) => {
  console.error('\nОШИБКА:', error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
