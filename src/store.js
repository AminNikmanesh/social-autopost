// A JSON-file store in DATA_DIR:
//   posts.json     { "posts": [Post] }
//   tokens.json    { "<network>": "<sealed>" }  (AES-GCM, see crypto.js)
//   settings.json  { "timezone": "...", "slots": ["08:30", ...] }
//   oauth-states.json  { "<nonce>": <expiry ms> }  (one-time OAuth states)
// Every write goes to a temp file first and is then renamed over the old one, so a
// crash mid-write never leaves half a file. Every read-modify-write holds a short
// lock file (store.lock), so the server and the CLI never overwrite each other's
// changes. Files are read fresh on every call.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { seal, unseal } from './crypto.js';

const pauseSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; fix or remove it.`);
  }
}

export function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  // Windows can refuse a rename for a moment while another process reads the file.
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e) {
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        try { unlinkSync(tmp); } catch {}
        throw e;
      }
      pauseSync(25);
    }
  }
}

function pidAlive(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists, owned by someone else
  }
}

const WRITE_LOCK_STALE_MS = 10_000;
const WRITE_LOCK_WAIT_MS = 15_000;

/** Run fn while holding an exclusive lock file (O_EXCL). A lock older than 10 s is taken over. */
function withFileLock(lockFile, fn) {
  const started = Date.now();
  for (;;) {
    let fd;
    try {
      fd = openSync(lockFile, 'wx');
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lockFile).mtimeMs > WRITE_LOCK_STALE_MS) rmSync(lockFile, { force: true });
      } catch {
        // gone meanwhile
      }
      if (Date.now() - started > WRITE_LOCK_WAIT_MS) throw new Error('The data folder is locked by another process (store.lock).');
      pauseSync(5);
      continue;
    }
    try {
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return fn();
    } finally {
      try { rmSync(lockFile, { force: true }); } catch {}
    }
  }
}

const STATE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STATES = 50;

export const newPostId = () => `p_${randomBytes(6).toString('hex')}`;

const clone = x => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

/**
 * @param {{ dataDir: string, secret: string, timezone?: string }} opts
 */
export function createStore({ dataDir, secret, timezone = 'UTC' }) {
  mkdirSync(dataDir, { recursive: true });
  const files = {
    posts: join(dataDir, 'posts.json'),
    tokens: join(dataDir, 'tokens.json'),
    settings: join(dataDir, 'settings.json'),
    states: join(dataDir, 'oauth-states.json'),
    lock: join(dataDir, 'run.lock'),
    writeLock: join(dataDir, 'store.lock'),
  };
  const locked = fn => withFileLock(files.writeLock, fn);
  const readPosts = () => {
    const data = readJson(files.posts, { posts: [] });
    return Array.isArray(data?.posts) ? data.posts : [];
  };
  const writePosts = posts => writeJsonAtomic(files.posts, { posts });

  return {
    dataDir,

    async listPosts() {
      return clone(readPosts());
    },

    async getPost(id) {
      return clone(readPosts().find(p => p.id === id)) ?? null;
    },

    /** Insert or replace a post (by id). Returns the saved copy. */
    async savePost(post) {
      if (!post || typeof post.id !== 'string') throw new Error('savePost needs a post with an id.');
      return locked(() => {
        const posts = readPosts();
        const saved = { ...clone(post), updatedAt: new Date().toISOString() };
        const i = posts.findIndex(p => p.id === post.id);
        if (i >= 0) posts[i] = saved;
        else posts.push(saved);
        writePosts(posts);
        return clone(saved);
      });
    },

    /** Create a post with a fresh id and timestamps. */
    async createPost(fields) {
      const now = new Date().toISOString();
      return locked(() => {
        const posts = readPosts();
        let id = newPostId();
        while (posts.some(p => p.id === id)) id = newPostId();
        const post = { ...clone(fields), id, createdAt: now, updatedAt: now };
        posts.push(post);
        writePosts(posts);
        return clone(post);
      });
    },

    /**
     * Read, change and write one post under the store lock, with no await in
     * between, so no other save (the publisher's, or the CLI's in another process)
     * can land between the read and the write.
     * fn(copy) returns the new post (or null to leave it); it may throw to refuse.
     * -> the saved copy, the unchanged post when fn returned null, or null when there is no such post.
     */
    async updatePost(id, fn) {
      return locked(() => {
        const posts = readPosts();
        const i = posts.findIndex(p => p.id === id);
        if (i < 0) return null;
        const next = fn(clone(posts[i]));
        if (!next) return clone(posts[i]);
        posts[i] = { ...clone(next), id, updatedAt: new Date().toISOString() };
        writePosts(posts);
        return clone(posts[i]);
      });
    },

    /** Delete a post; guard(copy) may throw to refuse. -> false when there is no such post. */
    async deletePost(id, guard) {
      return locked(() => {
        const posts = readPosts();
        const post = posts.find(p => p.id === id);
        if (!post) return false;
        if (guard) guard(clone(post));
        writePosts(posts.filter(p => p.id !== id));
        return true;
      });
    },

    /** The unsealed token object for a network, or null. */
    async getTokens(network) {
      const all = readJson(files.tokens, {});
      return unseal(secret, all?.[network]);
    },

    /** Seal and keep a network's tokens (null removes them). */
    async putTokens(network, value) {
      locked(() => {
        const all = readJson(files.tokens, {}) || {};
        if (value == null) delete all[network];
        else all[network] = seal(secret, value);
        writeJsonAtomic(files.tokens, all);
      });
    },

    /** Every string in the saved tokens (for scrubbing error text). Never throws. */
    knownSecrets() {
      try {
        const all = readJson(files.tokens, {}) || {};
        const out = [];
        for (const sealed of Object.values(all)) {
          for (const v of Object.values(unseal(secret, sealed) ?? {})) {
            if (typeof v === 'string' && v.length >= 8) out.push(v);
          }
        }
        return out;
      } catch {
        return [];
      }
    },

    /** Remember a one-time OAuth state nonce (valid 24 h). */
    addOAuthState(nonce, now = Date.now()) {
      locked(() => {
        const all = readJson(files.states, {}) || {};
        for (const [k, exp] of Object.entries(all)) if (!(exp > now)) delete all[k];
        all[nonce] = now + STATE_TTL_MS;
        const keep = Object.entries(all).sort((a, b) => b[1] - a[1]).slice(0, MAX_STATES);
        writeJsonAtomic(files.states, Object.fromEntries(keep));
      });
    },

    /** Use up a nonce: true only the first time, within 24 h. */
    takeOAuthState(nonce, now = Date.now()) {
      if (typeof nonce !== 'string' || !nonce) return false;
      return locked(() => {
        const all = readJson(files.states, {}) || {};
        const exp = all[nonce];
        if (exp === undefined) return false;
        delete all[nonce];
        writeJsonAtomic(files.states, all);
        return exp > now;
      });
    },

    async getSettings() {
      const s = readJson(files.settings, {}) || {};
      return {
        timezone: typeof s.timezone === 'string' && s.timezone ? s.timezone : timezone,
        slots: Array.isArray(s.slots) ? s.slots.filter(x => typeof x === 'string') : [],
      };
    },

    async putSettings(settings) {
      locked(() => {
        const cur = readJson(files.settings, {}) || {};
        writeJsonAtomic(files.settings, { ...cur, ...settings });
      });
      return this.getSettings();
    },

    /**
     * A lock file so two publish runs (say the server and `social-autopost run`)
     * never overlap. A lock older than staleMs is taken over (a crashed run).
     * -> true when this caller now holds it.
     */
    acquireRunLock(staleMs = 30 * 60 * 1000) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const fd = openSync(files.lock, 'wx');
          writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
          closeSync(fd);
          return true;
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
          let age;
          try {
            age = Date.now() - statSync(files.lock).mtimeMs;
          } catch {
            continue; // gone meanwhile: try again
          }
          let holder = null;
          try {
            holder = Number(JSON.parse(readFileSync(files.lock, 'utf8')).pid);
          } catch {
            // half-written: judge by age alone
          }
          // A lock whose process is gone (a crash, Ctrl+C mid-run) is stale at once.
          const alive = Number.isInteger(holder) && holder > 0 ? pidAlive(holder) : true;
          if (alive && age < staleMs) return false;
          try { rmSync(files.lock, { force: true }); } catch {}
        }
      }
      return false;
    },

    /** Remove the lock if this process holds it. */
    releaseRunLock() {
      try {
        if (Number(JSON.parse(readFileSync(files.lock, 'utf8')).pid) === process.pid) rmSync(files.lock, { force: true });
      } catch {}
    },
  };
}
