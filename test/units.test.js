// Sealing, signed state, the TikTok caption, slots (incl. DST days), config parsing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeState, safeEqual, seal, uiTokenFor, unseal, verifyState } from '../src/crypto.js';
import { bioLine, tiktokCaption } from '../src/caption.js';
import { nextFreeSlot, zonedTime } from '../src/slots.js';
import { ConfigError, loadConfig, machineZone, normalizeTimeZone, parseEnv } from '../src/config.js';
import { clip, scrub } from '../src/util.js';

const SECRET = 'unit-secret-0123456789abcdef-0123';

test('seal/unseal round trip; another secret or tampering gives null', () => {
  const sealed = seal(SECRET, { access: 'abc', n: 1 });
  assert.match(sealed, /^v1\.[\w-]+\.[\w-]+$/);
  assert.ok(!sealed.includes('abc'));
  assert.deepEqual(unseal(SECRET, sealed), { access: 'abc', n: 1 });
  assert.equal(unseal('another-secret-0123456789', sealed), null);
  const [v, iv, data] = sealed.split('.');
  const flipped = `${v}.${iv}.${data.slice(0, -2)}${data.slice(-2) === 'AA' ? 'AB' : 'AA'}`;
  assert.equal(unseal(SECRET, flipped), null);
  assert.equal(unseal(SECRET, 'v1.x'), null);
  assert.equal(unseal(SECRET, 42), null);
  assert.notEqual(seal(SECRET, { a: 1 }), seal(SECRET, { a: 1 }), 'fresh IV each time');
});

test('signed state: valid for 24 h, only with the same secret, not from the future', () => {
  const now = Date.now();
  const s = makeState(SECRET, now);
  assert.equal(verifyState(SECRET, s, now + 1000), true);
  assert.equal(verifyState(SECRET, s, now + 25 * 3600_000), false);
  assert.equal(verifyState('other-secret-0123456789ab', s, now), false);
  assert.equal(verifyState(SECRET, s.replace(/^\d+/, String(now + 5)), now + 10), false, 'time changed: signature fails');
  assert.equal(verifyState(SECRET, makeState(SECRET, now + 3600_000), now), false);
  assert.equal(verifyState(SECRET, '123.abc', now), false);
  assert.equal(verifyState(SECRET, null, now), false);
});

test('safeEqual and the derived UI token', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', 'x'), false);
  assert.equal(safeEqual(undefined, 'x'), false);
  const t = uiTokenFor(SECRET);
  assert.match(t, /^[0-9a-f]{64}$/);
  assert.equal(uiTokenFor(SECRET, 'explicit'), 'explicit');
});

test('TikTok caption: own caption wins, else the Instagram caption cut down', () => {
  assert.equal(tiktokCaption({ captions: { instagram: 'long' }, tiktok: { caption: 'Own' } }), 'Own');
  assert.equal(tiktokCaption({ captions: { instagram: 'long', tiktok: 'From captions' } }), 'From captions');
  const ig = [
    'Five quick tips for a calmer morning.',
    'Comment TIPS and we\'ll send you the printable checklist.',
    'Share this with a friend who needs it.',
    '#morning #tips',
  ].join('\n\n');
  assert.equal(tiktokCaption({ captions: { instagram: ig } }), 'Five quick tips for a calmer morning.\n\nGet the printable checklist from the link in bio.\n\n#morning #tips');
  // Long bodies stop near 300 characters; a list introduced by ":" stays whole.
  const long = ['A'.repeat(200), 'Here is how:', '1. one\n2. two', 'B'.repeat(200), '#x'].join('\n\n');
  assert.equal(tiktokCaption({ captions: { instagram: long } }), ['A'.repeat(200), 'Here is how:', '1. one\n2. two', '#x'].join('\n\n'));
  // A last "...:" paragraph whose list isn't there is dropped.
  const cut = ['C'.repeat(150), 'Steps:', '#tag'].join('\n\n');
  assert.equal(tiktokCaption({ captions: { instagram: cut } }), `${'C'.repeat(150)}\n\n#tag`);
  assert.equal(bioLine('Comment GUIDE to get the free guide!'), 'Get the free guide from the link in bio.');
  assert.equal(tiktokCaption({ captions: {} }), '');
});

