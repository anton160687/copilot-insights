'use strict';

const vscode = require('vscode');
const daemon = require('./daemon');
const fmt = require('./format');

const SHOW_ARCHIVED = () => vscode.workspace.getConfiguration('copilotInsights').get('showArchived');

function featureItem(node) {
  const data = node.data;
  const item = new vscode.TreeItem(data.label, vscode.TreeItemCollapsibleState.Collapsed);
  item.description = `${data.sessions} · ${fmt.tokens(data.in_tok)} · ${fmt.usd(data.usd)}`;
  item.contextValue = 'feature';
  item.iconPath = new vscode.ThemeIcon('folder-library');
  const tooltip = new vscode.MarkdownString();
  tooltip.appendMarkdown(`**${data.label}**\n\n`);
  tooltip.appendMarkdown(`Проект: \`${data.project || '—'}\`\n\n`);
  tooltip.appendMarkdown(`Сессий: ${data.sessions}\n\n`);
  tooltip.appendMarkdown(`Токенов: ${Number(data.in_tok || 0).toLocaleString('ru-RU')}\n\n`);
  tooltip.appendMarkdown(`Стоимость: ${fmt.usd(data.usd)}\n\n`);
  tooltip.appendMarkdown(`Уверенность группировки: ${data.confidence}\n\n`);
  tooltip.appendMarkdown(`Обновлено: ${fmt.date(data.last_seen)}`);
  item.tooltip = tooltip;
  return item;
}

function sessionItem(node) {
  const data = node.data;
  const title = (data.title || '').replace(/\s+/g, ' ').trim();
  const item = new vscode.TreeItem(title || `сессия ${fmt.shortId(data.id)}`, vscode.TreeItemCollapsibleState.None);
  item.description = `${fmt.tokens(data.in_tok)} · ${fmt.usd(data.usd_est)} · ${fmt.date(data.updated_at)}`;
  item.contextValue = 'session';
  item.iconPath = new vscode.ThemeIcon(data.chat_id ? 'comment-discussion' : 'comment');
  const tooltip = new vscode.MarkdownString();
  tooltip.appendMarkdown(`**${title || 'без названия'}**\n\n`);
  tooltip.appendMarkdown(`Сессия: \`${data.id}\`\n\n`);
  if (data.project) {
    tooltip.appendMarkdown(`Проект: \`${data.project}\` · ветка \`${data.branch || '—'}\`\n\n`);
  }
  tooltip.appendMarkdown(`Модель: \`${data.model_key || '—'}\`\n\n`);
  tooltip.appendMarkdown(`Токенов: ${Number(data.in_tok || 0).toLocaleString('ru-RU')}\n\n`);
  tooltip.appendMarkdown(`Стоимость: ${fmt.usd(data.usd_est)}\n\n`);
  tooltip.appendMarkdown(`Обновлено: ${fmt.date(data.updated_at)}`);
  item.tooltip = tooltip;
  item.command = {
    command: 'copilotInsights.openSession',
    title: 'Открыть карточку',
    arguments: [data],
  };
  return item;
}

function placeholderItem(label, icon) {
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  item.iconPath = new vscode.ThemeIcon(icon);
  item.contextValue = 'placeholder';
  return item;
}

function errorItem(error) {
  const item = new vscode.TreeItem(`Ошибка: ${error.message}`, vscode.TreeItemCollapsibleState.None);
  item.iconPath = new vscode.ThemeIcon('error');
  item.contextValue = 'error';
  item.command = {
    command: 'copilotInsights.diagnose',
    title: 'Проверить окружение',
  };
  return item;
}

class FeatureTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.features = null;
    this.sessions = new Map();
  }

  refresh() {
    this.features = null;
    this.sessions.clear();
    this._onDidChangeTreeData.fire();
  }

  async loadFeatures() {
    if (this.features) {
      return this.features;
    }
    const args = ['features'];
    if (SHOW_ARCHIVED()) {
      args.push('--include-archived');
    }
    const { data } = await daemon.run(args);
    if (!Array.isArray(data) || data.length === 0) {
      this.features = [];
      return this.features;
    }
    this.features = data;
    return this.features;
  }

  async loadSessions(featureId) {
    if (this.sessions.has(featureId)) {
      return this.sessions.get(featureId);
    }
    const limit = vscode.workspace.getConfiguration('copilotInsights').get('maxSessionsPerFeature') || 25;
    const args = ['feature', featureId, '--limit', String(limit)];
    if (SHOW_ARCHIVED()) {
      args.push('--include-archived');
    }
    const { data } = await daemon.run(args);
    const sessions = (data[0] && data[0].sessions) || [];
    this.sessions.set(featureId, sessions);
    return sessions;
  }

  async getChildren(element) {
    try {
      if (!element) {
        const features = await this.loadFeatures();
        if (features.length === 0) {
          return [placeholderItem('Индекс пуст — запустите «Insights: Обновить индекс»', 'info')];
        }
        return features.map((data) => ({ kind: 'feature', data }));
      }
      if (element.kind === 'feature') {
        const sessions = await this.loadSessions(element.data.id);
        if (sessions.length === 0) {
          return [placeholderItem('Нет сессий', 'info')];
        }
        return sessions.map((data) => ({ kind: 'session', data }));
      }
      return [];
    } catch (error) {
      daemon.log(`features: ${error.message}\n${error.detail || ''}`);
      return [errorItem(error)];
    }
  }

  getTreeItem(node) {
    return node.kind === 'feature' ? featureItem(node) : sessionItem(node);
  }
}

class TopTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.rows = null;
  }

  refresh() {
    this.rows = null;
    this._onDidChangeTreeData.fire();
  }

  async getChildren(element) {
    if (element) {
      return [];
    }
    try {
      if (!this.rows) {
        const args = ['top', '--by', 'tokens', '--limit', '25'];
        if (SHOW_ARCHIVED()) {
          args.push('--include-archived');
        }
        const { data } = await daemon.run(args);
        this.rows = Array.isArray(data) ? data : [];
      }
      if (this.rows.length === 0) {
        return [placeholderItem('Нет данных — запустите «Insights: Обновить индекс»', 'info')];
      }
      return this.rows.map((data) => ({ kind: 'session', data }));
    } catch (error) {
      daemon.log(`top: ${error.message}\n${error.detail || ''}`);
      return [errorItem(error)];
    }
  }

  getTreeItem(node) {
    return sessionItem(node);
  }
}

module.exports = { FeatureTreeProvider, TopTreeProvider };
