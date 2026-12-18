// The HTTP server: security checks, the post rules, settings, media, TikTok code.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from '../src/server.js';
import { createScheduler } from '../src/scheduler.js';
import { makePost, minutes, mockServer, quietLog, removeDir, tempDir, testConfig, testStore } from './helpers.js';

const UI = 'ui-token-for-tests-abcdef';
const META_TOKEN = 'EAAservertesttoken-333';
const TT_SECRET = 'tt-secret-server-test';
let server;
let base;
let port;
let config;
let store;
let dir;
let mediaDir;
let publicDir;
let graph;
let tiktokApi;

before(async () => {
  dir = tempDir();
  mediaDir = join(dir, 'media');
  publicDir = join(dir, 'public');
  mkdirSync(mediaDir);
  mkdirSync(publicDir);
  writeFileSync(join(mediaDir, 'clip.mp4'), Buffer.from('0123456789abcdefghij'));
  writeFileSync(join(publicDir, 'index.html'), '<!doctype html><meta name="ui-token" content="__UI_TOKEN__"><p>UI</p>');
  writeFileSync(join(publicDir, 'app.js'), 'console.log(1)');
  graph = await mockServer(call => {
    if (call.path.endsWith('/me/accounts')) return { json: { data: [{ id: 'PAGE1', name: 'Example Page', instagram_business_account: { id: 'IG1', username: 'example_account' } }] } };
    if (call.path.endsWith('/PAGE1')) return { json: { id: 'PAGE1', access_token: 'EAApage-from-mock-444' } };
    if (call.path.endsWith('/content_publishing_limit')) return { json: { data: [{ quota_usage: 0 }] } };
    return { status: 400, json: { error: { message: `Bad token ${call.headers.authorization}`, code: 190 } } };
  });
  tiktokApi = await mockServer(call => {
    if (call.path.endsWith('/tt_user/oauth2/token/')) {
      if (call.body.auth_code !== 'good-code') return { json: { code: 40131, message: 'bad code', data: {} } };
      return { json: { code: 0, data: { access_token: 'act.server', refresh_token: 'rft.server', open_id: 'OPEN9', expires_in: 86400, refresh_token_expires_in: 31536000 } } };
    }
    if (call.path.endsWith('/business/get/')) return { json: { code: 0, data: { username: 'example_shop' } } };
    return { json: { code: 40000, message: 'no', data: {} } };
  });
  config = testConfig({
    UI_TOKEN: UI,
    DATA_DIR: join(dir, 'data'),
    MEDIA_DIR: mediaDir,
    ALLOWED_HOSTS: 'tunnel.example.com',
    META_ACCESS_TOKEN: META_TOKEN,
    META_PAGE_ID: 'PAGE1',
    META_IG_ID: 'IG1',
    META_GRAPH_URL: graph.url,
    TIKTOK_APP_ID: 'APPS',
    TIKTOK_APP_SECRET: TT_SECRET,
    TIKTOK_AUTH_URL: 'https://www.tiktok.com/v2/auth/authorize?client_key=APPS&redirect_uri=https%3A%2F%2Ftunnel.example.com%2Ftiktok%2Fcallback',
    TIKTOK_API_URL: tiktokApi.url,
  });
  store = testStore(config, config.dataDir);
  const scheduler = createScheduler({ config, store, log: quietLog });
  server = createServer({ config, store, scheduler, publicDir, log: quietLog });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});
after(async () => {
  await new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); });
  await graph.close();
  await tiktokApi.close();
  removeDir(dir);
});

/** A raw request (lets the test set Host and Origin). */
function raw(method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const api = (method, path, body, headers = {}) => raw(method, `/api${path}`, { body, headers: { 'x-ui-token': UI, ...headers } });
const newPost = (over = {}) => ({
  title: 'Weekend photo',
  at: minutes(120),
  networks: ['instagram', 'facebook'],
  media: [{ url: 'https://cdn.example.com/a.jpg' }],
  captions: { instagram: 'A slow walk to start the weekend.' },
  ...over,
});

test('security: ui token required, constant-time checked', async () => {
  assert.equal((await raw('GET', '/api/status')).status, 401);
  assert.equal((await raw('GET', '/api/status', { headers: { 'x-ui-token': 'wrong' } })).status, 401);
  const ok = await api('GET', '/status');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['x-content-type-options'], 'nosniff');
  assert.equal(ok.headers['referrer-policy'], 'no-referrer');
  assert.match(ok.headers['content-security-policy'], /frame-ancestors 'none'/);
});

