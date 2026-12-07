'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

const DEFAULT_TIMEOUT_MS = 120000;

class InsightsError extends Error {
  constructor(message, detail, code) {
    super(message);
    this.name = 'InsightsError';
    this.detail = detail || '';
    this.code = code || 'INSIGHTS_ERROR';
  }
}

let state = { extensionPath: '', globalStorageDir: '', log: () => {} };
let cachedResolution;

function configure(options) {
  state = { ...state, ...options };
  cachedResolution = undefined;
}

function settings() {
  return vscode.workspace.getConfiguration('copilotInsights');
}

function log(message) {
  state.log(String(message));
}

function workspaceRoots() {
  const folders = vscode.workspace.workspaceFolders || [];
  return folders
    .map((folder) => (folder && folder.uri ? folder.uri.fsPath : undefined))
    .filter(Boolean);
}

function looksLikeDaemon(dir) {
  return Boolean(dir) && fs.existsSync(path.join(dir, 'insights', 'cli.py'));
}

/**
 * Ordered candidate list; the first one containing insights/cli.py wins.
 * Workspace folders come before the bundled copy so a checkout keeps using
 * its own daemon and index.
 */
function daemonCandidates() {
  const candidates = [];
  const configured = settings().get('daemonPath');
  if (configured) {
    candidates.push({ dir: configured, source: 'copilotInsights.daemonPath' });
  }
  if (process.env.INSIGHTS_DAEMON) {
    candidates.push({ dir: process.env.INSIGHTS_DAEMON, source: 'переменная INSIGHTS_DAEMON' });
  }
  for (const root of workspaceRoots()) {
    candidates.push({ dir: path.join(root, 'daemon'), source: `проект ${root}` });
    candidates.push({ dir: root, source: `проект ${root}` });
  }
  if (state.extensionPath) {
    candidates.push({ dir: path.join(state.extensionPath, 'daemon'), source: 'встроен в расширение' });
    let dir = state.extensionPath;
    for (let depth = 0; depth < 6; depth += 1) {
      const parent = path.dirname(dir);
      if (!parent || parent === dir) {
        break;
      }
      dir = parent;
      candidates.push({ dir: path.join(dir, 'daemon'), source: 'рядом с расширением' });
    }
  }
  return candidates;
}

function resolveDaemon() {
  if (cachedResolution !== undefined) {
    return cachedResolution;
  }
  const candidates = daemonCandidates();
  const found = candidates.find((candidate) => looksLikeDaemon(candidate.dir));
  cachedResolution = found ? { dir: found.dir, source: found.source } : null;
  if (cachedResolution) {
    log(`daemon: ${cachedResolution.dir} (${cachedResolution.source})`);
  }
  return cachedResolution;
}

function resolveDaemonDir() {
  const found = resolveDaemon();
  return found ? found.dir : null;
}

function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function resolveDbPath() {
  const configured = settings().get('dbPath');
  if (configured) {
    return configured;
  }
  const daemon = resolveDaemon();
  if (daemon) {
    const repoRoot = path.dirname(daemon.dir);
    if (workspaceRoots().some((root) => root === repoRoot || isInside(repoRoot, root))) {
      return path.join(repoRoot, 'data', 'insights.db');
    }
  }
  if (state.globalStorageDir) {
    return path.join(state.globalStorageDir, 'insights.db');
  }
  return daemon ? path.join(path.dirname(daemon.dir), 'data', 'insights.db') : '';
}

