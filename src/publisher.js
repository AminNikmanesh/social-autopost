// The publish loop: every due post, each network one step further.
//
// A post is due when its time has come and its status is scheduled (or already
// publishing, or failed with another network still under way). Each network's
// progress lives in post.state.<network> and is saved after every id a network
// returns, so the next run continues where this one stopped and nothing goes out
// twice. Networks are independent: one failing doesn't stop the others.
//
// Timing rules: a network not started within 60 minutes of the post's time is not
// started at all ("not posted late"); anything not finished 6 hours after its time
// fails. Transient errors (network busy, rate limits, no answer) count a try; at
// 6 tries the network fails.

import { facebookEnabled, instagramEnabled, secretsOf } from './config.js';
import { MediaError } from './media.js';
import { MetaError, createGraph, facebookStep, instagramStep } from './meta.js';
import { networkStarted, pendingNetworks } from './posts.js';
import { TikTokError, tiktokStep } from './tiktok.js';
import { NETWORKS, NETWORK_NAMES, clip, scrub, sleep } from './util.js';

export const START_WITHIN_MS = 60 * 60 * 1000;
export const GIVE_UP_MS = 6 * 60 * 60 * 1000;
export const MAX_TRIES = 6;

const WORKING = new Set(['scheduled', 'publishing', 'failed']);

class PostGone extends Error {}

/** Is this post one the loop should work on now? */
export function isDue(post, nowMs) {
  if (!post || !WORKING.has(post.status)) return false;
  const at = Date.parse(post.at);
  if (!Number.isFinite(at) || at > nowMs) return false;
  return pendingNetworks(post).length > 0;
}

function summary(post) {
  const state = post.state ?? {};
  const done = post.networks.filter(n => state[n]?.done);
  const failed = post.networks.filter(n => state[n]?.error);
  const parts = [];
  if (done.length) parts.push(`Posted on ${done.map(n => `${NETWORK_NAMES[n]}${state[n].link ? ` (${state[n].link})` : ''}`).join(', ')}.`);
  for (const n of failed) parts.push(state[n].error);
  return clip(parts.join(' '), 2000);
}

/**
 * @param {{ config: object, store: object, now?: () => number, pause?: () => Promise<void>,
 *           fetch?: typeof fetch, log?: Pick<Console, 'log'|'error'> }} ctx
 * @returns {Promise<{ posted: string[], failed: string[], working: string[], skipped?: string }>}
 */
export async function publishDue({ config, store, now = Date.now, pause, fetch = globalThis.fetch, log = console }) {
  const result = { posted: [], failed: [], working: [] };
  const ctx = { config, store, fetch, now, pause: pause ?? (() => sleep(config.pauseMs)) };
  const secrets = secretsOf(config);

  const due = (await store.listPosts()).filter(p => isDue(p, now())).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (!due.length) return result;

  // One Graph client per run; the Page token is fetched once, when first needed.
  let graph = null;
  let pageReady = null;
  const meta = async () => {
    graph ??= createGraph({ config, fetch });
    pageReady ??= graph.usePageToken();
    await pageReady;
    return graph;
  };
  // Config secrets, the Page token and the saved TikTok tokens (read now: they rotate).
  const hide = text => scrub(text, [...secrets, ...(graph ? graph.secrets : []), ...(store.knownSecrets?.() ?? [])]);

  for (const first of due) {
    const id = first.id;
    const before = first.status;
    let gone = false;

    for (const n of NETWORKS) {
      const fresh = await store.getPost(id);
      if (!fresh) { gone = true; break; }
      if (!WORKING.has(fresh.status)) break; // paused or edited meanwhile
      if (!fresh.networks.includes(n)) continue;
      let s = { ...(fresh.state?.[n] ?? {}) };
      if (s.done || s.error) continue;

      // `s` always mirrors what was saved last, so an error below is recorded on
      // top of the newest step (never on an older copy that forgot an id).
      // Read-change-write in one step, so edits made meanwhile (a pause) are kept.
      const save = async next => {
        const saved = await store.updatePost(id, cur => ({
          ...cur,
          state: { ...(cur.state ?? {}), [n]: JSON.parse(JSON.stringify(next)) },
          status: cur.status === 'scheduled' && networkStarted(next) ? 'publishing' : cur.status,
        }));
        if (!saved) throw new PostGone();
        s = next;
      };

      try {
        const late = now() - Date.parse(fresh.at);
        if (n === 'instagram' && !instagramEnabled(config)) throw new MetaError('Instagram is not set up (META_ACCESS_TOKEN and META_IG_ID).');
        if (n === 'facebook' && !facebookEnabled(config)) throw new MetaError('Facebook is not set up (META_ACCESS_TOKEN and META_PAGE_ID).');
        if (!networkStarted(s) && late > START_WITHIN_MS) {
          throw new MetaError('Not started within 60 minutes of its time (the app or the network was down), so not posted late.');
        }
        if (late > GIVE_UP_MS) throw new MetaError('Still not out 6 hours after its time.');

        if (n === 'tiktok') {
          s = await tiktokStep(ctx, fresh, s, save);
        } else {
          const g = await meta();
          s = await (n === 'instagram' ? instagramStep : facebookStep)(g, ctx, fresh, s, save);
        }
        if (s.tries) await save({ ...s, tries: undefined });
      } catch (e) {
        if (e instanceof PostGone) { gone = true; break; }
        const known = e instanceof MetaError || e instanceof TikTokError || e instanceof MediaError;
        const transient = known ? Boolean(e.transient) : true;
        const message = known ? e.message : `Unexpected error: ${e?.message ?? e}`;
        const tries = (s.tries ?? 0) + 1;
        const next = transient && tries < MAX_TRIES
          ? { ...s, tries }
          : { ...s, tries: undefined, error: clip(hide(`${NETWORK_NAMES[n]}: ${message}`)) };
        try {
          await save(next);
        } catch (e2) {
          if (e2 instanceof PostGone) { gone = true; break; }
          throw e2;
        }
        log.error?.(`[publish] ${id} ${n}: ${next.error ?? `try ${tries}: ${clip(hide(message), 200)}`}`);
      }
    }
    if (gone) continue;

    // The post's overall status (read and written in one step).
    let outcome = null;
    await store.updatePost(id, post => {
      const state = post.state ?? {};
      if (post.networks.every(n => state[n]?.done)) {
        outcome = 'posted';
        return { ...post, status: 'posted', postedAt: new Date(now()).toISOString(), note: summary(post) };
      }
      if (!WORKING.has(post.status)) return null;
      if (post.networks.some(n => state[n]?.error)) {
        outcome = pendingNetworks(post).length ? 'failed-working' : 'failed';
        return { ...post, status: 'failed', note: summary(post) };
      }
      outcome = 'working';
      return null;
    });
    if (outcome === 'posted') {
      result.posted.push(id);
      log.log?.(`[publish] ${id} posted`);
    }
    if ((outcome === 'failed' || outcome === 'failed-working') && before !== 'failed') result.failed.push(id);
    if (outcome === 'working' || outcome === 'failed-working') result.working.push(id);
  }
  return result;
}
