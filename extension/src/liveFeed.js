'use strict';

/**
 * Live feed: publishes the world model to local clients over SSE so the game can
 * show every chat as an agent and every feature as an object in real time.
 *
 * Index data (objects, tokens, pending approvals) comes from the daemon
 * (`insights world`); activity comes from `events.jsonl` mtimes and tails, so
 * working / standing / sleeping changes within the scan interval.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const daemon = require('./daemon');
const model = require('./liveModel');
const { createLiveServer } = require('./liveServer');

const VERSION = require('../package.json').version;
const PORT_ATTEMPTS = 10;

let feed = null;

function settings() {
  return vscode.workspace.getConfiguration('copilotInsights');
}

function number(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}

function readConfig(get = (key, fallback) => settings().get(key, fallback)) {
  return {
    host: String(get('liveFeedHost', '127.0.0.1') || '127.0.0.1'),
    port: Math.round(number(get('liveFeedPort', 4790), 4790, 1024, 65535)),
    token: String(get('liveFeedToken', '') || ''),
    requireToken: get('liveFeedRequireToken', true) !== false,
    scanSeconds: number(get('liveFeedScanSeconds', 2), 2, 1, 60),
    refreshSeconds: number(get('liveFeedRefreshSeconds', 30), 30, 5, 3600),
    syncSeconds: number(get('liveFeedSyncSeconds', 0), 0, 0, 3600),
    activeSeconds: number(get('liveActiveSeconds', 120), 120, 10, 86400),
    recentSeconds: number(get('liveRecentSeconds', 3600), 3600, 60, 2592000),
    copilotHome: String(get('copilotHome', '') || ''),
  };
}

function resolveStateDir(copilotHome) {
  if (process.env.INSIGHTS_SESSION_STATE) {
    return process.env.INSIGHTS_SESSION_STATE;
  }
  const home =
    copilotHome || process.env.INSIGHTS_COPILOT_HOME || path.join(os.homedir(), '.copilot');
  return path.join(home, 'session-state');
}

function emptyLive() {
  return { agents: 0, working: 0, blocked: 0, standing: 0, sleeping: 0 };
}

class LiveFeed {
  constructor(log) {
    this.log = log;
    this.server = null;
    this.world = null;
    this.runtime = new Map();
    this.objectLive = new Map();
    this.counts = { working: 0, blocked: 0, standing: 0, sleeping: 0 };
    this.revision = 0;
    this.cache = new Map();
    this.timers = [];
    this.bound = { host: '', port: 0 };
    this.stateDir = '';
    this.token = '';
    this.fingerprint = '';
    this.starting = null;
    this.refreshing = false;
    this.scanning = null;
    this.dirty = new Set();
    this.watcher = null;
    this.watchOffline = false;
    this.ticksSinceFullScan = 0;
  }

  isRunning() {
    return Boolean(this.server);
  }

  async start() {
    if (this.server) {
      return this.info();
    }
    if (this.starting) {
      return this.starting;
    }
    this.starting = this.launch();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async launch() {
    const cfg = readConfig();
    this.token = cfg.token || (await this.ensureToken());
    this.stateDir = resolveStateDir(cfg.copilotHome);
    this.world = await this.loadWorld();
    this.fingerprint = this.worldFingerprint(this.world);
    this.runtime = new Map();
    this.recomputeRuntime(cfg, new Map());

    const server = createLiveServer({
      version: VERSION,
      log: this.log,
      getSnapshot: () => this.snapshot(),
      getHealth: () => this.health(),
      authorize: (req, url) => this.authorize(req, url),
    });
    const bound = await this.listen(server, cfg);
    this.server = server;
    this.bound = bound;
    this.revision = Math.max(1, this.revision);
    this.startWatcher();
    this.schedule(cfg);
    this.safeScan();

    const urls = this.urls();
    this.log(
      `live: слушаю ${urls.base}/events · агентов ${this.world.agents.length}, ` +
        `объектов ${this.world.objects.length}, районов ${this.world.districts.length}`
    );
    return this.info();
  }

  startWatcher() {
    try {
      this.watcher = fs.watch(this.stateDir, { recursive: true }, (eventType, filename) => {
        const id = String(filename || '').split(/[\\/]/)[0];
        if (id && !id.startsWith('.')) {
          this.dirty.add(id);
        }
      });
      this.watcher.on('error', (error) => {
        this.watchOffline = true;
        this.log(`live: watch недоступен (${error.message}), работаю полным сканом`);
      });
    } catch (error) {
      this.watchOffline = true;
      this.log(`live: watch недоступен (${error.message}), работаю полным сканом`);
    }
  }

  stopWatcher() {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* already closed */
      }
      this.watcher = null;
    }
    this.dirty.clear();
  }

  async stop() {
    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers = [];
    this.stopWatcher();
    if (this.server) {
      await this.server.close();
    }
    this.server = null;
    this.world = null;
    this.runtime = new Map();
    this.objectLive = new Map();
    this.counts = { working: 0, blocked: 0, standing: 0, sleeping: 0 };
    this.cache.clear();
    this.bound = { host: '', port: 0 };
    this.fingerprint = '';
    this.scanning = null;
    this.watchOffline = false;
    this.ticksSinceFullScan = 0;
    this.log('live: остановлена');
  }

  info() {
    const urls = this.urls();
    return {
      host: this.bound.host,
      port: this.bound.port,
      agents: this.world ? this.world.agents.length : 0,
      objects: this.world ? this.world.objects.length : 0,
      districts: this.world ? this.world.districts.length : 0,
      urls,
    };
  }

  publicHost() {
    const host = this.bound.host;
    if (!host || host === '0.0.0.0' || host === '::' || host === '::1') {
      return '127.0.0.1';
    }
    return host;
  }

  baseUrl() {
    return `http://${this.publicHost()}:${this.bound.port}`;
  }

  urls() {
    const base = this.baseUrl();
    const token = encodeURIComponent(this.token);
    return {
      base,
      sse: `${base}/events?token=${token}`,
      world: `${base}/api/world?token=${token}`,
      health: `${base}/api/health`,
      page: `${base}/?token=${token}`,
    };
  }

  async openPage() {
    if (!this.server) {
      throw new Error('Живая лента не запущена. Выполните «Insights: Включить живую ленту».');
    }
    await vscode.env.openExternal(vscode.Uri.parse(this.urls().page));
  }

  async ensureToken() {
    const token = crypto.randomBytes(16).toString('hex');
    try {
      await settings().update('liveFeedToken', token, vscode.ConfigurationTarget.Global);
    } catch (error) {
      this.log(`live: токен не сохранён в настройках (${error.message}), действует до перезапуска`);
    }
    return token;
  }

  authorize(req, url) {
    const cfg = readConfig();
    if (!cfg.requireToken) {
      return true;
    }
    const header = req.headers ? req.headers['x-insights-token'] : '';
    const provided = url.searchParams.get('token') || header || '';
    return Boolean(provided) && provided === this.token;
  }

  async loadWorld() {
    const { data } = await daemon.run(['world'], { timeoutMs: 180000 });
    if (!data || !Array.isArray(data.agents) || !Array.isArray(data.objects)) {
      throw new Error(
        'Демон не вернул модель мира (команда world). Проверьте copilotInsights.daemonPath и версию daemon.'
      );
    }
    return data;
  }

  async listen(server, cfg) {
    let lastError;
    for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt += 1) {
      const port = Math.min(65535, cfg.port + attempt);
      try {
        const address = await server.listen(port, cfg.host);
        return { host: address.address, port: address.port };
      } catch (error) {
        lastError = error;
        if (error.code !== 'EADDRINUSE') {
          throw error;
        }
        this.log(`live: порт ${port} занят, пробую ${port + 1}`);
      }
    }
    throw new Error(
      `Не удалось занять порт ${cfg.port}–${cfg.port + PORT_ATTEMPTS - 1}. ` +
        `Укажите свободный в copilotInsights.liveFeedPort.` +
        (lastError ? ` (${lastError.message})` : '')
    );
  }

  schedule(cfg) {
    this.timers.push(
      setInterval(() => this.safeScan(), Math.max(1, cfg.scanSeconds) * 1000)
    );
    this.timers.push(
      setInterval(() => {
        this.refreshWorld(false).catch((error) =>
          this.log(`live: обновление мира: ${error.message}`)
        );
      }, Math.max(5, cfg.refreshSeconds) * 1000)
    );
    if (cfg.syncSeconds > 0) {
      this.timers.push(
        setInterval(() => {
          this.syncIndex().catch((error) => this.log(`live: sync: ${error.message}`));
        }, cfg.syncSeconds * 1000)
      );
    }
  }

  async syncIndex() {
    this.log('live: инкрементальный sync по расписанию');
    await daemon.run(['sync'], { timeoutMs: 600000 });
    await this.refreshWorld(true);
  }

  worldFingerprint(world) {
    const { generatedAt, ...content } = world;
    return crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
  }

  async refreshWorld(force) {
    if (!this.server || this.refreshing) {
      return;
    }
    this.refreshing = true;
    try {
      const world = await this.loadWorld();
      const fingerprint = this.worldFingerprint(world);
      if (!force && fingerprint === this.fingerprint) {
        return;
      }
      await this.safeScan();
      if (!this.server) {
        return;
      }
      this.fingerprint = fingerprint;
      this.world = world;
      this.recomputeRuntime(readConfig(), this.cache);
      this.revision += 1;
      this.server.broadcast('snapshot', this.snapshot());
      this.log(`live: мир обновлён (агентов ${world.agents.length})`);
    } finally {
      this.refreshing = false;
    }
  }

  recomputeRuntime(cfg, activities) {
    const previous = this.runtime;
    const { runtime, counts } = model.buildRuntime(this.world, activities, {
      activeSeconds: cfg.activeSeconds,
      recentSeconds: cfg.recentSeconds,
      previous,
    });
    this.runtime = runtime;
    this.counts = counts;
    this.objectLive = model.objectLive(this.world, runtime);
    return model.diffRuntime(previous, runtime);
  }

  safeScan() {
    if (!this.server || !this.world) {
      return Promise.resolve();
    }
    if (this.scanning) {
      return this.scanning;
    }
    const cfg = readConfig();
    let only = null;
    if (this.watcher && !this.watchOffline) {
      only = new Set(this.dirty);
      this.dirty.clear();
      this.ticksSinceFullScan += 1;
      if (this.ticksSinceFullScan >= 30) {
        // Страховка от пропущенных событий watch: полный проход раз в минуту.
        only = null;
        this.ticksSinceFullScan = 0;
      }
    }
    this.scanning = model
      .scanSessionsAsync(this.stateDir, this.cache, {
        // Логи, не менявшиеся дольше порога «стоит», не читаем: агент спит,
        // а время последней активности уже известно из индекса.
        freshMs: Math.max(cfg.activeSeconds, cfg.recentSeconds, 3600) * 1000,
        only,
      })
      .then((activities) => {
        if (!this.server || !this.world) {
          return;
        }
        this.applyScan(activities);
      })
      .catch((error) => this.log(`live: скан активности: ${error.message}`))
      .finally(() => {
        this.scanning = null;
      });
    return this.scanning;
  }

  applyScan(activities) {
    const cfg = readConfig();
    const changed = this.recomputeRuntime(cfg, activities);
    if (!changed.length || !this.server) {
      return;
    }
    this.revision += 1;
    this.server.broadcast('patch', {
      protocol: 1,
      revision: this.revision,
      generatedAt: new Date().toISOString(),
      counts: this.counts,
      agents: changed,
      objects: (this.world.objects || []).map((item) => ({
        id: item.id,
        live: this.objectLive.get(item.id) || emptyLive(),
      })),
    });
  }

  snapshot() {
    if (!this.world) {
      return {
        protocol: 1,
        revision: this.revision,
        generatedAt: new Date().toISOString(),
        counts: this.counts,
        districts: [],
        objects: [],
        agents: [],
        pending: [],
      };
    }
    const cfg = readConfig();
    return {
      protocol: 1,
      revision: this.revision,
      generatedAt: new Date().toISOString(),
      server: {
        name: 'copilot-insights',
        version: VERSION,
        host: this.publicHost(),
        port: this.bound.port,
        stateDir: this.stateDir,
      },
      thresholds: { activeSeconds: cfg.activeSeconds, recentSeconds: cfg.recentSeconds },
      index: this.world.index,
      counts: this.counts,
      districts: this.world.districts,
      objects: this.world.objects.map((item) => ({
        ...item,
        live: this.objectLive.get(item.id) || emptyLive(),
      })),
      agents: this.world.agents.map((agent) => ({
        ...agent,
        ...(this.runtime.get(agent.id) || {}),
      })),
      pending: this.world.pending,
    };
  }

  health() {
    const cfg = readConfig();
    return {
      ok: true,
      name: 'copilot-insights',
      version: VERSION,
      running: Boolean(this.server),
      host: this.publicHost(),
      port: this.bound.port,
      agents: this.world ? this.world.agents.length : 0,
      objects: this.world ? this.world.objects.length : 0,
      revision: this.revision,
      counts: this.counts,
      thresholds: { activeSeconds: cfg.activeSeconds, recentSeconds: cfg.recentSeconds },
    };
  }
}

function getLiveFeed(log) {
  if (!feed) {
    feed = new LiveFeed(log);
  }
  return feed;
}

function stopLiveFeed() {
  if (!feed) {
    return Promise.resolve();
  }
  return feed.stop();
}

module.exports = { LiveFeed, getLiveFeed, readConfig, resolveStateDir, stopLiveFeed };