function resolvePricesPath() {
  const configured = settings().get('pricesPath');
  if (configured) {
    return configured;
  }
  if (process.env.INSIGHTS_PRICES) {
    return process.env.INSIGHTS_PRICES;
  }
  const daemon = resolveDaemon();
  if (daemon) {
    const candidate = path.join(path.dirname(daemon.dir), 'prices.toml');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  if (state.globalStorageDir) {
    const candidate = path.join(state.globalStorageDir, 'prices.toml');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return '';
}

function describe() {
  const daemon = resolveDaemon();
  return {
    python: settings().get('pythonPath') || 'python',
    daemonDir: daemon ? daemon.dir : '',
    daemonSource: daemon ? daemon.source : '',
    candidates: daemonCandidates(),
    dbPath: resolveDbPath(),
    pricesPath: resolvePricesPath() || '(по умолчанию)',
    globalStorage: state.globalStorageDir,
    workspaceRoots: workspaceRoots(),
  };
}

function buildArgs(args) {
  const result = ['-m', 'insights', ...args];
  const dbPath = resolveDbPath();
  if (dbPath) {
    result.push('--db', dbPath);
  }
  const pricesPath = resolvePricesPath();
  if (pricesPath) {
    result.push('--prices', pricesPath);
  }
  result.push('--json');
  return result;
}

function missingDaemonError() {
  const checked = daemonCandidates()
    .map((candidate) => `  • ${candidate.dir} (${candidate.source})`)
    .join('\n');
  return new InsightsError(
    'Не найден каталог daemon с insights/cli.py.',
    `Проверены пути:\n${checked || '  (нет кандидатов)'}\n\n` +
      'Укажите путь в настройке copilotInsights.daemonPath или переустановите расширение.',
    'DAEMON_NOT_FOUND'
  );
}

function run(args, options = {}) {
  const daemon = resolveDaemon();
  if (!daemon) {
    return Promise.reject(missingDaemonError());
  }

  const python = settings().get('pythonPath') || 'python';
  const spawnArgs = buildArgs(args);
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const started = Date.now();

  log(`$ ${python} ${spawnArgs.join(' ')}`);

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(python, spawnArgs, { cwd: daemon.dir, windowsHide: true, env });
    } catch (error) {
      reject(
        new InsightsError(`Не удалось запустить «${python}».`, String(error), 'PYTHON_NOT_FOUND')
      );
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const settle = (fn, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      settle(
        reject,
        new InsightsError(
          `insights ${args[0] || ''} не ответил за ${Math.round(timeoutMs / 1000)} с.`,
          stderr,
          'TIMEOUT'
        )
      );
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (error) => {
      settle(
        reject,
        new InsightsError(
          `Не удалось запустить «${python}». Проверьте copilotInsights.pythonPath.`,
          String(error),
          'PYTHON_NOT_FOUND'
        )
      );
    });

    child.on('close', (code) => {
      const elapsedMs = Date.now() - started;
      if (code !== 0) {
        const tail = (stderr || stdout).trim().split('\n').slice(-8).join('\n');
        settle(
          reject,
          new InsightsError(
            `insights ${args[0] || ''} завершился с кодом ${code}.`,
            tail,
            'CLI_FAILED'
          )
        );
        return;
      }
      if (options.raw) {
        settle(resolve, { data: null, text: stdout, stderr, elapsedMs });
        return;
      }
      try {
        settle(resolve, { data: JSON.parse(stdout), stderr, elapsedMs });
      } catch (error) {
        settle(
          reject,
          new InsightsError(
            `insights ${args[0] || ''} вернул не JSON.`,
            `${String(error)}\n${stdout.slice(0, 400)}`,
            'BAD_OUTPUT'
          )
        );
      }
    });
  });
}

function pythonVersion() {
  const python = settings().get('pythonPath') || 'python';
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(python, ['--version'], { windowsHide: true });
    } catch (error) {
      resolve(`не запускается: ${error}`);
      return;
    }
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      out += chunk;
    });
    child.on('error', (error) => resolve(`не запускается: ${error.message}`));
    child.on('close', () => resolve(out.trim() || 'версия не определена'));
  });
}

module.exports = {
  InsightsError,
  configure,
  daemonCandidates,
  describe,
  log,
  pythonVersion,
  resolveDaemon,
  resolveDaemonDir,
  resolveDbPath,
  resolvePricesPath,
  run,
};
