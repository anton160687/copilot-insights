'use strict';

const vscode = require('vscode');
const daemon = require('./daemon');
const { chatCommandAvailability } = require('./chatLink');
const { buildDeepLink } = require('./link');

async function runDiagnostics(output) {
  output.clear();
  output.show(true);

  const write = (line) => output.appendLine(line);
  const info = daemon.describe();

  write('=== Copilot Insights: диагностика ===');
  write(`время       : ${new Date().toISOString()}`);
  write(`python      : ${info.python}`);
  write(`python вер. : ${await daemon.pythonVersion()}`);
  write(`daemon      : ${info.daemonDir || 'НЕ НАЙДЕН'}${info.daemonSource ? ` (${info.daemonSource})` : ''}`);
  write(`insights.db : ${info.dbPath || '—'}`);
  write(`prices      : ${info.pricesPath}`);
  write(`workspace   : ${info.workspaceRoots.join(', ') || '—'}`);
  write(`storage     : ${info.globalStorage || '—'}`);
  write('');
  write('--- кандидаты daemon (в порядке проверки) ---');
  for (const candidate of info.candidates) {
    const exists = require('node:fs').existsSync(
      require('node:path').join(candidate.dir, 'insights', 'cli.py')
    );
    write(`  ${exists ? 'да ' : 'нет'} ${candidate.dir}  [${candidate.source}]`);
  }
  write('');

  try {
    const { data, elapsedMs } = await daemon.run(['probe']);
    write(`--- probe (${elapsedMs} мс) ---`);
    write(`session-state : ${data.state_dir}`);
    write(`логов         : ${data.session_logs} (${data.logs_mb} MB)`);
    write(`чатов         : ${data.chats} (с sdk id ${data.chats_with_sdk_id})`);
    write(`сопоставлено  : ${data.matched}, папок без чата ${data.folders_without_chat}`);
    if (data.index) {
      const index = data.index;
      write(
        `индекс        : ${index.sessions} сессий, ${index.chats} чатов, ` +
          `${index.messages} сообщений, ${index.requests} запросов, ${index.features} фич`
      );
      write(`токенов       : ${index.in_tok}`);
    } else {
      write('индекс        : не найден (запустите «Insights: Обновить индекс»)');
    }
    write('');

    const availability = await chatCommandAvailability();
    write('--- открытие чата ---');
    write(`workbench.action.chat.openAgentHostChat: ${availability.openAgentHostChat ? 'есть' : 'нет'}`);
    const sample = data.matched > 0 ? 'copilotcli:/00000000-0000-0000-0000-000000000000' : undefined;
    if (sample) {
      write(`пример ссылки : ${buildDeepLink(sample, 'ahp-chat://default/example')}`);
    }
    write(`стратегия     : ${vscode.workspace.getConfiguration('copilotInsights').get('openChatStrategy')}`);
  } catch (error) {
    write(`ОШИБКА: ${error.message}`);
    if (error.detail) {
      write(error.detail);
    }
  }
  const commands = (await vscode.commands.getCommands(true))
    .filter((command) => command.includes('chat') && command.includes('open'))
    .sort();
  write('');
  write('--- команды открытия чата в этой сборке ---');
  for (const command of commands) {
    write(`  ${command}`);
  }
}

module.exports = { runDiagnostics };
