// The local web server: the UI (public/), a JSON API under /api, media files from
// MEDIA_DIR under /media/, and the TikTok OAuth callback.
//
// Security: binds 127.0.0.1 by default; every request's Host header must be
// 127.0.0.1:<port>, localhost:<port> or listed in ALLOWED_HOSTS (stops DNS
// rebinding); a cross-site Origin is refused on anything but GET/HEAD; every /api
// request needs the x-ui-token header (compared in constant time); bodies are
// capped at 1 MB; no token is ever sent to the browser except the UI token itself.

import { createServer as createHttpServer } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { facebookEnabled, instagramEnabled, normalizeTimeZone, secretsOf, validTimeZone } from './config.js';
import { safeEqual } from './crypto.js';
import { metaCheck } from './meta.js';
import { ValidationError, hasStarted, publicPost, validatePost } from './posts.js';
import { nextFreeSlot, normalizeSlots, validSlot, wallClock } from './slots.js';
import { TikTokError, codeFromInput, connectLink, exchangeCode, takeState, tiktokCheck, tiktokConfigured } from './tiktok.js';
import { START_WITHIN_MS } from './publisher.js';
import { NETWORKS, SAFE_MEDIA_NAME, clip, record, scrub } from './util.js';

const BODY_LIMIT = 1024 * 1024;
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