test('security: Host allow-list and cross-site Origin', async () => {
  assert.equal((await raw('GET', '/', { headers: { host: 'evil.example.com' } })).status, 403);
  assert.equal((await api('GET', '/status', undefined, { host: `evil.example.com:${port}` })).status, 403);
  assert.equal((await api('GET', '/status', undefined, { host: `localhost:${port}` })).status, 200);
  assert.equal((await api('GET', '/status', undefined, { host: 'tunnel.example.com' })).status, 200);
  assert.equal((await api('POST', '/run', {}, { origin: 'https://evil.example.com' })).status, 403);
  assert.equal((await api('POST', '/run', {}, { origin: 'null' })).status, 403);
  assert.equal((await api('POST', '/run', {}, { origin: base })).status, 200);
});

test('index.html gets the UI token injected, no-store; static files only from public/', async () => {
  const r = await raw('GET', '/');
  assert.equal(r.status, 200);
  assert.ok(r.text.includes(`content="${UI}"`));
  assert.ok(!r.text.includes('__UI_TOKEN__'));
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal((await raw('GET', '/app.js')).status, 200);
  assert.equal((await raw('GET', '/../package.json')).status, 404);
  assert.equal((await raw('GET', '/%2e%2e/package.json')).status, 404);
  assert.equal((await raw('GET', '/missing.js')).status, 404);
});

test('body limit 1 MB', async () => {
  const big = JSON.stringify({ title: 'x'.repeat(1024 * 1024 + 10) });
  const r = await api('POST', '/posts', big);
  assert.equal(r.status, 413);
});

test('status shape, never a token', async () => {
  const r = await api('GET', '/status');
  const s = r.json;
  assert.equal(typeof s.version, 'string');
  assert.equal(s.timezone, 'UTC');
  assert.ok(Date.parse(s.now));
  assert.equal(s.networks.instagram.enabled, true);
  assert.equal(s.networks.facebook.enabled, true);
  assert.equal(s.networks.tiktok.enabled, true);
  assert.equal(s.networks.tiktok.connected, false);
  assert.equal(s.scheduler.tickSeconds, 60);
  assert.ok('lastRun' in s.scheduler && 'running' in s.scheduler);
  assert.ok(!r.text.includes(META_TOKEN) && !r.text.includes(TT_SECRET));
});

test('create: validation errors', async () => {
  const bad = async (over, re) => {
    const r = await api('POST', '/posts', newPost(over));
    assert.equal(r.status, 400, JSON.stringify(over));
    assert.match(r.json.error, re);
  };
  await bad({ networks: ['myspace'] }, /Unknown network/);
  await bad({ networks: [] }, /at least one network/);
  await bad({ media: [] }, /needs media/);
  await bad({ media: Array.from({ length: 11 }, (_, i) => ({ url: `https://cdn.example.com/${i}.jpg` })) }, /at most 10/);
  await bad({ captions: { instagram: 'x'.repeat(2201) } }, /2200/);
  await bad({ networks: ['tiktok'], media: [{ url: 'https://cdn.example.com/a.png' }] }, /JPEG/);
  await bad({ format: 'reel' }, /exactly one video/);
  await bad({ media: [{ url: '../etc/passwd.jpg' }] }, /http\(s\) URL or a plain file name/);
  await bad({ at: 'tomorrow-ish' }, /date-time/);
  await bad({ status: 'posted' }, /status/);
});

test('create without "at": next free slot, or 400 when there are no slots', async () => {
  const none = await api('POST', '/posts', newPost({ at: undefined }));
  assert.equal(none.status, 400);
  assert.match(none.json.error, /slot/);
  const put = await api('PUT', '/settings', { timezone: 'Europe/Berlin', slots: ['18:00', '09:00', '09:00'] });
  assert.deepEqual(put.json, { timezone: 'Europe/Berlin', slots: ['09:00', '18:00'] });
  assert.equal((await api('PUT', '/settings', { slots: ['9am'] })).status, 400);
  assert.equal((await api('PUT', '/settings', { timezone: 'Nowhere/Land' })).status, 400);
  assert.deepEqual((await api('PUT', '/settings', { timezone: 'UTC-7' })).json.timezone, 'Etc/GMT+7');
  assert.match((await api('GET', '/status')).json.clock, /^\d\d:\d\d$/);
  const a = await api('POST', '/posts', newPost({ at: undefined, status: 'scheduled' }));
  assert.equal(a.status, 201);
  const b = await api('POST', '/posts', newPost({ at: undefined, status: 'scheduled' }));
  assert.ok(Date.parse(a.json.post.at) > Date.now() + 29 * 60_000);
  assert.notEqual(a.json.post.at, b.json.post.at, 'the second takes the next slot');
  await api('PUT', '/settings', { timezone: 'UTC', slots: [] });
  for (const id of [a.json.post.id, b.json.post.id]) {
    await api('POST', `/posts/${id}/pause`);
    await api('DELETE', `/posts/${id}`);
  }
});

