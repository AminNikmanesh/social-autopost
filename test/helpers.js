// Shared test helpers. No side effects at import time (node --test loads every
// file in test/ as a test file).

import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createStore } from '../src/store.js';

export const APP_SECRET = 'test-app-secret-0123456789abcdef';

export function tempDir(prefix = 'sap-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

/** A config from a plain env object (no .env file read). */
export function testConfig(env = {}) {
  return loadConfig({ env: { APP_SECRET, TIMEZONE: 'UTC', PAUSE_MS: '1', ...env }, envFile: false });
}

export function testStore(config, dir = tempDir()) {
  return createStore({ dataDir: dir, secret: config.appSecret, timezone: config.timezone });
}

/**
 * A mock HTTP server on 127.0.0.1:<random>. handler(call, req, res) returns
 * { status, json } | { status, body, headers } | 'drop' (destroy the socket: no answer).
 */
export async function mockServer(handler) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const u = new URL(req.url, 'http://mock');
    let body = {};
    const type = req.headers['content-type'] || '';
    if (raw && type.includes('application/json')) {
      try { body = JSON.parse(raw); } catch { body = {}; }
    } else if (raw && type.startsWith('multipart/form-data')) {
      body = Object.fromEntries([...raw.matchAll(/name="([^"]+)"(?:; filename="[^"]*")?\r\n(?:Content-Type: [^\r]*\r\n)?\r\n([^\r]*)/g)].map(m => [m[1], m[2]]));
    }
    const call = { method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body, headers: req.headers, raw };
    calls.push(call);
    let out;
    try {
      out = await handler(call, req, res);
    } catch (e) {
      out = { status: 500, json: { error: { message: String(e?.message ?? e) } } };
    }
    if (out === 'drop') {
      req.socket.destroy();
      return;
    }
    if (out?.json !== undefined) {
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.json));
    } else {
      res.writeHead(out?.status ?? 404, out?.headers ?? {});
      res.end(out?.body ?? '');
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    calls,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

export const minutes = (m, from = Date.now()) => new Date(from + m * 60_000).toISOString();

/** A post object as stored (bypasses API validation). */
export function makePost(fields) {
  return {
    title: 'Test post',
    status: 'scheduled',
    at: minutes(-1),
    networks: ['instagram'],
    format: 'post',
    media: [{ url: 'https://cdn.example.com/a.jpg', kind: 'image', alt: '' }],
    cover: null,
    captions: { instagram: 'A plain caption' },
    state: {},
    ...fields,
  };
}

export const noPause = () => Promise.resolve();
export const quietLog = { log() {}, error() {} };