test('zonedTime handles DST gaps and repeats', () => {
  // New York, 8 Mar 2026: 02:30 does not exist.
  assert.equal(zonedTime(2026, 3, 8, 2, 30, 'America/New_York'), null);
  assert.equal(new Date(zonedTime(2026, 3, 8, 3, 30, 'America/New_York')).toISOString(), '2026-03-08T07:30:00.000Z');
  assert.equal(new Date(zonedTime(2026, 3, 7, 9, 0, 'America/New_York')).toISOString(), '2026-03-07T14:00:00.000Z');
  assert.equal(new Date(zonedTime(2026, 3, 9, 9, 0, 'America/New_York')).toISOString(), '2026-03-09T13:00:00.000Z');
  // 1 Nov 2026: 01:30 happens twice; the first (EDT) is used.
  assert.equal(new Date(zonedTime(2026, 11, 1, 1, 30, 'America/New_York')).toISOString(), '2026-11-01T05:30:00.000Z');
  // Southern hemisphere and a half-hour zone.
  assert.equal(new Date(zonedTime(2026, 1, 15, 9, 0, 'Australia/Sydney')).toISOString(), '2026-01-14T22:00:00.000Z');
  assert.equal(new Date(zonedTime(2026, 6, 1, 9, 0, 'Asia/Kolkata')).toISOString(), '2026-06-01T03:30:00.000Z');
});

test('nextFreeSlot: 30 minutes lead, taken slots skipped (drafts don\'t count), DST day', () => {
  const tz = 'America/New_York';
  const slots = ['15:00', '09:00', '12:00'];
  // 7 Mar 2026 08:40 EST (13:40Z): 09:00 is only 20 min away, so 12:00.
  const now = Date.parse('2026-03-07T13:40:00Z');
  assert.equal(nextFreeSlot({ slots, timezone: tz, now }), '2026-03-07T17:00:00.000Z');
  const posts = [
    { status: 'scheduled', at: '2026-03-07T17:00:30.000Z' }, // within a minute: taken
    { status: 'draft', at: '2026-03-07T20:00:00.000Z' }, // a draft doesn't take it
  ];
  assert.equal(nextFreeSlot({ slots, timezone: tz, now, posts }), '2026-03-07T20:00:00.000Z');
  // Late evening: the next day across the spring-forward change. 09:00 EDT = 13:00Z.
  const evening = Date.parse('2026-03-08T01:00:00Z'); // 7 Mar 20:00 EST
  assert.equal(nextFreeSlot({ slots, timezone: tz, now: evening }), '2026-03-08T13:00:00.000Z');
  // A slot inside the gap is skipped on that day only.
  assert.equal(nextFreeSlot({ slots: ['02:30'], timezone: tz, now: evening }), '2026-03-09T06:30:00.000Z');
  assert.equal(nextFreeSlot({ slots: [], timezone: tz, now }), null);
  assert.equal(nextFreeSlot({ slots: ['bad'], timezone: tz, now }), null);
});

test('config: .env parsing, defaults, missing secret message', () => {
  assert.deepEqual(parseEnv('# c\nA=1\nexport B="two words"\nC=\'x y\'\nD=plain # comment\nbad line'), { A: '1', B: 'two words', C: 'x y', D: 'plain' });
  assert.throws(() => loadConfig({ env: {}, envFile: false }), e => e instanceof ConfigError && /randomBytes\(32\)/.test(e.message));
  const c = loadConfig({ env: { APP_SECRET: SECRET, TIMEZONE: 'UTC' }, envFile: false });
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 8787);
  assert.equal(c.meta.graphVersion, 'v27.0');
  assert.equal(c.meta.graphUrl, 'https://graph.facebook.com');
  assert.equal(c.uiToken, uiTokenFor(SECRET));
  assert.throws(() => loadConfig({ env: { APP_SECRET: SECRET, TIMEZONE: 'Mars/Base' }, envFile: false }), ConfigError);
});

test('scrub and clip', () => {
  assert.equal(scrub('token abc123 and abc123', ['abc123']), 'token [token] and [token]');
  assert.equal(clip('x'.repeat(400)).length, 300);
});

