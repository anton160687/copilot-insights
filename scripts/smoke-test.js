'use strict';

/**
 * Verifies the parts of the extension that do not need the VS Code API:
 * link building, formatting and the real JSON contract with the daemon.
 *
 * Run: node scripts/smoke-test.js
 */
const assert = require('node:assert');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const daemonDir = path.join(repoRoot, 'daemon');
const { buildDeepLink } = require(path.join(repoRoot, 'extension', 'src', 'link.js'));
const fmt = require(path.join(repoRoot, 'extension', 'src', 'format.js'));

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`ok   ${name}`);
}

check('buildDeepLink includes provider, id and encoded chat', () => {
  const link = buildDeepLink(
    'copilotcli:/b225773e-11b7-4192-9495-49c47db06878',
    'ahp-chat://default/Y29waWxvdGNsaTovYjIyNTc3M2U='
  );
  assert.strictEqual(
    link,
    'agent-host-session://copilotcli/b225773e-11b7-4192-9495-49c47db06878' +
      '?chat=ahp-chat%3A%2F%2Fdefault%2FY29waWxvdGNsaTovYjIyNTc3M2U%3D'
  );
});

check('buildDeepLink without chat uri stays valid', () => {
  assert.strictEqual(
    buildDeepLink('copilotcli:/abc', undefined),
    'agent-host-session://copilotcli/abc'
  );
});

check('buildDeepLink rejects malformed input', () => {
  assert.strictEqual(buildDeepLink('', 'chat'), undefined);
  assert.strictEqual(buildDeepLink('noscheme', 'chat'), undefined);
  assert.strictEqual(buildDeepLink(undefined, 'chat'), undefined);
});

check('format helpers', () => {
  assert.strictEqual(fmt.tokens(1_234_000_000), '1.23B');
  assert.strictEqual(fmt.tokens(1_500_000), '1.50M');
  assert.strictEqual(fmt.tokens(23_000), '23K');
  assert.strictEqual(fmt.tokens(0), '0');
  assert.strictEqual(fmt.usd(0), '—');
  assert.strictEqual(fmt.usd(12.345), '$12.35');
  assert.strictEqual(fmt.date('2026-11-03T10:34:12.000Z'), '2026-11-03 10:34');
  assert.strictEqual(fmt.escapeHtml('<a href="x">'), '&lt;a href=&quot;x&quot;&gt;');
});

function runCli(args) {
  const result = spawnSync('python', ['-m', 'insights', ...args, '--json'], {
    cwd: daemonDir,
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`insights ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout);
}

const probe = runCli(['probe']);
check('probe returns index counts', () => {
  assert.ok(probe.index, 'ожидается готовый индекс (запустите insights sync)');
  assert.ok(probe.index.sessions > 0);
  assert.ok(probe.index.features > 0);
  assert.strictEqual(typeof probe.index.in_tok, 'number');
});

const features = runCli(['features']);
check('features returns sorted list with required fields', () => {
  assert.ok(Array.isArray(features) && features.length > 0);
  const first = features[0];
  for (const key of ['id', 'label', 'project', 'sessions', 'in_tok', 'usd', 'confidence']) {
    assert.ok(key in first, `нет поля ${key}`);
  }
});

const detail = runCli(['feature', features[0].id, '--limit', '3']);
check('feature returns sessions with chat pointers', () => {
  const sessions = detail[0].sessions;
  assert.ok(sessions.length > 0);
  const withChat = sessions.find((session) => session.chat_id);
  assert.ok(withChat, 'ожидалась хотя бы одна сессия с chat_id');
  assert.ok(withChat.session_uri.startsWith('copilotcli:'));
  const link = buildDeepLink(withChat.session_uri, withChat.chat_id);
  assert.ok(link.startsWith('agent-host-session://copilotcli/'));
});

const session = runCli(['show', detail[0].sessions[0].id, '--messages', '3', '--chars', '200']);
check('show returns payload for the session card', () => {
  for (const key of ['session_id', 'title', 'in_tok', 'out_tok', 'tools', 'files', 'requests_tail']) {
    assert.ok(key in session, `нет поля ${key}`);
  }
  assert.ok(Array.isArray(session.messages_tail));
});

const top = runCli(['top', '--limit', '3']);
check('top returns sessions for the tree', () => {
  assert.ok(Array.isArray(top) && top.length > 0);
  for (const key of ['id', 'in_tok', 'usd_est', 'updated_at']) {
    assert.ok(key in top[0], `нет поля ${key}`);
  }
});

const found = runCli(['find', 'фича', '--limit', '3']);
check('find returns matches with snippets', () => {
  assert.ok(Array.isArray(found));
  if (found.length > 0) {
    assert.ok(found[0].session_id);
    assert.strictEqual(typeof found[0].hits, 'number');
  }
});

console.log(`\n${checks} проверок пройдено`);