test('post lifecycle: create draft, schedule, pause, edit, delete', async () => {
  const c = await api('POST', '/posts', newPost());
  assert.equal(c.status, 201);
  const p = c.json.post;
  assert.match(p.id, /^p_[0-9a-f]{12}$/);
  assert.equal(p.status, 'draft');
  assert.equal(p.format, 'post');
  assert.equal(p.media[0].kind, 'image');
  assert.deepEqual(p.state, {});
  assert.equal((await api('GET', `/posts/${p.id}`)).json.post.title, 'Weekend photo');
  assert.equal((await api('POST', `/posts/${p.id}/pause`)).status, 409, 'a draft cannot be paused');
  assert.equal((await api('POST', `/posts/${p.id}/retry`)).status, 409, 'only failed can be retried');
  const s = await api('POST', `/posts/${p.id}/schedule`);
  assert.equal(s.json.post.status, 'scheduled');
  assert.equal((await api('POST', `/posts/${p.id}/schedule`)).status, 409);
  assert.equal((await api('POST', `/posts/${p.id}/pause`)).json.post.status, 'paused');
  const e = await api('PATCH', `/posts/${p.id}`, { title: 'New title', captions: { instagram: 'Changed' } });
  assert.equal(e.status, 200);
  assert.equal(e.json.post.title, 'New title');
  assert.equal(e.json.post.status, 'paused');
  assert.equal((await api('PATCH', `/posts/${p.id}`, { networks: ['nope'] })).status, 400);
  const list = await api('GET', `/posts?status=paused&from=${encodeURIComponent(minutes(60))}&to=${encodeURIComponent(minutes(180))}`);
  assert.ok(list.json.posts.some(x => x.id === p.id));
  assert.ok(!(await api('GET', '/posts?status=posted')).json.posts.some(x => x.id === p.id));
  assert.equal((await api('DELETE', `/posts/${p.id}`)).status, 200);
  assert.equal((await api('GET', `/posts/${p.id}`)).status, 404);
});

test('a time more than 60 minutes ago cannot be scheduled', async () => {
  const c = await api('POST', '/posts', newPost({ at: minutes(-120) }));
  assert.equal((await api('POST', `/posts/${c.json.post.id}/schedule`)).status, 409);
  await api('DELETE', `/posts/${c.json.post.id}`);
});

test('PATCH and DELETE refused once a network started; pausing still allowed', async () => {
  const p = await store.createPost(makePost({ status: 'publishing', networks: ['instagram'], state: { instagram: { container: 'C1' } } }));
  const e = await api('PATCH', `/posts/${p.id}`, { title: 'nope' });
  assert.equal(e.status, 409);
  assert.equal((await api('DELETE', `/posts/${p.id}`)).status, 409);
  const paused = await api('PATCH', `/posts/${p.id}`, { status: 'paused' });
  assert.equal(paused.status, 200);
  assert.equal(paused.json.post.status, 'paused');
  assert.equal(paused.json.post.state.instagram.container, 'C1');
  assert.equal((await api('POST', `/posts/${p.id}/schedule`)).json.post.status, 'scheduled', 'resumes');
});

test('retry: clears only error + tries of failed networks, keeps ids, moves an old time to now; repost is opt-in', async () => {
  const p = await store.createPost(makePost({
    status: 'failed',
    at: minutes(-180),
    networks: ['instagram', 'facebook'],
    state: {
      instagram: { container: 'C7', id: 'M7', done: true, link: 'https://www.instagram.com/p/M7/' },
      facebook: { photos: ['PH1'], publishing: '2026-01-01T00:00:00.000Z', error: 'Facebook: check the Page', tries: undefined },
    },
  }));
  const r = await api('POST', `/posts/${p.id}/retry`);
  assert.equal(r.status, 200);
  const q = r.json.post;
  assert.equal(q.status, 'scheduled');
  assert.ok(Math.abs(Date.parse(q.at) - Date.now()) < 60_000);
  assert.equal(q.state.facebook.error, undefined);
  assert.deepEqual(q.state.facebook.photos, ['PH1']);
  assert.ok(q.state.facebook.publishing, 'publishing kept without repost');
  assert.equal(q.state.instagram.id, 'M7');
  // Fail it again, then retry with repost.
  await store.savePost({ ...(await store.getPost(p.id)), status: 'failed', state: { ...q.state, facebook: { ...q.state.facebook, error: 'again' } } });
  const r2 = await api('POST', `/posts/${p.id}/retry`, { repost: true });
  assert.equal(r2.json.post.state.facebook.publishing, undefined);
  assert.deepEqual(r2.json.post.state.facebook.photos, ['PH1']);
});