const CSP = "default-src 'self'; img-src 'self' https: data:; media-src 'self' https:; frame-ancestors 'none'";
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";
const BASE_HEADERS = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const escapeHtml = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const PLACEHOLDER_INDEX = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="ui-token" content="__UI_TOKEN__"><title>social-autopost</title></head><body><h1>social-autopost</h1><p>The web UI files (public/index.html) are missing. The API is running under /api.</p></body></html>`;

const FORWARD_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'x-forwarded-host'];

/** A loopback socket address (IPv4, IPv6, or IPv4-mapped IPv6). */
export function isLoopbackAddress(addr) {
  if (typeof addr !== 'string') return false;
  const a = addr.toLowerCase().replace(/^::ffff:/, '');
  return a === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

/**
 * Is this request from this machine and not relayed by a proxy or tunnel? Only such
 * requests get the UI token and the API. A proxy on the same machine connects from
 * loopback too, so any forwarding header marks the request as not local.
 */
export function isLocalRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  return !FORWARD_HEADERS.some(h => req.headers[h] !== undefined);
}

/**
 * The server for the UI, the API, media and the TikTok callback.
 * With publicOnly: true it serves ONLY /media/ and /tiktok/callback (the listener
 * to expose through a tunnel or proxy, see PUBLIC_PORT).
 * @param {{ config: object, store: object, scheduler?: object, fetch?: typeof fetch, now?: () => number,
 *           publicDir?: string, log?: Console, publicOnly?: boolean }} ctx
 * @returns {import('node:http').Server}
 */
export function createServer(ctx) {
  const { config, store, scheduler, fetch = globalThis.fetch, now = Date.now, log = console, publicOnly = false } = ctx;
  const publicDir = resolve(ctx.publicDir ?? PUBLIC_DIR);
  const secrets = secretsOf(config);
  let metaCache = null; // the last metaCheck() answer (names and ids only)
  let metaChecking = null;

  const server = createHttpServer((req, res) => {
    handle(req, res).catch(e => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log.error?.(`[server] ${clip(scrub(e?.stack ?? e?.message ?? e, [...secrets, ...(store.knownSecrets?.() ?? [])]), 500)}`);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Internal error.' : e.message });
      else res.end();
    });
  });

  const port = () => server.address()?.port ?? config.port;
  const allowedHosts = () => {
    const p = port();
    return new Set([`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`, ...config.allowedHosts]);
  };
  const loopbackHost = host => {
    const p = port();
    return typeof host === 'string' && [`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`].includes(host.toLowerCase());
  };
  const hostAllowed = host => {
    if (typeof host !== 'string' || !host) return false;
    const h = host.toLowerCase();
    const set = allowedHosts();
    if (set.has(h)) return true;
    // An ALLOWED_HOSTS entry without a port (a tunnel on 443) matches that host on any port.
    const bare = h.replace(/:\d+$/, '');
    return config.allowedHosts.some(a => !a.includes(':') && a === bare);
  };

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { ...BASE_HEADERS, ...headers });
    res.end(body);
  }
  function sendJson(res, status, value) {
    send(res, status, JSON.stringify(value), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  }
  function sendPage(res, status, title, text) {
    const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><body style="font-family:system-ui,sans-serif;max-width:34em;margin:3em auto;padding:0 1em;line-height:1.5"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body></html>`;
    send(res, status, html, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': PAGE_CSP });
  }

  async function readBody(req) {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > BODY_LIMIT) throw new HttpError(413, 'Body too large (limit 1 MB).');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_LIMIT) throw new HttpError(413, 'Body too large (limit 1 MB).');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text.trim()) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(400, 'The body is not valid JSON.');
    }
  }

  async function handle(req, res) {
    if (publicOnly) return handlePublic(req, res);
    if (!hostAllowed(req.headers.host)) return send(res, 403, 'Forbidden host.', { 'content-type': 'text/plain; charset=utf-8' });
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin !== undefined) {
        let ok = false;
        try {
          const u = new URL(origin);
          ok = (u.protocol === 'http:' || u.protocol === 'https:') && hostAllowed(u.host);
        } catch {
          ok = false;
        }
        if (!ok) return sendJson(res, 403, { error: 'Cross-site request refused.' });
      }
    }
    const url = new URL(req.url ?? '/', 'http://local');
    const path = url.pathname;

    if (path === '/api' || path.startsWith('/api/')) {
      if (!isLocalRequest(req)) return sendJson(res, 403, { error: 'The API answers only on this machine (not through a proxy or tunnel).' });
      if (!safeEqual(String(req.headers['x-ui-token'] ?? ''), config.uiToken)) return sendJson(res, 401, { error: 'Missing or wrong x-ui-token.' });
      return api(req, res, method, path, url);
    }
    if (path === '/tiktok/callback' || path === '/tiktok/callback/') {
      if (method !== 'GET') return send(res, 405, 'Method not allowed.', { allow: 'GET' });
      return tiktokCallback(res, url);
    }
    if (path.startsWith('/media/')) {
      if (method !== 'GET' && method !== 'HEAD') return send(res, 405, 'Method not allowed.', { allow: 'GET, HEAD' });
      return serveMedia(req, res, method, path);
    }
    if (method !== 'GET' && method !== 'HEAD') return send(res, 405, 'Method not allowed.', { allow: 'GET, HEAD' });
    return serveStatic(req, res, method, path);
  }

  // The public listener: media files and the TikTok callback, nothing else.
  async function handlePublic(req, res) {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://local');
    const path = url.pathname;
    if (path === '/tiktok/callback' || path === '/tiktok/callback/') {
      if (method !== 'GET') return send(res, 405, 'Method not allowed.', { allow: 'GET' });
      return tiktokCallback(res, url);
    }
    if (path.startsWith('/media/')) {
      if (method !== 'GET' && method !== 'HEAD') return send(res, 405, 'Method not allowed.', { allow: 'GET, HEAD' });
      return serveMedia(req, res, method, path);
    }
    return send(res, 404, 'Not found.', { 'content-type': 'text/plain; charset=utf-8' });
  }

  // ---- static UI

  function serveStatic(req, res, method, path) {
    if (path === '/' || path === '/index.html') {
      const file = join(publicDir, 'index.html');
      const html = existsSync(file) ? readFileSync(file, 'utf8') : PLACEHOLDER_INDEX;
      // The token goes only into a page asked for on this machine, directly (not via a
      // proxy or tunnel) and on a loopback Host: nobody else must ever get it.
      const token = isLocalRequest(req) && loopbackHost(req.headers.host) ? escapeHtml(config.uiToken) : '';
      const body = html.split('__UI_TOKEN__').join(token);
      return send(res, 200, method === 'HEAD' ? undefined : body, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    }
    let rel;
    try {
      rel = decodeURIComponent(path);
    } catch {
      return send(res, 400, 'Bad path.');
    }
    if (rel.includes('\0') || rel.split('/').some(seg => seg.startsWith('.'))) return send(res, 404, 'Not found.');
    const file = resolve(publicDir, `.${rel}`);
    if (!file.startsWith(publicDir.endsWith(sep) ? publicDir : publicDir + sep)) return send(res, 404, 'Not found.');
    let st;
    try {
      st = statSync(file);
    } catch {
      return send(res, 404, 'Not found.');
    }
    if (!st.isFile()) return send(res, 404, 'Not found.');
    const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { ...BASE_HEADERS, 'content-type': type, 'content-length': st.size, 'cache-control': 'no-cache' });
    if (method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  }

  // ---- media files (GET /media/<name>, with Range)

  function serveMedia(req, res, method, path) {
    let name;
    try {
      name = decodeURIComponent(path.slice('/media/'.length));
    } catch {
      return send(res, 404, 'Not found.');
    }
    if (!SAFE_MEDIA_NAME.test(name)) return send(res, 404, 'Not found.');
    const file = join(config.mediaDir, name);
    let st;
    try {
      st = statSync(file);
    } catch {
      return send(res, 404, 'Not found.');
    }
    if (!st.isFile()) return send(res, 404, 'Not found.');
    const type = TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';
    const headers = { ...BASE_HEADERS, 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=3600', 'last-modified': st.mtime.toUTCString() };
    const size = st.size;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      let start;
      let end;
      if (m && (m[1] || m[2])) {
        if (m[1]) {
          start = Number(m[1]);
          end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        } else {
          const n = Number(m[2]);
          start = Math.max(0, size - n);
          end = size - 1;
          if (n === 0) start = size; // "-0": nothing
        }
      }
      if (start === undefined || start > end || start >= size) {
        res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
      if (method === 'HEAD') return res.end();
      return createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'content-length': size });
    if (method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  }

  // ---- TikTok callback (no UI token: the signed state proves the link came from here)

  async function tiktokCallback(res, url) {
    if (!tiktokConfigured(config)) return sendPage(res, 404, 'Not set up', 'TikTok is not set up on this server (TIKTOK_APP_ID, TIKTOK_APP_SECRET).');
    const q = url.searchParams;
    if (!takeState(config, store, q.get('state'), now())) {
      return sendPage(res, 400, 'This link has expired', 'This connect link has expired or was already used. Get a new TikTok connect link (each works once, for 24 hours) and open it again.');
    }
    if (q.get('error')) return sendPage(res, 400, 'Not connected', `TikTok said: ${clip(q.get('error_description') || q.get('error'), 200)}`);
    const code = q.get('auth_code') || q.get('code');
    if (!code || code.length > 2000) return sendPage(res, 400, 'Not connected', 'TikTok sent no authorization code. Open the connect link again and approve.');
    try {
      const r = await exchangeCode({ config, store, fetch }, code, now());
      return sendPage(res, 200, 'TikTok is connected', `This app can now post to ${r.username ? `@${r.username}` : 'the TikTok account'}. You can close this page.`);
    } catch (e) {
      const msg = e instanceof TikTokError ? e.message : 'Something went wrong.';
      return sendPage(res, 502, 'Not connected', `${scrub(msg, [...secrets, code])} Open the connect link again.`);
    }
  }

  // ---- the JSON API

  function refreshMetaCheck() {
    if (!config.meta.accessToken) return Promise.resolve(null);
    metaChecking ??= metaCheck({ config, fetch })
      .then(r => (metaCache = r))
      .catch(() => null)
      .finally(() => { metaChecking = null; });
    return metaChecking;
  }

  async function statusBody() {
    const settings = await store.getSettings();
    const tiktok = await tiktokCheck({ config, store, fetch }, { now: now() });
    if (config.meta.accessToken && !metaCache) refreshMetaCheck(); // in the background
    const pages = metaCache?.pages ?? [];
    const page = pages.find(p => String(p.id) === config.meta.pageId) ?? null;
    const igUser = pages.map(p => p.instagram).find(i => i && String(i.id) === config.meta.igId)?.username;
    const metaOk = !metaCache?.error;
    const ig = { enabled: instagramEnabled(config), ready: instagramEnabled(config) && metaOk };
    if (igUser) ig.account = `@${igUser}`;
    const fb = { enabled: facebookEnabled(config), ready: facebookEnabled(config) && metaOk };
    if (page?.name) fb.account = page.name;
    const tt = { enabled: tiktok.setUp, connected: tiktok.connected };
    if (tiktok.username) tt.username = tiktok.username;
    if (tiktok.connectedUntil) tt.connectedUntil = tiktok.connectedUntil;
    // The label defaults new posts start from (TIKTOK_AI_GENERATED, ...).
    const { aiGenerated, brandOrganic, brandedContent, privacyLevel } = config.tiktok;
    tt.defaults = { aiGenerated, brandOrganic, brandedContent, privacyLevel };
    // The server's own wall clock in the posting zone ("HH:MM"). Node's zone data can lag a
    // region's latest clock rules; the UI shows this so the user can compare with their clock.
    const wall = wallClock(now(), settings.timezone);
    return {
      version: VERSION,
      timezone: settings.timezone,
      now: new Date(now()).toISOString(),
      clock: `${String(wall.hour).padStart(2, '0')}:${String(wall.minute).padStart(2, '0')}`,
      networks: { instagram: ig, facebook: fb, tiktok: tt },
      scheduler: scheduler ? scheduler.status() : { tickSeconds: config.tickSeconds, lastRun: null, lastResult: null, running: false },
      publicMediaBase: config.publicMediaBaseUrl || null,
    };
  }

  const byTime = (a, b) => (Date.parse(a.at) || Infinity) - (Date.parse(b.at) || Infinity);

  async function getPostOr404(id) {
    const post = await store.getPost(id);
    if (!post) throw new HttpError(404, 'No such post.');
    return post;
  }

  async function api(req, res, method, path, url) {
    const ok = value => sendJson(res, 200, value);
    const parts = path.split('/').filter(Boolean).slice(1); // after "api"
    const [a, b, c] = parts;

    if (a === 'status' && !b && method === 'GET') return ok(await statusBody());

    if (a === 'posts' && !b) {
      if (method === 'GET') {
        const from = url.searchParams.get('from');
        const to = url.searchParams.get('to');
        const statuses = (url.searchParams.get('status') || '').split(',').map(s => s.trim()).filter(Boolean);
        const fromMs = from ? Date.parse(from) : -Infinity;
        const toMs = to ? Date.parse(to) : Infinity;
        if ((from && !Number.isFinite(fromMs)) || (to && !Number.isFinite(toMs))) throw new HttpError(400, '"from" and "to" must be ISO date-times.');
        const posts = (await store.listPosts())
          .filter(p => !statuses.length || statuses.includes(p.status))
          .filter(p => {
            const t = Date.parse(p.at);
            if (!Number.isFinite(t)) return !from && !to;
            return t >= fromMs && t < toMs;
          })
          .sort(byTime)
          .map(publicPost);
        return ok({ posts });
      }
      if (method === 'POST') {
        const body = await readBody(req);
        const fields = validateOr400(body);
        if (!fields.at) {
          const settings = await store.getSettings();
          const at = nextFreeSlot({ slots: settings.slots, timezone: settings.timezone, posts: await store.listPosts(), now: now() });
          if (!at) throw new HttpError(400, 'No time given and no free slot: give "at", or set posting slots in Settings.');
          fields.at = at;
        }
        const post = await store.createPost({ ...stripUndefined(fields), state: {} });
        return sendJson(res, 201, { post: publicPost(post) });
      }
      throw new HttpError(405, 'Method not allowed.');
    }

    if (a === 'posts' && b && !c) {
      if (method === 'GET') return ok({ post: publicPost(await getPostOr404(b)) });
      if (method === 'PATCH') {
        const body = record(await readBody(req));
        if (!body) throw new HttpError(400, 'The body must be a JSON object.');
        const keys = Object.keys(body);
        // Checked and written in one step (store.updatePost), so a publisher save
        // that lands while the body was read is never overwritten.
        const saved = await store.updatePost(b, post => {
          if (hasStarted(post) || post.status === 'posted') {
            if (keys.length === 1 && body.status === 'paused') return pausedCopy(post);
            throw new HttpError(409, 'This post has started publishing; only pausing it is possible now.');
          }
          const editable = ['title', 'at', 'networks', 'format', 'media', 'cover', 'captions', 'tiktok', 'status'];
          const merged = { ...post };
          for (const k of keys) if (editable.includes(k)) merged[k] = body[k];
          if (!('status' in body) && !['draft', 'scheduled', 'paused'].includes(post.status)) merged.status = 'draft';
          const fields = validateOr400(merged);
          if (!fields.at) fields.at = post.at ?? null;
          // Nothing has started, so any old errors or try counts are dropped with the edit.
          const next = { ...post, ...fields, state: {} };
          delete next.note;
          if (!fields.tiktok) delete next.tiktok;
          return stripUndefined(next);
        });
        if (!saved) throw new HttpError(404, 'No such post.');
        return ok({ post: publicPost(saved) });
      }
      if (method === 'DELETE') {
        const gone = await store.deletePost(b, post => {
          if (hasStarted(post)) throw new HttpError(409, 'This post has started publishing (or is out), so it can\'t be deleted.');
        });
        if (!gone) throw new HttpError(404, 'No such post.');
        return ok({ ok: true, id: b });
      }
      throw new HttpError(405, 'Method not allowed.');
    }

    if (a === 'posts' && b && c && method === 'POST') {
      const body = record(await readBody(req)) ?? {};
      let change;
      if (c === 'schedule') {
        change = post => {
          if (!['draft', 'paused'].includes(post.status)) throw new HttpError(409, `A ${post.status} post can't be scheduled.`);
          if (!Number.isFinite(Date.parse(post.at))) throw new HttpError(409, 'Give the post a time first.');
          if (!hasStarted(post) && Date.parse(post.at) < now() - START_WITHIN_MS) {
            throw new HttpError(409, 'Its time is more than 60 minutes ago; set a new time first.');
          }
          return { ...post, status: 'scheduled' };
        };
      } else if (c === 'pause') {
        change = pausedCopy;
      } else if (c === 'retry') {
        change = post => retryPost(post, { repost: body.repost === true, now: now() });
      } else {
        throw new HttpError(404, 'Not found.');
      }
      const saved = await store.updatePost(b, change);
      if (!saved) throw new HttpError(404, 'No such post.');
      return ok({ post: publicPost(saved) });
    }

    if (a === 'run' && !b && method === 'POST') {
      if (!scheduler) throw new HttpError(503, 'No scheduler.');
      return ok(await scheduler.runOnce());
    }

    if (a === 'settings' && !b) {
      if (method === 'GET') return ok(await store.getSettings());
      if (method === 'PUT') {
        const body = record(await readBody(req));
        if (!body) throw new HttpError(400, 'The body must be a JSON object.');
        const next = {};
        if ('timezone' in body) {
          const zone = normalizeTimeZone(body.timezone);
          if (!validTimeZone(zone)) throw new HttpError(400, 'timezone must be an IANA zone such as Europe/Berlin, or a fixed offset such as UTC-7.');
          next.timezone = zone;
        }
        if ('slots' in body) {
          if (!Array.isArray(body.slots) || body.slots.some(s => !validSlot(s))) throw new HttpError(400, 'slots must be a list of "HH:MM" times (24-hour).');
          next.slots = normalizeSlots(body.slots);
        }
        return ok(await store.putSettings(next));
      }
      throw new HttpError(405, 'Method not allowed.');
    }

    if (a === 'tiktok' && b === 'link' && !c && method === 'GET') {
      const link = connectLink(config, store, now());
      if (!link) throw new HttpError(400, 'TikTok is not set up: TIKTOK_APP_ID, TIKTOK_APP_SECRET and TIKTOK_AUTH_URL (an https TikTok URL) are needed.');
      return ok({ link });
    }
    if (a === 'tiktok' && b === 'code' && !c && method === 'POST') {
      const body = await readBody(req);
      let code;
      try {
        code = codeFromInput(body, config, store, now());
      } catch (e) {
        throw new HttpError(400, e.message);
      }
      try {
        return ok(await exchangeCode({ config, store, fetch }, code, now()));
      } catch (e) {
        throw new HttpError(502, e instanceof TikTokError ? scrub(e.message, [...secrets, code]) : 'Could not connect TikTok.');
      }
    }

    if (a === 'check' && !b && method === 'GET') {
      const [meta, tiktok] = await Promise.all([
        config.meta.accessToken ? refreshMetaCheck() : metaCheck({ config, fetch }),
        tiktokCheck({ config, store, fetch }, { now: now() }),
      ]);
      return ok({ meta: meta ?? { configured: true, error: 'Meta check failed.' }, tiktok });
    }

    throw new HttpError(404, 'Not found.');
  }

  function pausedCopy(post) {
    if (!['scheduled', 'publishing'].includes(post.status)) throw new HttpError(409, `A ${post.status} post can't be paused.`);
    return { ...post, status: 'paused' };
  }

  function validateOr400(body) {
    try {
      return validatePost(body);
    } catch (e) {
      if (e instanceof ValidationError) throw new HttpError(400, e.message);
      throw e;
    }
  }

  return server;
}

const stripUndefined = o => JSON.parse(JSON.stringify(o));

/**
 * failed -> scheduled: clears only `error` and `tries` of the failed networks (ids
 * are kept so nothing is posted twice). With repost, also clears the "no answer"
 * marker (`publishing`) of those networks: use it only after checking the network
 * and finding the post is not there. The time moves to now when more than 60 min ago.
 */
export function retryPost(post, { repost = false, now = Date.now() } = {}) {
  if (post.status !== 'failed') throw new HttpError(409, `Only a failed post can be retried (this one is ${post.status}).`);
  const state = { ...(post.state ?? {}) };
  for (const n of NETWORKS) {
    const s = state[n];
    if (!s?.error) continue;
    const next = { ...s };
    delete next.error;
    delete next.tries;
    if (repost) {
      delete next.publishing;
      delete next.completeAt;
    }
    state[n] = next;
  }
  const at = Date.parse(post.at);
  const next = { ...post, state, status: 'scheduled' };
  delete next.note;
  if (!Number.isFinite(at) || at < now - START_WITHIN_MS) next.at = new Date(now).toISOString();
  return next;
}

export { HttpError };
