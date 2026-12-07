'use strict';

/**
 * Diagnostic page for the live feed. The game comes later; this page proves the
 * stream and shows exactly what the plugin publishes.
 */
function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderPage(options = {}) {
  const token = String(options.token || '');
  const version = escapeHtml(options.version || '');
  const host = escapeHtml(options.host || '127.0.0.1');
  const port = Number(options.port || 0);
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Copilot Insights · живая лента</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 20px 24px 40px;
    background: #12141a; color: #e6e8ef;
    font: 13px/1.45 "Segoe UI", system-ui, sans-serif;
  }
  h1 { font-size: 18px; margin: 0 0 2px; font-weight: 600; }
  h1 span { color: #8b93a7; font-weight: 400; }
  h2 { font-size: 14px; margin: 26px 0 8px; font-weight: 600; }
  h2 small { color: #8b93a7; font-weight: 400; margin-left: 6px; }
  header { display: flex; flex-wrap: wrap; gap: 12px; align-items: baseline; }
  .badge {
    padding: 2px 9px; border-radius: 999px; font-size: 12px;
    background: #2a2f3d; color: #cfd4e3;
  }
  .badge.on { background: #14432a; color: #7ee2a8; }
  .badge.off { background: #4a1f24; color: #ff9b9b; }
  .meta { color: #8b93a7; font-size: 12px; }
  .counts { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
  .card {
    min-width: 118px; padding: 10px 14px; border-radius: 10px;
    background: #1a1e27; border: 1px solid #262c39;
  }
  .card b { display: block; font-size: 22px; line-height: 1.2; }
  .card span { color: #8b93a7; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; }
  .working b { color: #7ee2a8; }
  .blocked b { color: #ffcf6b; }
  .standing b { color: #7cb7ff; }
  .sleeping b { color: #8b93a7; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 5px 10px; border-bottom: 1px solid #232936; vertical-align: top; }
  th { color: #8b93a7; font-weight: 500; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  tr.state-working td.dot { color: #7ee2a8; }
  tr.state-blocked td.dot { color: #ffcf6b; }
  tr.state-standing td.dot { color: #7cb7ff; }
  tr.state-sleeping td.dot { color: #8b93a7; }
  .agent { max-width: 520px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub { color: #8b93a7; font-size: 11px; }
  .tool { color: #c9a7ff; }
  footer { margin-top: 28px; color: #6f7789; font-size: 11px; }
  code { background: #1a1e27; padding: 1px 5px; border-radius: 4px; }
</style>
</head>
<body>
<header>
  <h1>Copilot Insights <span>живая лента</span></h1>
  <div class="badge" id="status">подключение…</div>
  <div class="meta" id="meta">${escapeHtml(host)}:${port}${version ? ` · v${version}` : ''}</div>
</header>

<section class="counts" id="counts"></section>

<h2>Агенты <small id="agents-note"></small></h2>
<table>
  <thead><tr><th></th><th>Состояние</th><th>Чат</th><th>Район / объект</th><th class="num">Токены</th><th>Активность</th></tr></thead>
  <tbody id="agents"></tbody>
</table>

<h2>Объекты <small>фичи проекта</small></h2>
<table>
  <thead><tr><th>Объект</th><th>Район</th><th>Класс</th><th class="num">Агентов</th><th class="num">Работают</th><th class="num">Токены</th></tr></thead>
  <tbody id="objects"></tbody>
</table>

<footer>
  SSE: <code>/events</code> · снимок: <code>/api/world</code> · здоровье: <code>/api/health</code>.
  Данные — локальный индекс, наружу ничего не уходит.
</footer>

<script>
const CONFIG = ${JSON.stringify({ token, sse: '/events', world: '/api/world' })};
const state = { agents: new Map(), objects: [], counts: {}, revision: 0, generatedAt: '' };

const icon = { working: '⚙', blocked: '✋', standing: '🧍', sleeping: '💤' };
const label = { working: 'работает', blocked: 'ждёт человека', standing: 'стоит', sleeping: 'спит' };

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function tokens(value) {
  const n = Number(value || 0);
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return Math.round(n / 1e3) + 'K';
  return String(n);
}

function ago(value) {
  if (!value) return '—';
  const ms = Date.now() - Date.parse(value);
  if (!Number.isFinite(ms)) return '—';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return sec + ' с назад';
  if (sec < 3600) return Math.round(sec / 60) + ' мин назад';
  if (sec < 86400) return Math.round(sec / 3600) + ' ч назад';
  return Math.round(sec / 86400) + ' дн назад';
}

function status(kind, text) {
  const node = document.getElementById('status');
  node.className = 'badge ' + kind;
  node.textContent = text;
}

function renderCounts() {
  const c = state.counts || {};
  const order = ['working', 'blocked', 'standing', 'sleeping'];
  document.getElementById('counts').innerHTML = order
    .map(function (key) {
      return '<div class="card ' + key + '"><b>' + (c[key] || 0) + '</b><span>' +
        esc(label[key]) + '</span></div>';
    })
    .join('');
}

function renderAgents() {
  const rows = Array.from(state.agents.values());
  const rank = { working: 0, blocked: 1, standing: 2, sleeping: 3 };
  rows.sort(function (a, b) {
    return (rank[a.state] - rank[b.state]) ||
      (Date.parse(b.lastActivity || 0) - Date.parse(a.lastActivity || 0));
  });
  const limit = 300;
  document.getElementById('agents-note').textContent =
    rows.length > limit ? '— первые ' + limit + ' из ' + rows.length : '— ' + rows.length;
  document.getElementById('agents').innerHTML = rows.slice(0, limit).map(function (agent) {
    const where = [agent.district, agent.objectLabel || agent.objectId].filter(Boolean).join(' · ');
    const extra = agent.toolRunning && agent.tool ? ' <span class="tool">' + esc(agent.tool) + '</span>' : '';
    return '<tr class="state-' + esc(agent.state) + '">' +
      '<td class="dot">' + (icon[agent.state] || '·') + '</td>' +
      '<td>' + esc(label[agent.state] || agent.state) + extra + '</td>' +
      '<td class="agent" title="' + esc(agent.title) + '">' + esc(agent.title) +
        '<div class="sub">' + esc(String(agent.id).slice(0, 40)) + (agent.archived ? ' · архив' : '') + '</div></td>' +
      '<td>' + esc(where || '—') + '</td>' +
      '<td class="num">' + tokens(agent.tokens) + '</td>' +
      '<td class="num">' + esc(ago(agent.lastActivity)) + '</td>' +
      '</tr>';
  }).join('');
}

function renderObjects() {
  const rows = state.objects.slice().sort(function (a, b) { return b.tokens - a.tokens; }).slice(0, 60);
  document.getElementById('objects').innerHTML = rows.map(function (item) {
    const live = item.live || {};
    return '<tr><td>' + esc(item.label) + '</td>' +
      '<td class="sub">' + esc(item.district) + '</td>' +
      '<td>' + esc(item.tier) + '</td>' +
      '<td class="num">' + (live.agents || 0) + '</td>' +
      '<td class="num">' + (live.working || 0) + '</td>' +
      '<td class="num">' + tokens(item.tokens) + '</td></tr>';
  }).join('');
}

function applySnapshot(data) {
  state.counts = data.counts || {};
  state.objects = data.objects || [];
  state.revision = data.revision || 0;
  state.generatedAt = data.generatedAt || '';
  state.agents = new Map((data.agents || []).map(function (agent) { return [agent.id, agent]; }));
  renderCounts(); renderAgents(); renderObjects();
  document.getElementById('meta').textContent =
    'ревизия ' + state.revision + ' · ' + new Date(state.generatedAt).toLocaleTimeString('ru-RU');
}

function applyPatch(data) {
  state.counts = data.counts || state.counts;
  state.revision = data.revision || state.revision;
  if (Array.isArray(data.objects)) {
    const live = new Map(data.objects.map((item) => [item.id, item.live]));
    state.objects = state.objects.map((item) =>
      live.has(item.id) ? { ...item, live: live.get(item.id) } : item
    );
  }
  for (const agent of data.agents || []) {
    const current = state.agents.get(agent.id);
    if (current) Object.assign(current, agent);
  }
  renderCounts(); renderAgents(); renderObjects();
}

const source = new EventSource(CONFIG.sse + '?token=' + encodeURIComponent(CONFIG.token));
source.addEventListener('hello', function (event) {
  status('on', 'поток открыт');
  const hello = JSON.parse(event.data);
  document.getElementById('meta').textContent =
    hello.server + ' · ' + (hello.thresholds ? 'работа ≤ ' + hello.thresholds.activeSeconds + ' с' : '');
});
source.addEventListener('snapshot', function (event) { applySnapshot(JSON.parse(event.data)); });
source.addEventListener('patch', function (event) { applyPatch(JSON.parse(event.data)); });
source.onerror = function () { status('off', 'нет связи, переподключение…'); };
source.onopen = function () { status('on', 'поток открыт'); };
</script>
</body>
</html>`;
}

module.exports = { renderPage };