test('run now returns the publish result', async () => {
  const r = await api('POST', '/run', {});
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.posted) && Array.isArray(r.json.failed) && Array.isArray(r.json.working));
});

test('media: safe names only, Range support', async () => {
  const full = await raw('GET', '/media/clip.mp4');
  assert.equal(full.status, 200);
  assert.equal(full.headers['content-type'], 'video/mp4');
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.equal(full.text, '0123456789abcdefghij');
  const part = await raw('GET', '/media/clip.mp4', { headers: { range: 'bytes=0-3' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], 'bytes 0-3/20');
  assert.equal(part.text, '0123');
  assert.equal((await raw('GET', '/media/clip.mp4', { headers: { range: 'bytes=-4' } })).text, 'ghij');
  assert.equal((await raw('GET', '/media/clip.mp4', { headers: { range: 'bytes=18-' } })).text, 'ij');
  assert.equal((await raw('GET', '/media/clip.mp4', { headers: { range: 'bytes=50-60' } })).status, 416);
  for (const bad of ['/media/../data/posts.json', '/media/%2e%2e%2fsecret.mp4', '/media/clip.html', '/media/.hidden.mp4', '/media/missing.mp4']) {
    assert.equal((await raw('GET', bad)).status, 404, bad);
  }
  assert.equal((await raw('GET', '/media/clip.mp4', { headers: { host: 'evil.example.com' } })).status, 403);
});

test('TikTok: link, pasted URL with a bad state refused, raw code connects; callback checks state', async () => {
  const l = await api('GET', '/tiktok/link');
  assert.equal(l.status, 200);
  const state = new URL(l.json.link).searchParams.get('state');
  const forged = await api('POST', '/tiktok/code', { url: 'https://tunnel.example.com/tiktok/callback?auth_code=good-code&state=1.x' });
  assert.equal(forged.status, 400);
  const refused = await api('POST', '/tiktok/code', { code: 'wrong-code' });
  assert.equal(refused.status, 502);
  assert.ok(!refused.text.includes('wrong-code') && !refused.text.includes(TT_SECRET));
  const cb = await raw('GET', `/tiktok/callback?auth_code=good-code&state=bad`);
  assert.equal(cb.status, 400);
  const good = await raw('GET', `/tiktok/callback?auth_code=good-code&state=${encodeURIComponent(state)}`);
  assert.equal(good.status, 200);
  assert.match(good.text, /@example_shop/);
  assert.ok(!good.text.includes('act.server'));
  // The state is one-time: the same link can't connect again.
  const reused = await raw('GET', `/tiktok/callback?auth_code=good-code&state=${encodeURIComponent(state)}`);
  assert.equal(reused.status, 400);
  const replay = await api('POST', '/tiktok/code', { url: `https://tunnel.example.com/tiktok/callback?auth_code=good-code&state=${encodeURIComponent(state)}` });
  assert.equal(replay.status, 400);
  const fresh = new URL((await api('GET', '/tiktok/link')).json.link).searchParams.get('state');
  const viaUrl = await api('POST', '/tiktok/code', { url: `https://tunnel.example.com/tiktok/callback?auth_code=good-code&state=${encodeURIComponent(fresh)}` });
  assert.deepEqual(viaUrl.json, { connected: true, username: 'example_shop' });
  const st = await api('GET', '/status');
  assert.equal(st.json.networks.tiktok.connected, true);
  assert.equal(st.json.networks.tiktok.username, 'example_shop');
  assert.ok(!st.text.includes('act.server') && !st.text.includes('rft.server'));
});

test('check: names and ids, never a token', async () => {
  const r = await api('GET', '/check');
  assert.equal(r.status, 200);
  assert.equal(r.json.meta.pages[0].name, 'Example Page');
  assert.ok('tiktok' in r.json);
  for (const t of [META_TOKEN, 'EAApage-from-mock-444', TT_SECRET, 'act.server', 'rft.server', UI]) assert.ok(!r.text.includes(t), t);
});

test('unknown API route: 404 JSON', async () => {
  const r = await api('GET', '/nope');
  assert.equal(r.status, 404);
  assert.ok(r.json.error);
});

test('the UI token is injected only on loopback hosts, never on an ALLOWED_HOSTS host', async () => {
  const r = await raw('GET', '/', { headers: { host: 'tunnel.example.com' } });
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes(UI));
  assert.ok(!r.text.includes('__UI_TOKEN__'));
  assert.ok((await raw('GET', '/', { headers: { host: `localhost:${port}` } })).text.includes(UI));
});

