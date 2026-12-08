// TikTok: connecting, token refresh, publishing and status polling, against a mock
// TikTok API for Business.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeState } from '../src/crypto.js';
import { publishDue } from '../src/publisher.js';
import { codeFromInput, connectLink, exchangeCode, redirectUriOf, tiktokCheck } from '../src/tiktok.js';
import { makePost, minutes, mockServer, noPause, quietLog, removeDir, tempDir, testConfig, testStore } from './helpers.js';

const APP_ID = 'APPTEST';
const APP_SECRET_TT = 'tt-app-secret-test-xyz';
const REDIRECT = 'https://app.example.com/tiktok/callback';
const AUTH_URL = `https://www.tiktok.com/v2/auth/authorize?client_key=${APP_ID}&scope=video.publish&response_type=code&redirect_uri=${encodeURIComponent(REDIRECT)}`;

let api;
let n = 0;
const tt = {};
function reset() {
  Object.assign(tt, {
    access: 'act.first',
    refresh: 'rft.first',
    statusLeft: new Map(), // share -> PROCESSING_DOWNLOAD looks left
    fail: new Map(), // caption -> FAILED reason
    noIds: false,
    dropPublish: 0,
    publishError: null, // { status, body }: publish goes through but answers this
    published: [],
    property: null,
    verifyFails: false,
    lastRedirect: undefined,
  });
  api.calls.length = 0;
}
const ok = data => ({ json: { code: 0, message: 'OK', request_id: 'r', data } });
const err = (code, message) => ({ json: { code, message, request_id: 'r', data: {} } });

before(async () => {
  api = await mockServer(call => {
    const p = call.path.replace(/^\/open_api\/v1\.3/, '');
    const params = call.method === 'POST' ? call.body : call.query;
    const app = params.client_id === APP_ID && params.client_secret === APP_SECRET_TT;
    if (p === '/tt_user/oauth2/token/') {
      tt.lastRedirect = params.redirect_uri;
      if (!app || params.auth_code !== 'good-code' || params.grant_type !== 'authorization_code') return err(40131, `bad auth code ${params.auth_code}`);
      return ok({ access_token: tt.access, expires_in: 86400, open_id: 'OPEN1', refresh_token: tt.refresh, refresh_token_expires_in: 31536000 });
    }
    if (p === '/tt_user/oauth2/refresh_token/') {
      if (!app || params.refresh_token !== tt.refresh) return err(40107, 'invalid refresh token');
      tt.access = `act.${++n}`;
      tt.refresh = `rft.${n}`;
      return ok({ access_token: tt.access, expires_in: 86400, open_id: 'OPEN1', refresh_token: tt.refresh, refresh_token_expires_in: 30000000 });
    }
    if (p.startsWith('/business/property/')) {
      if (params.app_id !== APP_ID || params.secret !== APP_SECRET_TT) return err(40001, 'no permission');
      const info = () => ({ url: 'media.example.com', property_type: 1, property_status: tt.property, signature: 'tiktok-developers-site-verification=TESTSIG' });
      if (p === '/business/property/list/') return ok({ url_property_info_list: tt.property === null ? [] : [info()] });
      if (p === '/business/property/add/') {
        tt.property = 0;
        return ok({ url_property_info: info() });
      }
      if (p === '/business/property/verify/') return tt.verifyFails ? err(40002, 'Verification failed.') : ok({ url_property_info: info() });
    }
    if (call.headers['access-token'] !== tt.access) return err(40105, `Access token invalid: ${call.headers['access-token']}`);
    if (p === '/business/get/') return ok({ username: 'example_shop', display_name: 'Example Shop' });
    if (p === '/business/video/publish/' || p === '/business/photo/publish/') {
      const share = `${p.includes('video') ? 'v' : 'p'}_share_${++n}`;
      tt.published.push({ share, path: p, params, headers: call.headers });
      tt.statusLeft.set(share, 1);
      if (tt.dropPublish > 0) {
        tt.dropPublish--;
        return 'drop';
      }
      if (tt.publishError) {
        const e = tt.publishError;
        tt.publishError = null;
        return { status: e.status, body: e.body ?? '', headers: { 'content-type': 'text/html' } };
      }
      return ok({ share_id: share });
    }
    if (p === '/business/publish/status/') {
      const pub = tt.published.find(x => x.share === params.publish_id);
      if (!pub) return err(40007, 'Object does not exist');
      const left = tt.statusLeft.get(pub.share) ?? 0;
      if (left > 0) {
        tt.statusLeft.set(pub.share, left - 1);
        return ok({ status: 'PROCESSING_DOWNLOAD' });
      }
      const reason = tt.fail.get(pub.params.post_info?.caption);
      if (reason) return ok({ status: 'FAILED', reason });
      if (tt.noIds) return ok({ status: 'PUBLISH_COMPLETE' });
      return ok({ status: 'PUBLISH_COMPLETE', post_ids: [`post${pub.share.split('_').pop()}`] });
    }
    return err(40000, `No ${p}`);
  });
  reset();
});
after(() => api.close());

