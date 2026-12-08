// Runs publishDue every TICK_SECONDS. Runs never overlap: inside this process a
// second request joins the run in progress, and a lock file in DATA_DIR keeps the
// server and a `social-autopost run` from another terminal apart.

import { secretsOf } from './config.js';
import { publishDue } from './publisher.js';
import { clip, scrub } from './util.js';

/**
 * @param {{ config: object, store: object, fetch?: typeof fetch, now?: () => number,
 *           pause?: () => Promise<void>, log?: Console }} ctx
 */
export function createScheduler(ctx) {
  const { config, store, log = console } = ctx;
  let timer = null;
  let current = null;
  const info = { lastRun: null, lastResult: null };

  async function runOnce() {
    if (current) return current;
    current = (async () => {
      if (!store.acquireRunLock()) {
        return { posted: [], failed: [], working: [], skipped: 'another publish run is in progress' };
      }
      try {
        const result = await publishDue({ ...ctx, log });
        return result;
      } catch (e) {
        // Scrubbed: an unexpected error text could carry a token.
        const text = clip(scrub(String(e?.message ?? e), [...secretsOf(config), ...(store.knownSecrets?.() ?? [])]), 200);
        log.error?.(`[scheduler] run failed: ${text}`);
        return { posted: [], failed: [], working: [], skipped: `run failed: ${text}` };
      } finally {
        store.releaseRunLock();
      }
    })();
    try {
      const result = await current;
      info.lastRun = new Date().toISOString();
      info.lastResult = result;
      return result;
    } finally {
      current = null;
    }
  }

  return {
    runOnce,
    start() {
      if (timer) return;
      timer = setInterval(() => { runOnce().catch(() => {}); }, config.tickSeconds * 1000);
      timer.unref?.();
      // A first pass right away, so a restart catches up on what is due.
      setTimeout(() => runOnce().catch(() => {}), 1000).unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    status() {
      return { tickSeconds: config.tickSeconds, lastRun: info.lastRun, lastResult: info.lastResult, running: Boolean(current) };
    },
  };
}