test('a publisher save that lands while a request body is still arriving is not overwritten', async () => {
  const p = await store.createPost(makePost({ status: 'publishing', networks: ['tiktok'], at: minutes(30), state: { tiktok: { publishing: '2026-01-01T00:00:00.000Z' } } }));
  const body = JSON.stringify({ status: 'paused' });
  const done = new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'PATCH', path: `/api/posts/${p.id}`, headers: { host: `127.0.0.1:${port}`, 'x-ui-token': UI, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.flushHeaders();
    setTimeout(async () => {
      // The publisher saves the share id meanwhile.
      await store.updatePost(p.id, cur => ({ ...cur, state: { tiktok: { share: 'share-1' } } }));
      req.end(body);
    }, 50);
  });
  const r = await done;
  assert.equal(r.status, 200);
  assert.equal(r.json.post.status, 'paused');
  assert.equal((await store.getPost(p.id)).state.tiktok.share, 'share-1');
});

test('requests relayed by a proxy or tunnel get no UI token and no API', async () => {
  for (const h of ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'x-forwarded-host']) {
    const page = await raw('GET', '/', { headers: { [h]: '203.0.113.9' } });
    assert.equal(page.status, 200);
    assert.ok(!page.text.includes(UI), `${h}: no token in the page`);
    const r = await api('GET', '/status', undefined, { [h]: '203.0.113.9' });
    assert.equal(r.status, 403, `${h}: API refused`);
  }
});

test('a request from a non-loopback address gets no token and no API, even with a loopback Host', async () => {
  // Pretend the socket comes from elsewhere, for this request only (sockets are kept alive).
  const fake = (req, res) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '203.0.113.7', configurable: true });
    res.on('finish', () => delete req.socket.remoteAddress);
  };
  server.prependListener('request', fake);
  try {
    const page = await raw('GET', '/');
    assert.ok(!page.text.includes(UI));
    assert.equal((await api('GET', '/status')).status, 403);
  } finally {
    server.removeListener('request', fake);
  }
  assert.equal((await api('GET', '/status')).status, 200);
});

test('the public listener serves only /media/ and /tiktok/callback', async () => {
  const pub = createServer({ config, store, publicDir, log: quietLog, publicOnly: true });
  await new Promise(r => pub.listen(0, '127.0.0.1', r));
  const p = pub.address().port;
  const get = (path, headers = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: p, method: 'GET', path, headers: { host: 'media.example.com', ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    const m = await get('/media/clip.mp4');
    assert.equal(m.status, 200);
    assert.equal(m.text, '0123456789abcdefghij');
    assert.equal((await get('/tiktok/callback?state=bad')).status, 400);
    for (const path of ['/', '/index.html', '/app.js', '/api/status', '/api/posts']) {
      const r = await get(path, { 'x-ui-token': UI });
      assert.equal(r.status, 404, path);
      assert.ok(!r.text.includes(UI));
    }
  } finally {
    await new Promise(r => { pub.closeAllConnections?.(); pub.close(() => r()); });
  }
});

test('TikTok options are validated on create', async () => {
  const bad = await api('POST', '/posts', newPost({ networks: ['tiktok'], tiktok: { privacyLevel: 'EVERYONE' } }));
  assert.equal(bad.status, 400);
  const bad2 = await api('POST', '/posts', newPost({ networks: ['tiktok'], tiktok: { aiGenerated: 'yes' } }));
  assert.equal(bad2.status, 400);
  const ok = await api('POST', '/posts', newPost({ networks: ['tiktok'], tiktok: { aiGenerated: true, brandOrganic: false, privacyLevel: 'SELF_ONLY' } }));
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.json.post.tiktok, { aiGenerated: true, brandOrganic: false, privacyLevel: 'SELF_ONLY' });
  await api('DELETE', `/posts/${ok.json.post.id}`);
});