const dirs = [];
after(() => dirs.forEach(removeDir));
let dir;
let config;
let store;
beforeEach(() => {
  reset();
  dir = tempDir();
  dirs.push(dir);
  config = testConfig({
    TIKTOK_APP_ID: APP_ID,
    TIKTOK_APP_SECRET: APP_SECRET_TT,
    TIKTOK_AUTH_URL: AUTH_URL,
    TIKTOK_API_URL: api.url,
    PUBLIC_MEDIA_BASE_URL: 'https://media.example.com/files',
  });
  store = testStore(config, dir);
});

const ctx = () => ({ config, store });
const connect = async (now = Date.now()) => exchangeCode(ctx(), 'good-code', now);
const run = (at = Date.now()) => publishDue({ config, store, now: () => at, pause: noPause, log: quietLog });
const add = async fields => (await store.createPost(makePost({ networks: ['tiktok'], ...fields }))).id;
const reel = (caption, extra = {}) => ({ format: 'reel', media: [{ url: 'clip.mp4', kind: 'video', alt: '' }], captions: { instagram: caption }, ...extra });

test('connect link carries a signed state; pasted redirect URL is checked and exchanged', async () => {
  const stateOf = link => new URL(link).searchParams.get('state');
  const link = connectLink(config, store);
  assert.equal(new URL(link).hostname, 'www.tiktok.com');
  const state = stateOf(link);
  assert.match(state, /^\d+\.[\w-]+\.[\w-]+$/);
  // A forged state is refused, a raw code is accepted as is.
  assert.throws(() => codeFromInput({ url: `${REDIRECT}?auth_code=good-code&state=123.abcdefghij.abc` }, config, store), /was not made by this app/);
  assert.equal(codeFromInput({ code: 'raw-code' }, config, store), 'raw-code');
  assert.equal(codeFromInput({ url: `${REDIRECT}?auth_code=good-code&state=${encodeURIComponent(state)}` }, config, store), 'good-code');
  // One-time: the same state is refused the second time.
  assert.throws(() => codeFromInput({ url: `${REDIRECT}?auth_code=good-code&state=${encodeURIComponent(state)}` }, config, store), /already used/);
  const second = stateOf(connectLink(config, store));
  assert.equal(codeFromInput({ code: `${REDIRECT}?code=other&state=${encodeURIComponent(second)}` }, config, store), 'other');
  // A validly signed state this store never issued (say from another data folder) is refused.
  const { makeState } = await import('../src/crypto.js');
  assert.throws(() => codeFromInput({ url: `${REDIRECT}?code=x&state=${encodeURIComponent(makeState(config.appSecret))}` }, config, store), /already used/);
  const r = await connect();
  assert.deepEqual(r, { connected: true, username: 'example_shop' });
  assert.equal(tt.lastRedirect, REDIRECT, 'redirect_uri taken from the auth URL');
  const raw = readFileSync(join(dir, 'tokens.json'), 'utf8');
  assert.ok(!raw.includes('act.first') && !raw.includes('rft.first') && !raw.includes('OPEN1'), 'tokens sealed on disk');
  const k = await store.getTokens('tiktok');
  assert.equal(k.access, 'act.first');
});

