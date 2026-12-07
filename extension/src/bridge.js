'use strict';

/**
 * Remote bridge: mirrors pending Copilot approvals to a phone over ntfy and
 * executes commands coming back from the phone.
 *
 * Design notes
 * - Read side uses the insights index (events.jsonl), so it works even when the
 *   chat view is not focused.
 * - Act side uses workbench commands: chat.acceptTool / chat.skipTool /
 *   chat.acceptElicitation / chat.open / chat.cancel.
 * - Every decision is written back to insights.db for audit.
 */
const path = require('node:path');
const vscode = require('vscode');
const daemon = require('./daemon');
const ntfy = require('./ntfy');

const SEEN_LIMIT = 500;

const DEFAULT_DENY_PATTERNS = [
  '\\bgit\\s+push\\b',
  '\\bgit\\s+reset\\s+--hard\\b',
  '\\bdeploy\\b',
  '\\bmigrate\\b',
  '\\bdropdb\\b',
  '\\brm\\s+-[a-z]*r',
  '\\bRemove-Item\\b',
  '\\bssh\\b',
  '\\bscp\\b',
  '\\.env\\b',
  '\\bsecret',
  '\\bpassword\\b',
  '\\bprod\\b',
  '\\bproduction\\b',
];

const SAFE_TOOL_PREFIXES = [
  'read',
  'view',
  'grep',
  'glob',
  'list',
  'search',
  'codebase',
  'edit',
  'create',
  'apply_patch',
  'insert_edit',
  'replace_string',
  'fetch',
];

let bridge = null;

function settings() {
  return vscode.workspace.getConfiguration('copilotInsights');
}

function denyPatterns() {
  const configured = settings().get('remoteDenyPatterns');
  const source = Array.isArray(configured) && configured.length > 0 ? configured : DEFAULT_DENY_PATTERNS;
  const compiled = [];
  for (const pattern of source) {
    try {
      compiled.push(new RegExp(pattern, 'i'));
    } catch {
      /* ignore malformed pattern */
    }
  }
  return compiled;
}

/**
 * Remote approval is limited on purpose: a leaked command topic must not be
 * enough to approve a deploy, a secret read or a remote shell.
 */
function remoteApprovalBlock(item) {
  const text = `${item.title || ''} ${item.detail || ''}`;
  for (const pattern of denyPatterns()) {
    if (pattern.test(text)) {
      return `заблокировано политикой (${pattern.source}) — подтвердите в VS Code`;
    }
  }
  const tool = String(item.tool_name || '').toLowerCase();
  if (item.kind === 'permission' && tool && !SAFE_TOOL_PREFIXES.some((safe) => tool.startsWith(safe))) {
    return `инструмент «${item.tool_name}» требует подтверждения в VS Code`;
  }
  return '';
}

function randomTopic(prefix) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 20; i += 1) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `${prefix}-${out}`;
}

function randomPin() {
  let value = '';
  for (let i = 0; i < 6; i += 1) {
    value += String(Math.floor(Math.random() * 10));
  }
  return value;
}

function pairTopics() {
  const existingOut = settings().get('ntfyOutTopic');
  const existingIn = settings().get('ntfyInTopic');
  const existingPin = settings().get('pairingPin');
  const out = existingOut || randomTopic('insights-out');
  const input = existingIn || randomTopic('insights-in');
  return { out, in: input, pin: existingPin || randomPin() };
}

async function saveTopics(topics) {
  const config = settings();
  await config.update('ntfyOutTopic', topics.out, vscode.ConfigurationTarget.Global);
  await config.update('ntfyInTopic', topics.input || topics.in, vscode.ConfigurationTarget.Global);
  if (topics.pin) {
    await config.update('pairingPin', topics.pin, vscode.ConfigurationTarget.Global);
  }
}

class Bridge {
  constructor(log) {
    this.log = log;
    this.timer = undefined;
    this.running = false;
    this.seen = new Set();
    this.nonces = new Map();
    this.pin = undefined;
    this.since = Math.floor(Date.now() / 1000);
    this.severity = new Map();
  }

  get config() {
    return {
      server: settings().get('ntfyServer') || ntfy.DEFAULT_SERVER,
      out: settings().get('ntfyOutTopic') || '',
      input: settings().get('ntfyInTopic') || '',
      interval: Math.max(2, settings().get('pollSeconds') || 4) * 1000,
    };
  }

  async start() {
    const config = this.config;
    if (!config.out || !config.input) {
      throw new Error('Не заданы топики ntfy. Выполните «Insights: Включить мобильный пульт».');
    }
    if (this.running) {
      return;
    }
    this.running = true;
    this.log(`bridge: старт, out=${config.out}, in=${config.input}`);
    await this.tick();
    this.timer = setInterval(() => {
      this.tick().catch((error) => this.log(`bridge: ${error.message}`));
    }, config.interval);
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.log('bridge: остановлен');
  }

  isRunning() {
    return this.running;
  }

