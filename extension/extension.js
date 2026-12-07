'use strict';

const vscode = require('vscode');
const daemon = require('./src/daemon');
const { FeatureTreeProvider, TopTreeProvider } = require('./src/tree');
const { showSession } = require('./src/sessionPanel');
const { openChat, copyChatLink } = require('./src/chatLink');
const { StatusBar } = require('./src/status');
const { runDiagnostics } = require('./src/diagnose');
const { getBridge, pairTopics, saveTopics } = require('./src/bridge');
const { getLiveFeed, stopLiveFeed } = require('./src/liveFeed');

let output;
let status;
let treeFeatures;
let treeTop;
let syncing = false;

function reportError(error, action) {
  daemon.log(`${action}: ${error.message}${error.detail ? `\n${error.detail}` : ''}`);
  const actions = ['Показать лог', 'Проверить окружение'];
  if (error.code === 'DAEMON_NOT_FOUND') {
    actions.unshift('Открыть настройки');
  }
  return vscode.window.showErrorMessage(`${action}: ${error.message}`, ...actions).then((choice) => {
    if (choice === 'Показать лог') {
      output.show(true);
    } else if (choice === 'Проверить окружение') {
      vscode.commands.executeCommand('copilotInsights.diagnose');
    } else if (choice === 'Открыть настройки') {
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        '@ext:local.copilot-insights copilotInsights.daemonPath'
      );
    }
  });
}

function guard(fn, action) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (error) {
      await reportError(error, action);
      return undefined;
    }
  };
}

async function syncIndex(withProgress) {
  if (syncing) {
    vscode.window.setStatusBarMessage('Copilot Insights: индексация уже идёт', 3000);
    return;
  }
  syncing = true;
  status.setBusy('индексация');
  const task = async () => {
    const { data, elapsedMs } = await daemon.run(['sync'], { timeoutMs: 600000 });
    daemon.log(
      `sync: ${data.sessions} сессий, ${data.chats} чатов, ${data.features} фич, ` +
        `${data.requests} запросов за ${elapsedMs} мс`
    );
    treeFeatures.refresh();
    treeTop.refresh();
    status.busy = false;
    await status.update();
    vscode.window.setStatusBarMessage(
      `Copilot Insights: ${data.sessions} сессий, ${data.features} фич (${Math.round(elapsedMs / 1000)} с)`,
      5000
    );
    return data;
  };
  try {
    if (withProgress) {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Copilot Insights: индексация истории' },
        task
      );
    } else {
      await task();
    }
  } catch (error) {
    status.setError(error.message);
    await reportError(error, 'Индексация');
  } finally {
    syncing = false;
    status.busy = false;
  }
}

