// Post validation and state helpers shared by the HTTP API and the CLI.

import { isAbsoluteUrl, isJpeg, isLocalName, kindOf } from './media.js';
import { NETWORKS, record } from './util.js';
import { TIKTOK_PRIVACY_LEVELS } from './config.js';

export class ValidationError extends Error {}

export const STATUSES = ['draft', 'scheduled', 'publishing', 'posted', 'failed', 'paused'];
const LIMITS = { instagram: 2200, facebook: 63206, tiktok: 4000 };

/** True once any network has made something (an id, a container, a share, a pending call). */
export function networkStarted(s) {
  const x = record(s);
  return Boolean(x && (x.id || x.container || x.children || x.video || x.uploaded || x.photos || x.share || x.publishing || x.done));
}

export function hasStarted(post) {
  return Object.values(record(post?.state) ?? {}).some(networkStarted);
}

/** Networks of a post that are neither done nor failed. */
export function pendingNetworks(post) {
  const state = record(post.state) ?? {};
  return (post.networks ?? []).filter(n => !state[n]?.done && !state[n]?.error);
}

function mediaItem(m, i) {
  const item = typeof m === 'string' ? { url: m } : record(m);
  if (!item || typeof item.url !== 'string' || !item.url.trim()) throw new ValidationError(`media[${i}] needs a url.`);
  const url = item.url.trim();
  if (!isAbsoluteUrl(url) && !isLocalName(url)) {
    throw new ValidationError(`media[${i}]: "${url.slice(0, 80)}" must be an http(s) URL or a plain file name in the media folder (letters, digits, . _ -; jpg, jpeg, png, mp4, mov).`);
  }
  const kind = item.kind ?? kindOf(url);
  if (kind !== 'image' && kind !== 'video') throw new ValidationError(`media[${i}]: say whether it is an "image" or a "video" (kind).`);
  const alt = typeof item.alt === 'string' ? item.alt.slice(0, 1000) : '';
  return { url, kind, alt };
}

function urlOnly(x, what) {
  if (x == null || x === '') return null;
  const o = typeof x === 'string' ? { url: x } : record(x);
  const url = typeof o?.url === 'string' ? o.url.trim() : '';
  if (!url) return null;
  if (!isAbsoluteUrl(url) && !isLocalName(url)) throw new ValidationError(`${what} must be an http(s) URL or a plain file name in the media folder.`);
  return { url };
}

/**
 * Check and normalise post fields (for create, or the merged result of an edit).
 * -> { title, status, at, networks, format, media, cover, captions, tiktok }
 */
export function validatePost(input) {
  const p = record(input);
  if (!p) throw new ValidationError('The post must be a JSON object.');

  const networks = Array.isArray(p.networks) ? [...new Set(p.networks)] : [];
  if (!networks.length) throw new ValidationError('Pick at least one network (instagram, facebook, tiktok).');
  const unknown = networks.filter(n => !NETWORKS.includes(n));
  if (unknown.length) throw new ValidationError(`Unknown network: ${unknown.join(', ')}.`);

  if (!Array.isArray(p.media) || !p.media.length) throw new ValidationError('A post needs media (one video for a reel, or 1 to 10 images).');
  const media = p.media.map(mediaItem);
  const format = p.format ?? (media.length === 1 && media[0].kind === 'video' ? 'reel' : 'post');
  if (format !== 'reel' && format !== 'post') throw new ValidationError('format must be "reel" or "post".');
  if (format === 'reel') {
    if (media.length !== 1 || media[0].kind !== 'video') throw new ValidationError('A reel is exactly one video.');
  } else {
    if (media.length > 10) throw new ValidationError('A carousel takes at most 10 images.');
    if (media.some(m => m.kind !== 'image')) throw new ValidationError('A post (photo or carousel) takes images only; a video goes out as a reel.');
    if (networks.includes('tiktok') && media.some(m => !isJpeg(m.url))) throw new ValidationError('TikTok photo posts take JPEG images only (.jpg or .jpeg).');
  }

  const cover = urlOnly(p.cover, 'cover');
  if (cover && format !== 'reel') throw new ValidationError('A cover is only for reels.');
  if (cover && !isJpeg(cover.url)) throw new ValidationError('The cover must be a JPEG (.jpg or .jpeg).');

  const c = record(p.captions) ?? {};
  const captions = {};
  for (const n of NETWORKS) {
    if (c[n] == null) continue;
    if (typeof c[n] !== 'string') throw new ValidationError(`captions.${n} must be text.`);
    captions[n] = c[n];
  }
  captions.instagram ??= '';
  if (captions.instagram.length > LIMITS.instagram) throw new ValidationError(`The Instagram caption is ${captions.instagram.length} characters; the limit is 2200.`);
  if ((captions.facebook ?? '').length > LIMITS.facebook) throw new ValidationError('The Facebook caption is too long.');

  let tiktok;
  const t = record(p.tiktok);
  if (t) {
    tiktok = {};
    if (t.caption != null) {
      if (typeof t.caption !== 'string') throw new ValidationError('tiktok.caption must be text.');
      if (t.caption.length > (format === 'reel' ? 2200 : LIMITS.tiktok)) throw new ValidationError('The TikTok caption is too long.');
      if (t.caption) tiktok.caption = t.caption;
    }
    const video = urlOnly(t.video, 'tiktok.video');
    if (video) {
      if (format !== 'reel') throw new ValidationError('tiktok.video is only for reels.');
      if (kindOf(video.url) !== 'video') throw new ValidationError('tiktok.video must be an .mp4 or .mov file.');
      tiktok.video = video;
    }
    for (const flag of ['aiGenerated', 'brandOrganic', 'brandedContent']) {
      if (t[flag] == null) continue;
      if (typeof t[flag] !== 'boolean') throw new ValidationError(`tiktok.${flag} must be true or false.`);
      tiktok[flag] = t[flag];
    }
    if (t.privacyLevel != null && t.privacyLevel !== '') {
      if (!TIKTOK_PRIVACY_LEVELS.includes(t.privacyLevel)) throw new ValidationError(`tiktok.privacyLevel must be one of ${TIKTOK_PRIVACY_LEVELS.join(', ')}.`);
      tiktok.privacyLevel = t.privacyLevel;
    }
    if (!Object.keys(tiktok).length) tiktok = undefined;
  }

  let at = null;
  if (p.at != null && p.at !== '') {
    const ms = Date.parse(p.at);
    if (!Number.isFinite(ms)) throw new ValidationError('"at" must be a date-time (ISO 8601, for example 2027-01-05T17:00:00Z).');
    at = new Date(ms).toISOString();
  }

  const status = p.status ?? 'draft';
  if (!['draft', 'scheduled', 'paused'].includes(status)) throw new ValidationError('status must be draft, scheduled or paused here.');

  const firstLine = (captions.instagram || captions.facebook || tiktok?.caption || '').split('\n')[0].trim();
  const title = (typeof p.title === 'string' && p.title.trim() ? p.title.trim() : firstLine || 'Untitled').slice(0, 200);

  return { title, status, at, networks, format, media, cover, captions, tiktok };
}

/** What a post looks like to the UI and CLI: never anything secret (posts hold none, but be strict). */
export function publicPost(post) {
  return JSON.parse(JSON.stringify(post));
}