  actionsFor(item, config) {
    const inbox = `${config.server}/${encodeURIComponent(config.input)}`;
    const nonce = this.nonceFor(item.request_id);
    return [
      ntfy.actionButton('✅ Разрешить', inbox, `approve:${item.request_id}:${nonce}`),
      ntfy.actionButton('⛔ Отклонить', inbox, `reject:${item.request_id}:${nonce}`),
      ntfy.actionButton('🚀 Всё до конца', inbox, `allowall:${this.pairingPin()}`),
    ];
  }

  nonceFor(requestId) {
    if (!this.nonces.has(requestId)) {
      const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
      let value = '';
      for (let i = 0; i < 8; i += 1) {
        value += alphabet[Math.floor(Math.random() * alphabet.length)];
      }
      this.nonces.set(requestId, value);
    }
    return this.nonces.get(requestId);
  }

  pairingPin() {
    if (!this.pin) {
      this.pin = String(settings().get('pairingPin') || '');
    }
    return this.pin;
  }

  async notifyPending(config) {
    const { data } = await daemon.run(['pending', '--limit', '50']);
    const rows = Array.isArray(data) ? data : [];
    for (const item of rows) {
      if (!item.request_id || this.seen.has(item.request_id)) {
        continue;
      }
      this.seen.add(item.request_id);
      if (this.seen.size > SEEN_LIMIT) {
        this.seen.clear();
        this.seen.add(item.request_id);
      }
      const question = item.kind === 'question';
      const title = question ? '❓ Вопрос от Copilot' : '🔐 Нужно согласие';
      const where = item.project ? `${item.project}${item.branch ? ` · ${item.branch}` : ''}` : '';
      const shareDetails = settings().get('shareDetails') === true;
      const lines = [shareDetails ? item.title || 'без описания' : item.tool_name || 'инструмент'];
      if (where) {
        lines.push(where);
      }
      lines.push(`session ${String(item.session_id).slice(0, 8)}`);
      try {
        await ntfy.publish(config.server, config.out, {
          title,
          message: lines.join('\n'),
          priority: question ? 4 : 3,
          tags: question ? ['question'] : ['lock'],
          actions: this.actionsFor(item, config),
        });
        this.log(`bridge: отправлено ${item.kind} ${item.request_id.slice(0, 8)}`);
      } catch (error) {
        this.log(`bridge: публикация не удалась: ${error.message}`);
      }
    }
  }

  async findPending(requestId) {
    const { data } = await daemon.run(['pending', '--all', '--limit', '200']);
    const rows = Array.isArray(data) ? data : [];
    return rows.find((row) => row.request_id === requestId || row.request_id.startsWith(requestId));
  }

  async approve(item, by) {
    const sessionUri = item.session_uri;
    const commands = await vscode.commands.getCommands(true);
    if (item.kind === 'question' && commands.includes('workbench.action.chat.acceptElicitation')) {
      await vscode.commands.executeCommand('workbench.action.chat.acceptElicitation');
    } else if (commands.includes('workbench.action.chat.acceptTool')) {
      await vscode.commands.executeCommand(
        'workbench.action.chat.acceptTool',
        sessionUri ? { sessionResource: sessionUri } : undefined
      );
    } else {
      throw new Error('команда chat.acceptTool недоступна в этой сборке');
    }
    await daemon.run(['decide', item.request_id, '--approve', '--by', by]);
  }

  async reject(item, by) {
    const commands = await vscode.commands.getCommands(true);
    if (commands.includes('workbench.action.chat.skipTool')) {
      await vscode.commands.executeCommand(
        'workbench.action.chat.skipTool',
        item.session_uri ? { sessionResource: item.session_uri } : undefined
      );
    }
    await daemon.run(['decide', item.request_id, '--reject', '--by', by]);
  }

  async allowAll() {
    const config = settings();
    const previous = config.get('autoApprovePrevious');
    if (previous === undefined || previous === null) {
      const current = vscode.workspace.getConfiguration('chat.tools').get('global.autoApprove');
      await config.update('autoApprovePrevious', Boolean(current), vscode.ConfigurationTarget.Global);
    }
    await vscode.workspace
      .getConfiguration('chat.tools')
      .update('global.autoApprove', true, vscode.ConfigurationTarget.Global);
    return 'Автосогласие включено до конца сессии';
  }

  async restoreApprovals() {
    const config = settings();
    const previous = config.get('autoApprovePrevious');
    if (previous === undefined || previous === null) {
      return 'Автосогласие не менялось';
    }
    await vscode.workspace
      .getConfiguration('chat.tools')
      .update('global.autoApprove', Boolean(previous), vscode.ConfigurationTarget.Global);
    await config.update('autoApprovePrevious', undefined, vscode.ConfigurationTarget.Global);
    return `Автосогласие возвращено в ${previous}`;
  }

  parseTarget(raw, nonce) {
    const trimmed = String(raw || '').trim();
    const separator = trimmed.lastIndexOf(':');
    if (separator < 0) {
      return { id: trimmed, nonce: undefined };
    }
    return { id: trimmed.slice(0, separator), nonce: trimmed.slice(separator + 1) };
  }