async function searchChats() {
  const query = await vscode.window.showInputBox({
    title: 'Insights: поиск по чатам',
    prompt: 'Текст, имя файла или фича. Пример: аватар, shop/checkout, sso',
    placeHolder: 'например: аватар',
    ignoreFocusOut: true,
  });
  if (!query) {
    return;
  }

  const args = ['find', query, '--limit', '30', '--scan', '2000'];
  const { data } = await daemon.run(args, { timeoutMs: 60000 });
  const results = Array.isArray(data) ? data : [];
  if (results.length === 0) {
    vscode.window.showInformationMessage(`Ничего не найдено по запросу «${query}».`);
    return;
  }

  const items = results.map((row) => ({
    label: (row.title || row.snippet || row.session_id || '').replace(/\s+/g, ' ').slice(0, 90),
    description: `${Math.round(row.in_tok || 0) > 0 ? `${(row.in_tok / 1e6).toFixed(1)}M` : '0'} · ${
      row.hits
    } совпадений`,
    detail: `${row.project || '—'} · ${row.branch || '—'} · ${String(row.session_id).slice(0, 8)}`,
    payload: row,
  }));

  const picked = await vscode.window.showQuickPick(items, {
    title: `Insights: ${results.length} сессий`,
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (picked) {
    await showSession({ id: picked.payload.session_id });
  }
}

function activate(context) {
  output = vscode.window.createOutputChannel('Copilot Insights');
  context.subscriptions.push(output);

  daemon.configure({
    extensionPath: context.extensionPath,
    globalStorageDir:
      context.globalStorageUri && context.globalStorageUri.fsPath
        ? context.globalStorageUri.fsPath
        : '',
    log: (message) => output.appendLine(message),
  });

  status = new StatusBar();
  treeFeatures = new FeatureTreeProvider();
  treeTop = new TopTreeProvider();

  context.subscriptions.push(
    status,
    vscode.window.createTreeView('copilotInsights.features', {
      treeDataProvider: treeFeatures,
      showCollapseAll: true,
    }),
    vscode.window.createTreeView('copilotInsights.top', {
      treeDataProvider: treeTop,
    })
  );

  const register = (id, handler) => context.subscriptions.push(vscode.commands.registerCommand(id, handler));

  register(
    'copilotInsights.sync',
    guard(async () => {
      await syncIndex(true);
    }, 'Индексация')
  );

  register(
    'copilotInsights.refresh',
    guard(async () => {
      treeFeatures.refresh();
      treeTop.refresh();
      await status.update();
    }, 'Обновление')
  );

  register(
    'copilotInsights.search',
    guard(searchChats, 'Поиск')
  );

  register(
    'copilotInsights.showTop',
    guard(async () => {
      await vscode.commands.executeCommand('copilotInsights.top.focus');
    }, 'Топ по токенам')
  );

  register(
    'copilotInsights.openSession',
    guard(async (session) => {
      await showSession(session);
    }, 'Карточка сессии')
  );

  register(
    'copilotInsights.openChat',
    guard(async (session) => {
      await openChat(session);
    }, 'Открытие чата')
  );

  register(
    'copilotInsights.copySessionId',
    guard(async (session) => {
      if (!session || !session.id) {
        return;
      }
      await vscode.env.clipboard.writeText(session.id);
      vscode.window.setStatusBarMessage('Copilot Insights: id скопирован', 3000);
    }, 'Копирование id')
  );

  register(
    'copilotInsights.copyChatLink',
    guard(copyChatLink, 'Копирование ссылки')
  );

  register(
    'copilotInsights.diagnose',
    guard(async () => {
      await runDiagnostics(output);
    }, 'Диагностика')
  );

  const bridge = getBridge((message) => output.appendLine(message));
  const live = getLiveFeed((message) => output.appendLine(message));

  register(
    'copilotInsights.liveOn',
    guard(async () => {
      const info = await live.start();
      status.setLive(true);
      await vscode.env.clipboard.writeText(info.urls.sse);
      const choice = await vscode.window.showInformationMessage(
        `Живая лента: ${info.urls.base} · агентов ${info.agents}, объектов ${info.objects}. ` +
          'Адрес SSE-потока скопирован в буфер.',
        'Открыть в браузере',
        'Выключить'
      );
      if (choice === 'Открыть в браузере') {
        await live.openPage();
      } else if (choice === 'Выключить') {
        await vscode.commands.executeCommand('copilotInsights.liveOff');
      }
    }, 'Живая лента')
  );

  register(
    'copilotInsights.liveOff',
    guard(async () => {
      await live.stop();
      status.setLive(false);
      vscode.window.showInformationMessage('Живая лента выключена.');
    }, 'Остановка живой ленты')
  );

  register(
    'copilotInsights.liveOpen',
    guard(async () => {
      if (!live.isRunning()) {
        await live.start();
        status.setLive(true);
      }
      await live.openPage();
    }, 'Открытие живой ленты')
  );

  register(
    'copilotInsights.liveCopyUrl',
    guard(async () => {
      if (!live.isRunning()) {
        vscode.window.showWarningMessage(
          'Живая лента не запущена — включите её командой «Insights: Включить живую ленту».'
        );
        return;
      }
      await vscode.env.clipboard.writeText(live.urls().sse);
      vscode.window.setStatusBarMessage('Copilot Insights: адрес SSE-потока скопирован', 3000);
    }, 'Копирование адреса потока')
  );

  register(
    'copilotInsights.mobilePair',
    guard(async () => {
      const topics = pairTopics();
      await saveTopics(topics);
      const config = vscode.workspace.getConfiguration('copilotInsights');
      const server = config.get('ntfyServer') || 'https://ntfy.sh';
      const out = `${server}/${encodeURIComponent(topics.out)}`;
      const input = `${server}/${encodeURIComponent(topics.input)}`;
      await vscode.env.clipboard.writeText(
        `Подписка (телефон): ${out}\nКоманды: ${input}\nPIN: ${topics.pin}`
      );
      const choice = await vscode.window.showInformationMessage(
        `Пульт: подпишитесь в приложении ntfy на топик «${topics.out}», ` +
          `команды — в «${topics.input}». PIN ${topics.pin} — для send и автосогласия. ` +
          'Ссылки скопированы в буфер.',
        'Открыть в браузере',
        'Включить пульт'
      );
      if (choice === 'Открыть в браузере') {
        await vscode.env.openExternal(vscode.Uri.parse(out));
      } else if (choice === 'Включить пульт') {
        await vscode.commands.executeCommand('copilotInsights.mobileOn');
      }
    }, 'Пейринг пульта')
  );

  register(
    'copilotInsights.mobileOn',
    guard(async () => {
      await bridge.start();
      status.setMobile(bridge.isRunning());
      vscode.window.showInformationMessage(
        'Мобильный пульт включён: уведомления о согласиях уходят на телефон.'
      );
    }, 'Включение пульта')
  );

  register(
    'copilotInsights.mobileOff',
    guard(async () => {
      bridge.stop();
      status.setMobile(false);
      vscode.window.showInformationMessage('Мобильный пульт выключен.');
    }, 'Выключение пульта')
  );

  register(
    'copilotInsights.simulatePhoneCommand',
    guard(async (command) => {
      if (!command) {
        return;
      }
      const result = await bridge.handleCommand({ message: command }, bridge.config);
      vscode.window.showInformationMessage(`Пульт: ${result || 'команда выполнена'}`);
    }, 'Команда пульта')
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('copilotInsights')) {
        return;
      }
      daemon.configure({
        extensionPath: context.extensionPath,
        globalStorageDir:
          context.globalStorageUri && context.globalStorageUri.fsPath
            ? context.globalStorageUri.fsPath
            : '',
      });
      treeFeatures.refresh();
      treeTop.refresh();
      status.update();
      const endpointChanged = [
        'copilotInsights.liveFeedHost',
        'copilotInsights.liveFeedPort',
        'copilotInsights.liveFeedToken',
        'copilotInsights.copilotHome',
      ].some((key) => event.affectsConfiguration(key));
      if (endpointChanged && live.isRunning()) {
        live
          .stop()
          .then(() => live.start())
          .then(() => status.setLive(true))
          .catch((error) => output.appendLine(`live: перезапуск: ${error.message}`));
      }
    })
  );

  const autoSync = vscode.workspace.getConfiguration('copilotInsights').get('autoSync');
  if (autoSync) {
    setTimeout(() => {
      syncIndex(false);
    }, 1500);
  } else {
    status.update();
  }

  if (vscode.workspace.getConfiguration('copilotInsights').get('ntfyEnabled')) {
    bridge.start().then(
      () => status.setMobile(true),
      (error) => {
        output.appendLine(`bridge: не запущен: ${error.message}`);
      }
    );
  }

  if (vscode.workspace.getConfiguration('copilotInsights').get('liveFeedEnabled')) {
    live.start().then(
      () => status.setLive(true),
      (error) => {
        output.appendLine(`live: не запущена: ${error.message}`);
      }
    );
  }

  daemon.log('Copilot Insights активирован');
}

function deactivate() {
  stopLiveFeed();
}

module.exports = { activate, deactivate };