test('TIKTOK_REDIRECT_URI wins over the auth URL', () => {
  const c = testConfig({ TIKTOK_APP_ID: APP_ID, TIKTOK_APP_SECRET: APP_SECRET_TT, TIKTOK_AUTH_URL: AUTH_URL, TIKTOK_REDIRECT_URI: 'https://other.example.com/cb' });
  assert.equal(redirectUriOf(c), 'https://other.example.com/cb');
});

test('a refused code connects nothing and the code is scrubbed from the error', async () => {
  await assert.rejects(exchangeCode(ctx(), 'bad-code-value'), e => !e.message.includes('bad-code-value') && /\[token\]/.test(e.message));
  assert.equal(await store.getTokens('tiktok'), null);
});

test('refresh 10 minutes early rotates both tokens and saves the new refresh token', async () => {
  const t0 = Date.now();
  await connect(t0 - 86400_000 + 5 * 60_000); // access token has 5 minutes left
  const id = await add(reel('Refresh test'));
  await run(t0);
  const k = await store.getTokens('tiktok');
  assert.equal(api.calls.filter(c => c.path.endsWith('/refresh_token/')).length, 1);
  assert.equal(k.refresh, tt.refresh);
  assert.notEqual(k.refresh, 'rft.first');
  assert.equal(k.access, tt.access);
  assert.equal(tt.published[0].headers['access-token'], tt.access, 'published with the new token');
  // A second run within the day does not refresh again.
  await run(t0 + 60_000);
  assert.equal(api.calls.filter(c => c.path.endsWith('/refresh_token/')).length, 1);
  assert.equal((await store.getPost(id)).status, 'posted');
});

test('a dead refresh token asks to connect again (no crash)', async () => {
  await connect(Date.now() - 86400_000);
  tt.refresh = 'rft.revoked';
  const id = await add(reel('Revoked'));
  await run();
  assert.match((await store.getPost(id)).state.tiktok.error, /Connect the TikTok account again/);
});

test('reel: share id saved, then PUBLISH_COMPLETE gives the video link', async () => {
  await connect();
  const id = await add(reel('Five quick tips\n\nmore #tips', { cover: null }));
  await run();
  let p = await store.getPost(id);
  assert.equal(tt.published.length, 1);
  const pub = tt.published[0];
  assert.equal(pub.path, '/business/video/publish/');
  assert.equal(pub.params.video_url, 'https://media.example.com/files/clip.mp4');
  assert.equal(pub.params.business_id, 'OPEN1');
  assert.equal(pub.params.post_info.caption, 'Five quick tips\n\nmore #tips');
  assert.equal(p.state.tiktok.share, pub.share);
  assert.ok(!p.state.tiktok.done);
  await run();
  p = await store.getPost(id);
  assert.equal(p.status, 'posted');
  assert.equal(p.state.tiktok.link, `https://www.tiktok.com/@example_shop/video/${p.state.tiktok.id}`);
  assert.equal(tt.published.length, 1, 'published once');
});

test('reel with a TikTok-only cut and caption', async () => {
  await connect();
  await add(reel('Long Instagram text', { tiktok: { caption: 'Short TikTok text', video: { url: 'https://cdn.example.com/tiktok-cut.mp4' } } }));
  await run();
  assert.equal(tt.published[0].params.video_url, 'https://cdn.example.com/tiktok-cut.mp4');
  assert.equal(tt.published[0].params.post_info.caption, 'Short TikTok text');
});

