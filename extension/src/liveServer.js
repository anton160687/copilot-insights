'use strict';

/**
 * Dependency-free HTTP + SSE server for the live feed.
 *
 * Endpoints
 *   GET /            diagnostic page (the game hooks into the same stream)
 *   GET /events      text/event-stream: hello, snapshot, patch, ping
 *   GET /api/world   full snapshot as JSON
 *   GET /api/health  liveness, no private data, never requires a token
 *
 * No `vscode` dependency: tested by scripts/live-test.js with plain node.
 */
const http = require('node:http');
const { renderPage } = require('./livePage');

const HEARTBEAT_MS = 15000;

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'x-insights-token, content-type',
  };
}

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...corsHeaders(),
  });
  res.end(body);
}

function sendEvent(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function createLiveServer(options) {
  const {
    getSnapshot,
    getHealth,
    authorize = () => true,
    log = () => {},
    version = '',
  } = options;

  const startedAt = Date.now();
  const clients = new Set();
  const sockets = new Set();
  let heartbeat = null;

  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      writeJson(res, 400, { error: 'bad request' });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writeJson(res, 405, { error: 'method not allowed' });
      return;
    }

    if (url.pathname === '/api/health') {
      writeJson(res, 200, {
        ...getHealth(),
        uptimeMs: Date.now() - startedAt,
        clients: clients.size,
      });
      return;
    }

    if (!authorize(req, url)) {
      writeJson(res, 401, {
        error: 'unauthorized',
        hint: 'добавьте ?token=… — точный адрес копирует команда «Insights: Скопировать адрес потока»',
      });
      return;
    }

    if (url.pathname === '/events') {
      openStream(req, res);
      return;
    }

    if (url.pathname === '/api/world') {
      writeJson(res, 200, getSnapshot());
      return;
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      const health = getHealth();
      const html = renderPage({
        token: url.searchParams.get('token') || '',
        host: health.host,
        port: health.port,
        version,
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
        ...corsHeaders(),
      });
      res.end(html);
      return;
    }

    writeJson(res, 404, {
      error: 'not found',
      paths: ['/', '/events', '/api/world', '/api/health'],
    });
  });

  function openStream(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...corsHeaders(),
    });
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    res.write('retry: 2000\n\n');
    clients.add(res);
    const health = getHealth();
    sendEvent(res, 'hello', {
      protocol: 1,
      server: 'copilot-insights',
      version,
      now: new Date().toISOString(),
      thresholds: health.thresholds,
    });
    sendEvent(res, 'snapshot', getSnapshot());
    const drop = () => clients.delete(res);
    req.on('close', drop);
    req.on('error', drop);
    res.on('close', drop);
  }

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('error', (error) => log(`live: сервер: ${error.message}`));

  function listen(port, host) {
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const address = server.address();
        heartbeat = setInterval(() => {
          for (const client of clients) {
            if (!sendEvent(client, 'ping', { now: new Date().toISOString() })) {
              clients.delete(client);
            }
          }
        }, HEARTBEAT_MS);
        if (heartbeat.unref) {
          heartbeat.unref();
        }
        resolve(address);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  async function close() {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    for (const client of clients) {
      try {
        client.end();
      } catch {
        /* already closed */
      }
    }
    clients.clear();
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        /* already closed */
      }
    }
    sockets.clear();
    if (!server.listening) {
      return;
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  function broadcast(event, data) {
    for (const client of Array.from(clients)) {
      if (!sendEvent(client, event, data)) {
        clients.delete(client);
      }
    }
  }

  return {
    server,
    listen,
    close,
    broadcast,
    clientCount: () => clients.size,
  };
}

module.exports = { createLiveServer };
