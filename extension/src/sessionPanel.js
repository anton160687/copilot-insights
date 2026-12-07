'use strict';

const vscode = require('vscode');
const daemon = require('./daemon');
const fmt = require('./format');

const PANEL_VIEW_TYPE = 'copilotInsights.session';
let currentPanel;

function kpi(label, value, hint) {
  return `<div class="kpi"><div class="kpi-label">${fmt.escapeHtml(label)}</div>
    <div class="kpi-value">${fmt.escapeHtml(value)}</div>
    <div class="kpi-hint">${fmt.escapeHtml(hint || '')}</div></div>`;
}

function toolRows(tools) {
  if (!tools || tools.length === 0) {
    return '<p class="muted">Инструменты не зафиксированы.</p>';
  }
  const rows = tools
    .map(
      (tool) => `<tr><td>${fmt.escapeHtml(tool.tool_name)}</td>
        <td class="num">${tool.calls}</td>
        <td class="num">${tool.ok}</td>
        <td class="num">${tool.avg_ms == null ? '—' : tool.avg_ms}</td></tr>`
    )
    .join('');
  return `<table><thead><tr><th>инструмент</th><th class="num">вызовов</th>
    <th class="num">успешно</th><th class="num">сред. мс</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function fileList(files) {
  if (!files || files.length === 0) {
    return '<p class="muted">Файлы не зафиксированы.</p>';
  }
  return `<ul class="files">${files.map((file) => `<li><code>${fmt.escapeHtml(file)}</code></li>`).join('')}</ul>`;
}

function requestRows(rows) {
  if (!rows || rows.length === 0) {
    return '<p class="muted">Нет запросов с usage.</p>';
  }
  const body = rows
    .map(
      (row) => `<tr><td>${fmt.escapeHtml(fmt.date(row.ts))}</td>
        <td>${fmt.escapeHtml(row.model_key || '—')}</td>
        <td class="num">${fmt.tokens(row.in_tok)}</td>
        <td class="num">${fmt.tokens(row.out_tok)}</td>
        <td class="num">${fmt.tokens(row.tool_token_count)}</td>
        <td class="num">${row.num_tool_calls ?? 0}</td>
        <td class="num">${row.duration_ms ?? '—'}</td></tr>`
    )
    .join('');
  return `<table><thead><tr><th>время</th><th>модель</th><th class="num">in</th>
    <th class="num">out</th><th class="num">tools</th><th class="num">calls</th>
    <th class="num">мс</th></tr></thead><tbody>${body}</tbody></table>`;
}

function messageList(messages) {
  if (!messages || messages.length === 0) {
    return '<p class="muted">Сообщения не проиндексированы.</p>';
  }
  return messages
    .map(
      (message) => `<div class="msg ${message.role}">
        <div class="msg-role">${fmt.escapeHtml(message.role)}</div>
        <div class="msg-text">${fmt.escapeHtml(message.text || '')}</div>
      </div>`
    )
    .join('');
}

function renderHtml(payload) {
  const p = payload || {};
  const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const feature = p.feature ? `${p.feature.label} · ${p.feature.confidence}` : '—';
  const effort = p.reasoning_effort || (p.chat && p.chat.thinking_level) || '—';
  const cacheRead = Number(p.cache_read_tok || 0);
  const inTokens = Number(p.in_tok || 0);
  const cacheShare = inTokens + cacheRead > 0
    ? `${((100 * cacheRead) / (inTokens + cacheRead)).toFixed(2)} %`
    : '—';
  const title = (p.title || 'Без названия').replace(/\s+/g, ' ');

  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  :root { color-scheme: light dark; }
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground);
         background: var(--vscode-editor-background); padding: 16px 20px 40px; }
  h1 { font-size: 18px; margin: 0 0 6px; font-weight: 600; }
  .meta { color: var(--vscode-descriptionForeground); font-size: 12px; margin-bottom: 16px; }
  .meta code { background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  .actions { display: flex; gap: 8px; margin-bottom: 18px; flex-wrap: wrap; }
  button { font-family: inherit; font-size: 12px; padding: 5px 12px; cursor: pointer;
           color: var(--vscode-button-foreground); background: var(--vscode-button-background);
           border: none; border-radius: 3px; }
  button.secondary { color: var(--vscode-button-secondaryForeground);
                     background: var(--vscode-button-secondaryBackground); }
  button:hover { filter: brightness(1.1); }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
          gap: 10px; margin-bottom: 22px; }
  .kpi { border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 10px 12px;
         background: var(--vscode-editorWidget-background); }
  .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: .04em;
               color: var(--vscode-descriptionForeground); }
  .kpi-value { font-size: 18px; font-weight: 600; margin-top: 4px; }
  .kpi-hint { font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 2px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .06em;
       color: var(--vscode-descriptionForeground); margin: 24px 0 8px; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { text-align: left; padding: 4px 10px 4px 0;
           border-bottom: 1px solid var(--vscode-panel-border); }
  th { color: var(--vscode-descriptionForeground); font-weight: 500; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  ul.files { margin: 0; padding-left: 18px; font-size: 12px; }
  ul.files code { background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  .muted { color: var(--vscode-descriptionForeground); font-size: 12px; }
  .msg { border-left: 3px solid var(--vscode-panel-border); padding: 6px 0 6px 10px; margin-bottom: 10px; }
  .msg.user { border-left-color: var(--vscode-charts-blue); }
  .msg.assistant { border-left-color: var(--vscode-charts-green); }
  .msg-role { font-size: 10px; text-transform: uppercase; letter-spacing: .08em;
              color: var(--vscode-descriptionForeground); margin-bottom: 3px; }
  .msg-text { white-space: pre-wrap; font-size: 12px; line-height: 1.45; }
</style>
</head>
<body>
<h1>${fmt.escapeHtml(title)}</h1>
<div class="meta">
  <code>${fmt.escapeHtml(p.project || '—')}</code> · ветка <code>${fmt.escapeHtml(p.branch || '—')}</code><br>
  модель <code>${fmt.escapeHtml(p.model || '—')}</code> · effort <code>${fmt.escapeHtml(effort)}</code>
  · фича <code>${fmt.escapeHtml(feature)}</code><br>
  ${fmt.escapeHtml(fmt.date(p.started_at))} → ${fmt.escapeHtml(fmt.date(p.updated_at))}
  · сессия <code>${fmt.escapeHtml(p.session_id || '')}</code>
</div>
<div class="actions">
  <button id="open-chat">Открыть чат в Copilot</button>
  <button id="copy-link" class="secondary">Скопировать ссылку</button>
  <button id="copy-id" class="secondary">Скопировать id сессии</button>
</div>
<div class="kpis">
  ${kpi('input', fmt.tokens(p.in_tok), `${Number(p.in_tok || 0).toLocaleString('ru-RU')} токенов`)}
  ${kpi('output', fmt.tokens(p.out_tok), `${p.requests || 0} запросов`)}
  ${kpi('кэш', cacheShare, `${fmt.tokens(p.cache_read_tok)} прочитано`)}
  ${kpi('оценка', fmt.usd(p.usd_est), 'по prices.toml')}
  ${kpi('дифф', `+${p.adds || 0} / −${p.dels || 0}`, 'изменения кода')}
</div>
<h2>Инструменты</h2>
${toolRows(p.tools)}
<h2>Файлы</h2>
${fileList(p.files)}
<h2>Последние запросы</h2>
${requestRows(p.requests_tail)}
<h2>Последние реплики</h2>
${messageList(p.messages_tail)}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  vscode.setState(${JSON.stringify({ sessionId: p.session_id, title }).replace(/</g, '\\u003c')});
  document.getElementById('open-chat').addEventListener('click', () => vscode.postMessage({ type: 'openChat' }));
  document.getElementById('copy-link').addEventListener('click', () => vscode.postMessage({ type: 'copyLink' }));
  document.getElementById('copy-id').addEventListener('click', () => vscode.postMessage({ type: 'copyId' }));
</script>
</body>
</html>`;
}