  checkNonce(requestId, nonce) {
    const expected = this.nonces.get(requestId) || this.nonces.get(String(requestId).slice(0, 8));
    if (!nonce) {
      return 'команда без кода подтверждения отклонена';
    }
    if (!expected) {
      return '';
    }
    return expected === nonce ? '' : 'неверный код подтверждения';
  }

  async handleCommand(message, config) {
    const body = String(message.message || '').trim();
    this.log(`bridge: команда с телефона: ${body.slice(0, 40)}`);
    let reply = '';
    try {
      if (body.startsWith('approve:') || body.startsWith('reject:')) {
        const approve = body.startsWith('approve:');
        const target = this.parseTarget(body.slice(approve ? 8 : 7));
        const item = await this.findPending(target.id);
        if (!item) {
          reply = 'Запрос уже неактуален';
        } else {
          const nonceError = this.checkNonce(item.request_id, target.nonce);
          const policyError = approve ? remoteApprovalBlock(item) : '';
          if (nonceError) {
            reply = `Отклонено: ${nonceError}`;
            this.log(`bridge: nonce mismatch for ${item.request_id}`);
          } else if (policyError) {
            reply = `Отклонено: ${policyError}`;
            this.log(`bridge: policy blocked ${item.request_id}`);
          } else if (approve) {
            await this.approve(item, 'phone');
            reply = `Разрешено: ${item.title || item.request_id.slice(0, 8)}`;
          } else {
            await this.reject(item, 'phone');
            reply = `Отклонено: ${item.title || item.request_id.slice(0, 8)}`;
          }
        }
      } else if (body.startsWith('allowall')) {
        const pin = body.slice('allowall'.length).replace(/^:/, '');
        if (settings().get('allowRemoteAllowAll') !== true) {
          reply = 'Автосогласие с телефона выключено настройкой allowRemoteAllowAll';
        } else if (this.pairingPin() && pin !== this.pairingPin()) {
          reply = 'Неверный PIN';
        } else {
          reply = await this.allowAll();
        }
      } else if (body === 'restore') {
        reply = await this.restoreApprovals();
      } else if (body === 'status') {
        const { data } = await daemon.run(['status', '--limit', '5']);
        const rows = Array.isArray(data) ? data : [];
        reply = rows
          .map(
            (row) =>
              `${String(row.id).slice(0, 8)} · ${row.project || '—'} · ожидает ${row.pending} · ` +
              `${Math.round((row.in_tok || 0) / 1e6)}M`
          )
          .join('\n') || 'Активных сессий нет';
      } else if (body === 'stop') {
        await vscode.commands.executeCommand('workbench.action.chat.cancel');
        reply = 'Текущий запрос отменён';
      } else if (body.startsWith('send:')) {
        const raw = body.slice(5).trim();
        const pin = this.pairingPin();
        let text = raw;
        if (pin) {
          if (!raw.startsWith(`${pin}:`)) {
            reply = 'Нужен PIN: send:<PIN>:текст задачи';
            text = '';
          } else {
            text = raw.slice(pin.length + 1).trim();
          }
        }
        if (!text) {
          if (!reply) {
            reply = 'Пустая задача';
          }
        } else {
          await vscode.commands.executeCommand('workbench.action.chat.open', {
            query: text,
            isPartialQuery: false,
          });
          reply = 'Задача отправлена в чат';
        }
      } else if (body.startsWith('ask:')) {
        await vscode.commands.executeCommand('workbench.action.chat.open', {
          query: body.slice(4).trim(),
          isPartialQuery: false,
        });
        reply = 'Ответ отправлен';
      } else {
        reply = `Неизвестная команда: ${body.slice(0, 40)}`;
      }
    } catch (error) {
      reply = `Ошибка: ${error.message}`;
      this.log(`bridge: ${error.stack || error.message}`);
    }
    try {
      await ntfy.publish(config.server, config.out, {
        title: '🤖 Copilot Insights',
        message: reply,
        priority: 2,
        tags: ['robot'],
      });
    } catch (error) {
      this.log(`bridge: ответ не отправлен: ${error.message}`);
    }
  }

  async readCommands(config) {
    const messages = await ntfy.poll(config.server, config.input, this.since);
    if (messages.length === 0) {
      return;
    }
    this.since = Math.max(
      this.since,
      ...messages.map((message) => Math.floor((message.time || 0)))
    );
    for (const message of messages) {
      await this.handleCommand(message, config);
    }
  }

  async tick() {
    if (!this.running) {
      return;
    }
    const config = this.config;
    await this.notifyPending(config);
    await this.readCommands(config);
  }
}

function getBridge(log) {
  if (!bridge) {
    bridge = new Bridge(log);
  }
  return bridge;
}

module.exports = { Bridge, getBridge, pairTopics, randomPin, randomTopic, saveTopics, remoteApprovalBlock };