test('photo post: JPEGs only, title from the first line, photo link', async () => {
  await connect();
  const id = await add({ media: [{ url: 'https://cdn.example.com/1.jpg', kind: 'image' }, { url: 'https://cdn.example.com/2.jpeg', kind: 'image' }], captions: { instagram: 'A sunny walk\nsecond line' } });
  const png = await add({ media: [{ url: 'https://cdn.example.com/1.png', kind: 'image' }] });
  await run();
  await run();
  const p = await store.getPost(id);
  const pub = tt.published.find(x => x.path === '/business/photo/publish/');
  assert.deepEqual(pub.params.photo_images, ['https://cdn.example.com/1.jpg', 'https://cdn.example.com/2.jpeg']);
  assert.equal(pub.params.post_info.title, 'A sunny walk');
  assert.equal(pub.params.post_info.privacy_level, 'PUBLIC_TO_EVERYONE');
  assert.match(p.state.tiktok.link, /\/photo\//);
  assert.match((await store.getPost(png)).state.tiktok.error, /JPEG/);
});

test('FAILED status keeps TikTok\'s reason', async () => {
  await connect();
  tt.fail.set('Too fast', 'frame_rate_check_failed');
  const id = await add(reel('Too fast'));
  await run();
  await run();
  const p = await store.getPost(id);
  assert.equal(p.status, 'failed');
  assert.match(p.state.tiktok.error, /^TikTok: .*frame_rate_check_failed/);
});

test('PUBLISH_COMPLETE without post ids: waits up to 15 minutes, then done with the profile link', async () => {
  await connect();
  tt.noIds = true;
  const t0 = Date.now();
  const id = await add(reel('No ids', { at: minutes(-1, t0) }));
  await run(t0);
  await run(t0 + 60_000);
  let p = await store.getPost(id);
  assert.ok(p.state.tiktok.completeAt && !p.state.tiktok.done);
  await run(t0 + 17 * 60_000);
  p = await store.getPost(id);
  assert.equal(p.state.tiktok.done, true);
  assert.equal(p.state.tiktok.link, 'https://www.tiktok.com/@example_shop');
});

test('a publish call with no answer: error, and never a second publish', async () => {
  await connect();
  tt.dropPublish = 1;
  const id = await add(reel('Lost answer'));
  await run();
  let p = await store.getPost(id);
  assert.ok(p.state.tiktok.publishing, 'publishing kept');
  assert.equal(p.state.tiktok.share, undefined);
  assert.equal(p.state.tiktok.tries, 1);
  await run();
  await run();
  p = await store.getPost(id);
  assert.equal(p.status, 'failed');
  assert.match(p.state.tiktok.error, /got no answer/);
  assert.equal(tt.published.filter(x => x.params.post_info?.caption === 'Lost answer').length, 1);
});

test('not started within 60 minutes: not published', async () => {
  await connect();
  const id = await add(reel('Late one', { at: minutes(-90) }));
  await run();
  assert.match((await store.getPost(id)).state.tiktok.error, /not posted late/);
  assert.equal(tt.published.length, 0);
});

test('not connected: a clear error', async () => {
  const id = await add(reel('Nobody home'));
  await run();
  assert.match((await store.getPost(id)).state.tiktok.error, /not connected/);
});

test('tiktokCheck: connection info and domain verification for PUBLIC_MEDIA_BASE_URL, never a token', async () => {
  await connect();
  let out = await tiktokCheck(ctx());
  assert.equal(out.connected, true);
  assert.equal(out.username, 'example_shop');
  assert.ok(Date.parse(out.connectedUntil) > Date.now() + 300 * 86400_000);
  tt.verifyFails = true;
  out = await tiktokCheck(ctx(), { verify: true });
  assert.equal(out.property.url, 'media.example.com');
  assert.equal(out.property.verified, false);
  assert.equal(out.property.howTo.dnsTxtRecord.content, 'tiktok-developers-site-verification=TESTSIG');
  assert.match(out.verifyError, /Verification failed/);
  tt.verifyFails = false;
  tt.property = 1;
  out = await tiktokCheck(ctx(), { verify: true });
  assert.equal(out.property.verified, true);
  assert.equal(out.property.howTo, undefined);
  const text = JSON.stringify(out);
  for (const s of ['act.', 'rft.', APP_SECRET_TT]) assert.ok(!text.includes(s));
  assert.ok(!api.calls.some(c => c.path.includes('/property/') && c.headers['access-token']), 'property calls use the app key');
});

test('state verify via makeState in a pasted URL older than 24 h is refused', () => {
  const old = makeState(config.appSecret, Date.now() - 25 * 3600_000);
  assert.throws(() => codeFromInput({ url: `${REDIRECT}?auth_code=x&state=${old}` }, config, store), /expired/);
});

test('no TikTok token in posts.json after publishing', async () => {
  await connect();
  await add(reel('Scrub check'));
  await run();
  await run();
  const raw = readFileSync(join(dir, 'posts.json'), 'utf8');
  for (const s of ['act.', 'rft.', APP_SECRET_TT]) assert.ok(!raw.includes(s));
});

for (const [status, body] of [[502, '<html>Bad gateway</html>'], [504, '']]) {
  test(`TikTok publish answers HTTP ${status}: treated as no answer, stops for a check, one publish call`, async () => {
    await connect();
    tt.publishError = { status, body };
    const id = await add(reel(`Gateway ${status}`));
    await run();
    let p = await store.getPost(id);
    assert.ok(p.state.tiktok.publishing, 'publishing kept');
    assert.equal(p.state.tiktok.share, undefined);
    await run();
    p = await store.getPost(id);
    assert.equal(p.status, 'failed');
    assert.match(p.state.tiktok.error, /got no answer/);
    assert.equal(tt.published.length, 1, 'exactly one publish call');
  });
}

test('TikTok disclosure flags: config defaults (all false), per-post overrides, privacy level on photos', async () => {
  await connect();
  await add(reel('Defaults'));
  await add(reel('Overrides', { tiktok: { aiGenerated: true, brandOrganic: true, brandedContent: true } }));
  await add({ media: [{ url: 'https://cdn.example.com/1.jpg', kind: 'image' }], captions: { instagram: 'Photo private' }, tiktok: { privacyLevel: 'SELF_ONLY' } });
  await run();
  const byCaption = c => tt.published.find(x => x.params.post_info.caption === c).params.post_info;
  const d = byCaption('Defaults');
  assert.equal(d.is_ai_generated, false);
  assert.equal(d.is_brand_organic, false);
  assert.equal(d.is_branded_content, false);
  const o = byCaption('Overrides');
  assert.equal(o.is_ai_generated, true);
  assert.equal(o.is_brand_organic, true);
  assert.equal(o.is_branded_content, true);
  assert.equal(byCaption('Photo private').privacy_level, 'SELF_ONLY');
  // Config defaults switched on.
  const c2 = testConfig({ TIKTOK_APP_ID: APP_ID, TIKTOK_APP_SECRET: APP_SECRET_TT, TIKTOK_API_URL: api.url, PUBLIC_MEDIA_BASE_URL: 'https://media.example.com/files', TIKTOK_AI_GENERATED: 'true', TIKTOK_BRAND_ORGANIC: 'yes', TIKTOK_PRIVACY_LEVEL: 'FOLLOWER_OF_CREATOR' });
  const { tiktokOptions } = await import('../src/tiktok.js');
  assert.deepEqual(tiktokOptions({}, c2), { aiGenerated: true, brandOrganic: true, brandedContent: false, privacyLevel: 'FOLLOWER_OF_CREATOR' });
  assert.equal(tiktokOptions({ tiktok: { aiGenerated: false } }, c2).aiGenerated, false);
});
