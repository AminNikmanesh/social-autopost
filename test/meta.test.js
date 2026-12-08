// Instagram + Facebook through publishDue, against a mock Graph / rupload server.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishDue } from '../src/publisher.js';
import { metaCheck } from '../src/meta.js';
import { makePost, minutes, mockServer, noPause, quietLog, removeDir, tempDir, testConfig, testStore } from './helpers.js';

const SYSTEM_TOKEN = 'EAAsystemtoken-test-111';
const PAGE_TOKEN = 'EAApagetoken-test-222';

let graph;
let n = 0;
const knobs = {};
function reset() {
  Object.assign(knobs, {
    reelLooks: 0, // a REELS container says IN_PROGRESS this many looks
    status: new Map(), // container -> forced status_code
    dropFeed: 0, // /feed calls whose answer is lost (the post is made)
    feedError: null, // { status, body }: /feed makes the post but answers this
    listPosts: true, // /PAGE1/posts lists what /feed made
    refuseThumb: false,
    busy: 0, // IG /media POSTs answered "busy" (HTTP 500, code 2)
    pagePosts: [],
    published: [],
    inProgress: new Map(),
  });
  graph.calls.length = 0;
}

before(async () => {
  graph = await mockServer(call => {
    const p = call.path.replace(/^\/v27\.0\//, '');
    const params = call.method === 'GET' ? call.query : call.body;
    // rupload
    if (call.path.startsWith('/video-upload/v27.0/')) {
      if (call.headers.authorization !== `OAuth ${PAGE_TOKEN}`) return { status: 400, json: { error: { message: 'bad token' } } };
      return { json: call.headers.file_url ? { success: true } : { debug_info: { message: 'no file' } } };
    }
    if (call.path === '/files/cover.jpg') return { status: 200, body: 'JPEGBYTES', headers: { 'content-type': 'image/jpeg' } };
    const token = (call.headers.authorization || '').replace(/^Bearer /, '');
    if (params.access_token) return { status: 400, json: { error: { message: 'token must not be in the query or body', code: 100 } } };
    const system = p === 'me/accounts' || (p === 'PAGE1' && params.fields === 'access_token');
    if (token !== (system ? SYSTEM_TOKEN : PAGE_TOKEN)) {
      return { status: 400, json: { error: { message: `Invalid OAuth access token ${token}.`, code: 190 } } };
    }
    if (p === 'PAGE1' && params.fields === 'access_token') return { json: { id: 'PAGE1', access_token: PAGE_TOKEN } };
    if (p === 'me/accounts') return { json: { data: [{ id: 'PAGE1', name: 'Example Page', instagram_business_account: { id: 'IG1', username: 'example_account' } }] } };
    if (p === 'me/permissions') return { json: { data: [{ permission: 'pages_manage_posts', status: 'granted' }] } };
    if (p === 'IG1/content_publishing_limit') return { json: { data: [{ quota_usage: 1, config: { quota_total: 100 } }] } };
    if (p === 'IG1/media' && call.method === 'POST') {
      if (knobs.busy > 0) {
        knobs.busy--;
        return { status: 500, json: { error: { message: 'An unexpected error has occurred.', code: 2, is_transient: true } } };
      }
      const id = `C${++n}`;
      if (params.media_type === 'REELS') knobs.inProgress.set(id, knobs.reelLooks);
      return { json: { id } };
    }
    if (p === 'IG1/media_publish') {
      const id = `M${++n}`;
      knobs.published.push({ id, creation_id: params.creation_id });
      return { json: { id } };
    }
    if (/^C\d+$/.test(p)) {
      if (knobs.status.has(p)) return { json: { status_code: knobs.status.get(p) } };
      const left = knobs.inProgress.get(p) ?? 0;
      if (left > 0) knobs.inProgress.set(p, left - 1);
      return { json: { status_code: left > 0 ? 'IN_PROGRESS' : 'FINISHED' } };
    }
    if (/^M\d+$/.test(p)) return { json: { permalink: `https://www.instagram.com/p/${p}/` } };
    if (p === 'PAGE1/photos') return { json: { id: `PH${++n}` } };
    if (p === 'PAGE1/feed') {
      const id = `PAGE1_${++n}`;
      knobs.pagePosts.push({ id, message: params.message, permalink_url: `https://www.facebook.com/${id}` });
      if (knobs.dropFeed > 0) {
        knobs.dropFeed--;
        return 'drop';
      }
      if (knobs.feedError) {
        const e = knobs.feedError;
        knobs.feedError = null;
        return { status: e.status, body: e.body ?? '', headers: { 'content-type': 'text/html' } };
      }
      return { json: { id } };
    }
    if (p === 'PAGE1/posts') return { json: { data: knobs.listPosts ? knobs.pagePosts : [] } };
    if (/^PAGE1_\d+$/.test(p)) return { json: { permalink_url: `https://www.facebook.com/${p}` } };
    if (p === 'PAGE1/video_reels') return { json: params.upload_phase === 'start' ? { video_id: `V${++n}` } : { success: true } };
    if (/^V\d+\/thumbnails$/.test(p)) {
      if (knobs.refuseThumb) return { status: 400, json: { error: { message: 'Invalid image.', code: 100 } } };
      return { json: { success: true } };
    }
    return { status: 404, json: { error: { message: `No ${p}`, code: 803 } } };
  });
  reset();
});
after(() => graph.close());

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
    META_ACCESS_TOKEN: SYSTEM_TOKEN,
    META_PAGE_ID: 'PAGE1',
    META_IG_ID: 'IG1',
    META_GRAPH_URL: graph.url,
    META_RUPLOAD_URL: graph.url,
  });
  store = testStore(config, dir);
});

