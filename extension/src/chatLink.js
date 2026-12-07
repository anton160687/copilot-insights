'use strict';

const vscode = require('vscode');
const daemon = require('./daemon');
const { buildDeepLink } = require('./link');

let cachedCommands;

async function chatCommandAvailability() {
  if (!cachedCommands) {
    try {
      cachedCommands = new Set(await vscode.commands.getCommands(true));
    } catch {
      cachedCommands = new Set();
    }
  }
  return {
    openAgentHostChat: cachedCommands.has('workbench.action.chat.openAgentHostChat'),
  };
}

async function tryCommand(sessionUri, chatUri) {
  await vscode.commands.executeCommand('workbench.action.chat.openAgentHostChat', {
    chatResource: chatUri,
    parentSessionResource: sessionUri,
  });
}

async function tryUri(link) {
  await vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(link));
}

async function copyToClipboard(link) {
  await vscode.env.clipboard.writeText(link);
  vscode.window.setStatusBarMessage('Copilot Insights: ссылка на чат скопирована', 4000);
}

async function openChat(session) {
  const sessionUri = session.session_uri;
  const chatUri = session.chat_id;
  const link = buildDeepLink(sessionUri, chatUri);
  const strategy = vscode.workspace.getConfiguration('copilotInsights').get('openChatStrategy') || 'auto';

  if (!link) {
    vscode.window.showWarningMessage(
      'Для этой сессии нет chat-ресурса — открыть чат в Copilot нельзя. Открою карточку сессии.'
    );
    await vscode.commands.executeCommand('copilotInsights.openSession', session);
    return 'none';
  }

  daemon.log(`openChat: strategy=${strategy} link=${link}`);

  if (strategy === 'clipboard') {
    await copyToClipboard(link);
    return 'clipboard';
  }

  const available = await chatCommandAvailability();
  const canCommand = available.openAgentHostChat && Boolean(chatUri);

  if ((strategy === 'auto' || strategy === 'command') && canCommand) {
    try {
      await tryCommand(sessionUri, chatUri);
      return 'command';
    } catch (error) {
      daemon.log(`openChat: команда не сработала: ${error.message}`);
    }
  }

  if (strategy === 'auto' || strategy === 'uri') {
    try {
      await tryUri(link);
      return 'uri';
    } catch (error) {
      daemon.log(`openChat: deep-link не сработал: ${error.message}`);
    }
  }

  await copyToClipboard(link);
  if (!canCommand) {
    vscode.window.showInformationMessage(
      'В этом VS Code команда открытия чата недоступна. Ссылка скопирована — вставьте её в адресную строку или чат.'
    );
  }
  return 'clipboard';
}

async function copyChatLink(session) {
  const link = buildDeepLink(session.session_uri, session.chat_id);
  if (!link) {
    vscode.window.showWarningMessage('Нет ссылки: у сессии отсутствует chat-ресурс.');
    return;
  }
  await vscode.env.clipboard.writeText(link);
  vscode.window.setStatusBarMessage('Copilot Insights: ссылка скопирована', 4000);
}

module.exports = { buildDeepLink, chatCommandAvailability, copyChatLink, openChat };