async function loadSession(sessionId) {
  const { data } = await daemon.run([
    'show',
    sessionId,
    '--messages',
    '40',
    '--chars',
    '2000',
    '--files',
    '60',
    '--turns',
    '10',
  ]);
  return data;
}

async function showSession(session) {
  const sessionId = typeof session === 'string' ? session : session.id;
  const payload = await loadSession(sessionId);

  if (currentPanel) {
    currentPanel.dispose();
  }

  const panel = vscode.window.createWebviewPanel(
    PANEL_VIEW_TYPE,
    `Insights: ${(payload.title || sessionId).slice(0, 48)}`,
    vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true }
  );
  currentPanel = panel;

  panel.onDidDispose(() => {
    if (currentPanel === panel) {
      currentPanel = undefined;
    }
  });

  panel.webview.onDidReceiveMessage(async (message) => {
    if (!message) {
      return;
    }
    const chat = payload.chat || {};
    const target = { id: payload.session_id, chat_id: chat.id, session_uri: chat.session_uri };
    if (message.type === 'openChat') {
      await vscode.commands.executeCommand('copilotInsights.openChat', target);
    } else if (message.type === 'copyLink') {
      await vscode.commands.executeCommand('copilotInsights.copyChatLink', target);
    } else if (message.type === 'copyId') {
      await vscode.env.clipboard.writeText(payload.session_id);
      vscode.window.setStatusBarMessage('Copilot Insights: id скопирован', 3000);
    }
  });

  panel.webview.html = renderHtml(payload);
  return panel;
}

function disposePanel() {
  if (currentPanel) {
    currentPanel.dispose();
    currentPanel = undefined;
  }
}

module.exports = { showSession, disposePanel, renderHtml };