const run = (at = Date.now()) => publishDue({ config, store, now: () => at, pause: noPause, log: quietLog });
const add = async fields => (await store.createPost(makePost(fields))).id;
const calls = path => graph.calls.filter(c => c.path.endsWith(path));
const reelMedia = [{ url: 'https://cdn.example.com/r.mp4', kind: 'video', alt: '' }];

test('Instagram reel: container, publish, permalink, posted', async () => {
  const id = await add({ format: 'reel', media: reelMedia, cover: { url: 'https://cdn.example.com/c.jpg' }, captions: { instagram: 'Reel caption #tips' } });
  const r = await run();
  assert.deepEqual(r.posted, [id]);
  const p = await store.getPost(id);
  assert.equal(p.status, 'posted');
  assert.equal(p.state.instagram.done, true);
  assert.match(p.state.instagram.link, /^https:\/\/www\.instagram\.com\/p\/M\d+\/$/);
  assert.match(p.note, /Instagram \(https:\/\/www\.instagram\.com/);
  const made = calls('/IG1/media').find(c => c.body.media_type === 'REELS');
  assert.equal(made.body.video_url, 'https://cdn.example.com/r.mp4');
  assert.equal(made.body.share_to_feed, true);
  assert.equal(made.body.cover_url, 'https://cdn.example.com/c.jpg');
  assert.equal(made.body.caption, 'Reel caption #tips');
  assert.equal(knobs.published.length, 1);
});

test('Instagram container IN_PROGRESS: the next run publishes it, nothing made twice', async () => {
  knobs.reelLooks = 8;
  const id = await add({ format: 'reel', media: reelMedia });
  let r = await run();
  assert.deepEqual(r.working, [id]);
  let p = await store.getPost(id);
  assert.equal(p.status, 'publishing');
  assert.ok(p.state.instagram.container);
  assert.ok(!p.state.instagram.done);
  assert.equal(knobs.published.length, 0, 'nothing published before FINISHED');
  r = await run();
  p = await store.getPost(id);
  assert.equal(p.status, 'posted');
  assert.equal(calls('/IG1/media').length, 1, 'one container only');
  assert.equal(knobs.published.length, 1);
  assert.equal(knobs.published[0].creation_id, p.state.instagram.container);
});

test('Instagram container already PUBLISHED (lost answer): done, not published again', async () => {
  knobs.status.set('C900', 'PUBLISHED');
  const id = await add({ status: 'publishing', state: { instagram: { container: 'C900' } } });
  await run();
  const p = await store.getPost(id);
  assert.equal(p.status, 'posted');
  assert.equal(p.state.instagram.done, true);
  assert.equal(knobs.published.length, 0);
  assert.equal(calls('/IG1/media').length, 0);
});

test('Instagram container ERROR: fails, and the dead container is dropped so a retry starts clean', async () => {
  knobs.status.set('C901', 'ERROR');
  const id = await add({ status: 'publishing', state: { instagram: { container: 'C901' } } });
  const r = await run();
  assert.deepEqual(r.failed, [id]);
  const p = await store.getPost(id);
  assert.equal(p.status, 'failed');
  assert.match(p.state.instagram.error, /^Instagram: Instagram couldn't use the media \(ERROR\)/);
  assert.equal(p.state.instagram.container, undefined);
});

test('Instagram carousel: child containers with alt text, then CAROUSEL', async () => {
  const id = await add({
    media: [
      { url: 'https://cdn.example.com/1.jpg', kind: 'image', alt: 'First' },
      { url: 'https://cdn.example.com/2.jpg', kind: 'image', alt: 'Second' },
    ],
    captions: { instagram: 'Two pictures' },
  });
  await run();
  const p = await store.getPost(id);
  assert.equal(p.status, 'posted');
  const items = calls('/IG1/media').filter(c => c.body.is_carousel_item);
  assert.equal(items.length, 2);
  assert.equal(items[0].body.alt_text, 'First');
  const parent = calls('/IG1/media').find(c => c.body.media_type === 'CAROUSEL');
  assert.equal(parent.body.children.split(',').length, 2);
  assert.equal(parent.body.caption, 'Two pictures');
  assert.deepEqual(p.state.instagram.children, parent.body.children.split(','));
});

test('Facebook reel: start, rupload file_url, finish; a refused thumbnail is kept as failed but the reel is done', async () => {
  knobs.refuseThumb = true;
  const id = await add({
    networks: ['facebook'],
    format: 'reel',
    media: reelMedia,
    cover: { url: `${graph.url}/files/cover.jpg` },
    captions: { instagram: 'IG words #tag', facebook: 'Facebook words' },
  });
  await run();
  const p = await store.getPost(id);
  assert.equal(p.status, 'posted');
  const s = p.state.facebook;
  assert.equal(s.done, true);
  assert.equal(s.uploaded, true);
  assert.equal(s.cover, 'failed');
  assert.equal(s.link, `https://www.facebook.com/reel/${s.video}`);
  const upload = graph.calls.find(c => c.path.startsWith('/video-upload/'));
  assert.equal(upload.headers.file_url, 'https://cdn.example.com/r.mp4');
  const finish = calls('/PAGE1/video_reels').find(c => c.body.upload_phase === 'finish');
  assert.equal(finish.body.video_state, 'PUBLISHED');
  assert.equal(finish.body.description, 'Facebook words');
  const thumb = calls(`/${s.video}/thumbnails`);
  assert.equal(thumb.length, 1);
  assert.equal(thumb[0].body.is_preferred, 'true');
  assert.equal(thumb[0].body.source, 'JPEGBYTES');
});

test('Facebook reel with an accepted cover: cover set', async () => {
  const id = await add({ networks: ['facebook'], format: 'reel', media: reelMedia, cover: { url: `${graph.url}/files/cover.jpg` } });
  await run();
  assert.equal((await store.getPost(id)).state.facebook.cover, 'set');
});

test('Facebook photos: /feed got no answer -> the try is kept, next run finds the post on the Page', async () => {
  knobs.dropFeed = 1;
  const id = await add({ networks: ['facebook'], captions: { instagram: 'Shared words', facebook: 'Lost answer post' } });
  await run();
  let p = await store.getPost(id);
  const s = p.state.facebook;
  assert.ok(s.publishing, 'publishing kept');
  assert.equal(s.photos.length, 1, 'photo ids kept');
  assert.equal(s.tries, 1);
  assert.ok(!s.done);
  assert.equal(p.status, 'publishing');
  await run();
  p = await store.getPost(id);
  assert.equal(p.status, 'posted');
  assert.match(p.state.facebook.id, /^PAGE1_\d+$/);
  assert.equal(p.state.facebook.publishing, undefined);
  assert.equal(calls('/PAGE1/feed').length, 1, 'posted once only');
  assert.equal(calls('/PAGE1/photos').length, 1);
});

test('Facebook lookup still misses after 15 minutes -> error "check the Page", never posted twice', async () => {
  knobs.dropFeed = 1;
  knobs.listPosts = false;
  const t0 = Date.now();
  const id = await add({ networks: ['facebook'], at: minutes(-1, t0), captions: { instagram: 'Not listed' } });
  await run(t0);
  await run(t0 + 5 * 60_000);
  let p = await store.getPost(id);
  assert.ok(!p.state.facebook.error, 'still looking within 15 min');
  await run(t0 + 16 * 60_000);
  p = await store.getPost(id);
  assert.equal(p.status, 'failed');
  assert.match(p.state.facebook.error, /check the Page/i);
  assert.ok(p.state.facebook.publishing, 'the unanswered marker stays');
  assert.equal(calls('/PAGE1/feed').length, 1);
});

test('Facebook: a photo post with a video in it is refused before any call', async () => {
  const bad = await add({ networks: ['facebook'], media: [{ url: 'https://cdn.example.com/a.mp4', kind: 'video' }, { url: 'https://cdn.example.com/b.jpg', kind: 'image' }] });
  await run();
  const b = await store.getPost(bad);
  assert.equal(b.status, 'failed');
  assert.match(b.state.facebook.error, /only be posted as a reel/);
  assert.equal(graph.calls.filter(c => c.method === 'POST').length, 0);
});

test('not started within 60 minutes of its time: not posted late, no calls', async () => {
  const id = await add({ networks: ['instagram', 'facebook'], at: minutes(-70) });
  const r = await run();
  assert.deepEqual(r.failed, [id]);
  const p = await store.getPost(id);
  assert.match(p.state.instagram.error, /not posted late/);
  assert.match(p.state.facebook.error, /not posted late/);
  assert.equal(graph.calls.filter(c => c.method === 'POST').length, 0);
});

test('started but not done 6 hours after its time: fails', async () => {
  knobs.reelLooks = 100;
  const t0 = Date.now();
  const id = await add({ format: 'reel', media: reelMedia, at: minutes(-1, t0) });
  await run(t0);
  assert.ok((await store.getPost(id)).state.instagram.container);
  await run(t0 + 6 * 3600_000 + 60_000);
  const p = await store.getPost(id);
  assert.equal(p.status, 'failed');
  assert.match(p.state.instagram.error, /6 hours/);
});

test('transient errors count tries; the 6th fails the network', async () => {
  knobs.busy = 100;
  const id = await add({});
  for (let i = 1; i <= 5; i++) {
    await run();
    const p = await store.getPost(id);
    assert.equal(p.state.instagram.tries, i, `try ${i}`);
    assert.ok(!p.state.instagram.error);
    assert.equal(p.status, 'scheduled');
  }
  await run();
  const p = await store.getPost(id);
  assert.equal(p.status, 'failed');
  assert.match(p.state.instagram.error, /code 2/);
  assert.equal(p.state.instagram.tries, undefined);
});

test('a transient error then success clears tries', async () => {
  knobs.busy = 1;
  const id = await add({});
  await run();
  assert.equal((await store.getPost(id)).state.instagram.tries, 1);
  await run();
  const p = await store.getPost(id);
  assert.equal(p.status, 'posted');
  assert.equal(p.state.instagram.tries, undefined);
});

test('drafts, paused and future posts are left alone', async () => {
  const draft = await add({ status: 'draft' });
  const paused = await add({ status: 'paused' });
  const later = await add({ at: minutes(30) });
  await run();
  assert.equal(graph.calls.length, 0);
  assert.equal((await store.getPost(draft)).status, 'draft');
  assert.equal((await store.getPost(paused)).status, 'paused');
  assert.equal((await store.getPost(later)).status, 'scheduled');
});

test('one network failing does not stop the other', async () => {
  const id = await add({ networks: ['instagram', 'facebook'], media: [{ url: 'bad name with spaces.jpg', kind: 'image' }] });
  await run();
  const p = await store.getPost(id);
  assert.equal(p.status, 'failed');
  assert.match(p.state.instagram.error, /neither an http/);
  assert.match(p.state.facebook.error, /neither an http/);
  const ok = await add({ networks: ['instagram', 'facebook'] });
  knobs.busy = 100; // Instagram busy, Facebook fine
  await run();
  const q = await store.getPost(ok);
  assert.equal(q.state.facebook.done, true);
  assert.equal(q.state.instagram.tries, 1);
});

test('tokens never appear in saved state, notes or errors', async () => {
  // A wrong token: Meta's error message echoes it back.
  const wrong = 'EAAwrongtoken-test-999';
  const c2 = testConfig({ META_ACCESS_TOKEN: wrong, META_PAGE_ID: 'PAGE1', META_IG_ID: 'IG1', META_GRAPH_URL: graph.url, META_RUPLOAD_URL: graph.url });
  const s2 = testStore(c2, dir);
  const id = (await s2.createPost(makePost({}))).id;
  await publishDue({ config: c2, store: s2, pause: noPause, log: quietLog });
  const p = await s2.getPost(id);
  assert.match(p.state.instagram.error, /\[token\]/);
  assert.ok(!p.state.instagram.error.includes(wrong));
  // A normal run too.
  await add({ networks: ['instagram', 'facebook'] });
  await run();
  const raw = readFileSync(join(dir, 'posts.json'), 'utf8');
  for (const t of [wrong, SYSTEM_TOKEN, PAGE_TOKEN]) assert.ok(!raw.includes(t), 'no token in posts.json');
});

test('metaCheck: names, ids and limits, never a token', async () => {
  const out = await metaCheck({ config });
  assert.equal(out.pages[0].name, 'Example Page');
  assert.equal(out.pages[0].instagram.username, 'example_account');
  assert.ok(out.instagramLimit);
  const text = JSON.stringify(out);
  assert.ok(!text.includes(SYSTEM_TOKEN) && !text.includes(PAGE_TOKEN));
});


for (const [status, body] of [[502, '<html>Bad gateway</html>'], [504, '']]) {
  test(`Facebook /feed answers HTTP ${status} after posting: treated as no answer, found on the Page, one /feed call`, async () => {
    knobs.feedError = { status, body };
    const id = await add({ networks: ['facebook'], captions: { instagram: `Gateway ${status}` } });
    await run();
    let p = await store.getPost(id);
    assert.ok(p.state.facebook.publishing, 'publishing kept');
    assert.equal(p.state.facebook.tries, 1);
    await run();
    p = await store.getPost(id);
    assert.equal(p.status, 'posted');
    assert.equal(calls('/PAGE1/feed').length, 1, 'exactly one /feed call');
  });
}

test('Facebook /feed refused with a clear Meta error: publishing cleared (nothing went out)', async () => {
  knobs.feedError = null;
  const id = await add({ networks: ['facebook'], captions: { instagram: 'Refused feed' } });
  // A 400 with a Graph error body is a definite "no".
  const orig = knobs.listPosts;
  knobs.listPosts = true;
  knobs.feedError = { status: 400, body: JSON.stringify({ error: { message: 'Invalid parameter', code: 100 } }) };
  await run();
  const p = await store.getPost(id);
  assert.equal(p.state.facebook.publishing, undefined);
  assert.match(p.state.facebook.error, /Invalid parameter/);
  knobs.listPosts = orig;
});

test('the access token goes in the Authorization header, never in a URL', async () => {
  await add({ networks: ['instagram', 'facebook'] });
  await run();
  assert.ok(graph.calls.length > 3);
  for (const c of graph.calls) {
    assert.ok(!('access_token' in c.query) && !('access_token' in c.body), `${c.method} ${c.path}`);
  }
});
