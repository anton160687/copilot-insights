'use strict';

/**
 * Minimal ntfy client (no dependencies).
 *
 * Publish:  POST {server}/{topic}  with JSON body {title, message, actions, ...}
 * Subscribe: GET  {server}/{topic}/json?poll=1&since={unix seconds}
 *
 * The transport is injectable so tests can run without network access.
 */
const https = require('node:https');
const { URL } = require('node:url');

const DEFAULT_SERVER = 'https://ntfy.sh';

function httpRequest(url, options = {}, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = https.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method: options.method || 'GET',
        headers: options.headers || {},
        timeout: options.timeout || 15000,
      },
      (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          data += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode, body: data }));
      }
    );
    request.on('timeout', () => request.destroy(new Error('ntfy: таймаут запроса')));
    request.on('error', reject);
    if (body) {
      request.write(body);
    }
    request.end();
  });
}

let transport = httpRequest;

function setTransport(fn) {
  transport = fn || httpRequest;
}

function serverOf(server) {
  return (server || DEFAULT_SERVER).replace(/\/+$/, '');
}

async function publish(server, topic, message) {
  if (!topic) {
    throw new Error('ntfy: не задан топик');
  }
  const payload = JSON.stringify({ topic, ...message });
  const result = await transport(`${serverOf(server)}/${encodeURIComponent(topic)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    },
  }, payload);
  if (result.status && result.status >= 300) {
    throw new Error(`ntfy publish ${result.status}: ${result.body.slice(0, 200)}`);
  }
  return result;
}

async function poll(server, topic, sinceSeconds) {
  if (!topic) {
    return [];
  }
  const url =
    `${serverOf(server)}/${encodeURIComponent(topic)}/json` +
    `?poll=1&since=${Math.max(0, Math.floor(sinceSeconds || 0))}`;
  const result = await transport(url, { method: 'GET' });
  if (result.status && result.status >= 300) {
    throw new Error(`ntfy poll ${result.status}: ${result.body.slice(0, 200)}`);
  }
  const messages = [];
  for (const line of String(result.body || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && parsed.event === 'message') {
        messages.push(parsed);
      }
    } catch {
      /* skip malformed line */
    }
  }
  return messages;
}

function actionButton(label, url, body, extra = {}) {
  return { action: 'http', label, url, method: 'POST', body, clear: true, ...extra };
}

module.exports = { DEFAULT_SERVER, actionButton, poll, publish, setTransport };