test('run lock: one holder at a time; a lock left by a dead process is taken over', async () => {
  const { createStore } = await import('../src/store.js');
  const { tempDir, removeDir } = await import('./helpers.js');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = tempDir();
  try {
    const store = createStore({ dataDir: dir, secret: SECRET });
    assert.equal(store.acquireRunLock(), true);
    assert.equal(store.acquireRunLock(), false, 'held');
    store.releaseRunLock();
    assert.equal(store.acquireRunLock(), true);
    store.releaseRunLock();
    // A lock from a live process (our parent) is respected; from a dead pid it is not.
    writeFileSync(join(dir, 'run.lock'), JSON.stringify({ pid: process.ppid, at: new Date().toISOString() }));
    assert.equal(store.acquireRunLock(), false);
    store.releaseRunLock();
    assert.equal(store.acquireRunLock(), false, 'someone else\'s lock is not released by us');
    writeFileSync(join(dir, 'run.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, at: new Date().toISOString() }));
    assert.equal(store.acquireRunLock(), true);
    store.releaseRunLock();
  } finally {
    removeDir(dir);
  }
});

test('store writes wait for another process holding store.lock, and take over a stale one', async () => {
  const { createStore } = await import('../src/store.js');
  const { tempDir, removeDir } = await import('./helpers.js');
  const { spawn } = await import('node:child_process');
  const { existsSync, utimesSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = tempDir();
  try {
    const store = createStore({ dataDir: dir, secret: SECRET });
    const post = await store.createPost({ title: 'a', status: 'draft', networks: ['instagram'], state: {} });
    const lock = join(dir, 'store.lock');
    // Another process holds the lock for ~400 ms.
    const child = spawn(process.execPath, ['-e', `const fs=require('fs');fs.writeFileSync(${JSON.stringify(lock)},'x',{flag:'wx'});console.log('held');setTimeout(()=>fs.rmSync(${JSON.stringify(lock)}),400)`]);
    await new Promise(r => child.stdout.once('data', r));
    const t0 = Date.now();
    const saved = await store.updatePost(post.id, p => ({ ...p, title: 'b' }));
    assert.ok(Date.now() - t0 >= 250, 'waited for the other process');
    assert.equal(saved.title, 'b');
    await new Promise(r => child.on('close', r));
    // A lock left behind (older than 10 s) is taken over.
    writeFileSync(lock, 'x');
    const old = (Date.now() - 20_000) / 1000;
    utimesSync(lock, old, old);
    assert.equal((await store.updatePost(post.id, p => ({ ...p, title: 'c' }))).title, 'c');
    assert.equal(existsSync(lock), false);
  } finally {
    removeDir(dir);
  }
});

test('scheduler: a failed run is reported with secrets scrubbed', async () => {
  const { createScheduler } = await import('../src/scheduler.js');
  const config = loadConfig({ env: { APP_SECRET: SECRET, TIMEZONE: 'UTC', META_ACCESS_TOKEN: 'EAAsecret-meta-token-1' }, envFile: false });
  const store = {
    acquireRunLock: () => true,
    releaseRunLock() {},
    knownSecrets: () => ['act.saved-tiktok-token'],
    listPosts: async () => { throw new Error('boom EAAsecret-meta-token-1 act.saved-tiktok-token'); },
  };
  const logged = [];
  const r = await createScheduler({ config, store, log: { log() {}, error: m => logged.push(m) } }).runOnce();
  assert.match(r.skipped, /boom \[token\] \[token\]/);
  assert.ok(!logged.join().includes('EAAsecret') && !logged.join().includes('act.saved'));
});

test('config: secret at least 32 characters; PUBLIC_MEDIA_BASE_URL must be https (http only for localhost)', () => {
  assert.throws(() => loadConfig({ env: { APP_SECRET: 'x'.repeat(31) }, envFile: false }), /at least 32/);
  const base = { APP_SECRET: SECRET, TIMEZONE: 'UTC' };
  assert.throws(() => loadConfig({ env: { ...base, PUBLIC_MEDIA_BASE_URL: 'http://media.example.com' }, envFile: false }), /https/);
  assert.equal(loadConfig({ env: { ...base, PUBLIC_MEDIA_BASE_URL: 'http://localhost:8080/m/' }, envFile: false }).publicMediaBaseUrl, 'http://localhost:8080/m');
  assert.equal(loadConfig({ env: { ...base, PUBLIC_MEDIA_BASE_URL: 'https://media.example.com/' }, envFile: false }).publicMediaBaseUrl, 'https://media.example.com');
  assert.throws(() => loadConfig({ env: { ...base, TIKTOK_AI_GENERATED: 'maybe' }, envFile: false }), /true or false/);
  assert.throws(() => loadConfig({ env: { ...base, TIKTOK_PRIVACY_LEVEL: 'WORLD' }, envFile: false }), /TIKTOK_PRIVACY_LEVEL/);
  const c = loadConfig({ env: base, envFile: false });
  assert.equal(c.publicPort, null);
  assert.deepEqual([c.tiktok.aiGenerated, c.tiktok.brandOrganic, c.tiktok.brandedContent, c.tiktok.privacyLevel], [false, false, false, 'PUBLIC_TO_EVERYONE']);
});

test('one-time OAuth states in the store', async () => {
  const { createStore } = await import('../src/store.js');
  const { tempDir, removeDir } = await import('./helpers.js');
  const dir = tempDir();
  try {
    const store = createStore({ dataDir: dir, secret: SECRET });
    const now = Date.now();
    store.addOAuthState('nonce-aaaa', now);
    assert.equal(store.takeOAuthState('nonce-aaaa', now), true);
    assert.equal(store.takeOAuthState('nonce-aaaa', now), false, 'used up');
    store.addOAuthState('nonce-bbbb', now);
    assert.equal(store.takeOAuthState('nonce-bbbb', now + 25 * 3600_000), false, 'expired');
    assert.equal(store.takeOAuthState('never-issued', now), false);
  } finally {
    removeDir(dir);
  }
});

test('machineZone: the reported zone, then TZ, then a fixed zone from the UTC offset', () => {
  assert.deepEqual(machineZone({ env: {}, resolved: 'Europe/Berlin', offsetMinutes: -60 }), { zone: 'Europe/Berlin', guessed: false });
  assert.deepEqual(machineZone({ env: { TZ: 'Asia/Tokyo' }, resolved: '', offsetMinutes: -540 }), { zone: 'Asia/Tokyo', guessed: false });
  assert.deepEqual(machineZone({ env: {}, resolved: '', offsetMinutes: 480 }), { zone: 'Etc/GMT+8', guessed: true });
  assert.deepEqual(machineZone({ env: {}, resolved: '', offsetMinutes: -120 }), { zone: 'Etc/GMT-2', guessed: true });
  assert.deepEqual(machineZone({ env: {}, resolved: '', offsetMinutes: 0 }), { zone: 'UTC', guessed: true });
  assert.deepEqual(machineZone({ env: {}, resolved: '', offsetMinutes: -330 }), { zone: 'UTC', guessed: true });
  const c = loadConfig({ env: { APP_SECRET: 'x'.repeat(32), TIMEZONE: 'UTC' }, envFile: false });
  assert.equal(c.timezoneGuessed, false);
});

test('a fixed offset is accepted as a time zone and never shifts with the seasons', () => {
  assert.equal(normalizeTimeZone('UTC-7'), 'Etc/GMT+7');
  assert.equal(normalizeTimeZone(' gmt+2 '), 'Etc/GMT-2');
  assert.equal(normalizeTimeZone('-07:00'), 'Etc/GMT+7');
  assert.equal(normalizeTimeZone('UTC+0'), 'UTC');
  assert.equal(normalizeTimeZone('UTC+5:30'), '+05:30');
  assert.equal(normalizeTimeZone('+0530'), '+05:30');
  assert.equal(normalizeTimeZone('Europe/Berlin'), 'Europe/Berlin');
  assert.equal(normalizeTimeZone('UTC'), 'UTC');
  assert.equal(normalizeTimeZone('UTC-99'), 'UTC-99');
  const c = loadConfig({ env: { APP_SECRET: 'x'.repeat(32), TIMEZONE: 'UTC-7' }, envFile: false });
  assert.equal(c.timezone, 'Etc/GMT+7');
  assert.throws(() => loadConfig({ env: { APP_SECRET: 'x'.repeat(32), TIMEZONE: 'UTC-99' }, envFile: false }), ConfigError);
  // 09:00 at UTC-7 is 16:00 UTC in winter and in summer alike.
  assert.equal(new Date(zonedTime(2027, 1, 5, 9, 0, c.timezone)).toISOString(), '2027-01-05T16:00:00.000Z');
  assert.equal(new Date(zonedTime(2027, 7, 5, 9, 0, c.timezone)).toISOString(), '2027-07-05T16:00:00.000Z');
  assert.equal(nextFreeSlot({ slots: ['09:00'], timezone: c.timezone, now: Date.parse('2027-01-05T10:00:00Z') }), '2027-01-05T16:00:00.000Z');
});
