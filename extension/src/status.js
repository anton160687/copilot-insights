'use strict';

const vscode = require('vscode');
const daemon = require('./daemon');
const fmt = require('./format');

class StatusBar {
  constructor() {
    this.item = vscode.window.createStatusBarItem('copilotInsights.status', vscode.StatusBarAlignment.Right, 90);
    this.item.command = 'copilotInsights.showTop';
    this.text = '$(pulse) Insights';
    this.item.text = this.text;
    this.item.tooltip = 'Copilot Insights: индекс ещё не прочитан';
    this.item.show();
    this.busy = false;
    this.mobile = false;
    this.live = false;
  }

  apply(text) {
    this.text = text;
    const badges = [];
    if (this.mobile) {
      badges.push('📱');
    }
    if (this.live) {
      badges.push('$(broadcast)');
    }
    this.item.text = badges.length ? `${badges.join(' ')} ${text}` : text;
  }

  setBusy(text) {
    this.busy = true;
    this.apply(`$(sync~spin) ${text}`);
  }

  setMobile(on) {
    this.mobile = Boolean(on);
    this.apply(this.text);
  }

  setLive(on) {
    this.live = Boolean(on);
    this.apply(this.text);
  }

  setError(message) {
    this.busy = false;
    this.apply('$(warning) Insights');
    this.item.tooltip = message;
  }

  async update() {
    if (this.busy) {
      return;
    }
    try {
      const { data } = await daemon.run(['probe']);
      const index = data.index || {};
      const tokens = index.in_tok || 0;
      const features = index.features || 0;
      if (!index.sessions) {
        this.apply('$(pulse) Insights: нет индекса');
        this.item.tooltip = 'Запустите «Insights: Обновить индекс»';
        return;
      }
      this.apply(`$(pulse) ${fmt.tokens(tokens)}`);
      const tooltip = new vscode.MarkdownString();
      tooltip.appendMarkdown('**Copilot Insights**\n\n');
      tooltip.appendMarkdown(`Токенов в индексе: ${Number(tokens).toLocaleString('ru-RU')}\n\n`);
      tooltip.appendMarkdown(`Оценка стоимости: ${fmt.usd(index.usd)}\n\n`);
      tooltip.appendMarkdown(`Сессий: ${index.sessions} · чатов: ${index.chats} · фич: ${features}\n\n`);
      tooltip.appendMarkdown('Нажмите, чтобы открыть топ по токенам');
      this.item.tooltip = tooltip;
    } catch (error) {
      this.setError(error.message);
    }
  }

  dispose() {
    this.item.dispose();
  }
}

module.exports = { StatusBar };
