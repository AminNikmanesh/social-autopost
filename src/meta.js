// Meta Graph API: posting to an Instagram professional account and a Facebook Page.
//
// Each step function moves one post one step further on one network and saves the
// network's state after every id Meta returns, before making the next call. So a
// crash, a timeout or a lost answer never makes a second post: the next run picks
// up from the saved ids.
//
// Instagram: a media container (reel, one image, or a carousel of child
// containers), polled until FINISHED, then media_publish, then the permalink.
// Facebook reel: video_reels start -> rupload (Meta fetches file_url) -> finish
// PUBLISHED -> optional cover thumbnail. Facebook photos: uploaded unpublished,
// then one /feed post; if /feed gets no answer the next run looks for the post on
// the Page instead of posting again.

import { readFile } from 'node:fs/promises';
import { isLocalName, localPath, publicUrl } from './media.js';
import { clip, record, scrub } from './util.js';

const TIMEOUT_MS = 30_000;
const STATUS_LOOKS = 6; // container status checks in one run, PAUSE_MS apart
const LOOKUP_WINDOW_MS = 15 * 60 * 1000; // how long a lost /feed answer is searched for
const TRANSIENT_CODES = new Set([1, 2, 4, 17, 32, 341, 613]);

/** Meta refused (with its reason) or did not answer (it may or may not have acted). */
export class MetaError extends Error {
  constructor(message, { transient = false, unanswered = false, code } = {}) {
    super(message);
    this.transient = transient;
    this.unanswered = unanswered;
    this.code = code;
  }
}

/**
 * A small Graph client. The token is swapped for the Page's own token when a Page
 * id is configured (a system-user token reaches the Page through it).
 * @param {{ config: object, fetch?: typeof fetch }} ctx
 */
export function createGraph({ config, fetch = globalThis.fetch }) {
  const { graphUrl, ruploadUrl, graphVersion, accessToken, pageId } = config.meta;
  const base = `${graphUrl}/${graphVersion}`;
  let token = accessToken;
  const hidden = [accessToken];
  const hide = text => scrub(text, hidden);

  // The token travels in the Authorization header, never in a URL or body.
  // publish: the call creates a post. Then a server error, a timeout or an
  // unreadable answer counts as "no answer" (the post may have gone out).
  async function call(method, path, params = {}, { publish = false } = {}) {
    let res;
    const auth = { authorization: `Bearer ${token}` };
    try {
      if (method === 'GET') {
        const q = new URLSearchParams(params).toString();
        res = await fetch(`${base}/${path}${q ? `?${q}` : ''}`, { headers: auth, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } else {
        res = await fetch(`${base}/${path}`, {
          method: 'POST',
          headers: { ...auth, 'content-type': 'application/json' },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      }
    } catch {
      throw new MetaError("Meta didn't answer.", { transient: true, unanswered: true });
    }
    const parsed = record(await res.json().catch(() => null));
    if (publish && (res.status >= 500 || res.status === 408 || !parsed)) {
      throw new MetaError(`Meta gave no usable answer (HTTP ${res.status}).`, { transient: true, unanswered: true });
    }
    const json = parsed ?? {};
    const e = record(json.error);
    if (!res.ok || e) {
      const code = Number(e?.code);
      const transient = res.status >= 500 || res.status === 429 || e?.is_transient === true || TRANSIENT_CODES.has(code);
      const said = typeof e?.message === 'string' ? e.message : `HTTP ${res.status}`;
      const more = typeof e?.error_user_msg === 'string' ? ` ${e.error_user_msg}` : '';
      const tail = Number.isFinite(code) ? ` (code ${code})` : '';
      throw new MetaError(clip(hide(`Meta said: ${said}${more}${tail}`)), { transient, code: Number.isFinite(code) ? code : undefined });
    }
    return json;
  }

  return {
    hide,
    get secrets() {
      return [...hidden];
    },
    /** Swap the configured token for the Page's own token (a Page token gives itself). */
    async usePageToken() {
      if (!pageId) return;
      const page = await call('GET', pageId, { fields: 'access_token' });
      if (typeof page.access_token === 'string' && page.access_token) {
        token = page.access_token;
        hidden.push(token);
      }
    },
    get: (path, params) => call('GET', path, params),
    post: (path, params) => call('POST', path, params),
    /** A POST that creates a post: an unclear answer counts as "no answer". */
    publish: (path, params) => call('POST', path, params, { publish: true }),

    /** Facebook reels: ask Meta to fetch the video file itself (rupload with file_url). */
    async uploadFromUrl(videoId, url) {
      let res;
      try {
        res = await fetch(`${ruploadUrl}/video-upload/${graphVersion}/${videoId}`, {
          method: 'POST',
          headers: { authorization: `OAuth ${token}`, file_url: url },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        // Fetching the same file again for the same video is harmless.
        throw new MetaError("Meta didn't answer the upload.", { transient: true });
      }
      const json = record(await res.json().catch(() => null)) ?? {};
      if (!res.ok || json.success !== true) {
        const said = record(json.debug_info)?.message ?? record(json.error)?.message;
        throw new MetaError(clip(hide(`Meta couldn't fetch the video: ${typeof said === 'string' ? said : `HTTP ${res.status}`}`)), {
          transient: res.status >= 500 || res.status === 429,
        });
      }
    },

    /** A Facebook video's preferred thumbnail. Meta takes it only as an uploaded file. */
    async uploadThumbnail(videoId, coverUrlOrName) {
      let bytes;
      try {
        if (isLocalName(coverUrlOrName)) {
          bytes = await readFile(localPath(coverUrlOrName, config));
        } else {
          const res = await fetch(publicUrl(coverUrlOrName, config), { signal: AbortSignal.timeout(TIMEOUT_MS) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          bytes = Buffer.from(await res.arrayBuffer());
        }
      } catch {
        throw new MetaError("The cover picture couldn't be read.", { transient: false });
      }
      const form = new FormData();
      form.append('source', new Blob([bytes], { type: 'image/jpeg' }), 'cover.jpg');
      form.append('is_preferred', 'true');
      let res;
      try {
        res = await fetch(`${base}/${videoId}/thumbnails`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch {
        throw new MetaError("Meta didn't answer the cover upload.", { transient: true, unanswered: true });
      }
      const json = record(await res.json().catch(() => null)) ?? {};
      const e = record(json.error);
      if (!res.ok || e) {
        const said = typeof e?.message === 'string' ? e.message : `HTTP ${res.status}`;
        throw new MetaError(clip(hide(`Meta refused the cover: ${said}`)), { transient: res.status >= 500 || res.status === 429 });
      }
    },
  };
}

const idOf = (json, what) => {
  const id = json.id ?? json.video_id;
  if (typeof id !== 'string' && typeof id !== 'number') throw new MetaError(`Meta gave no id for ${what}.`);
  return String(id);
};

export const isReel = post => post.format === 'reel' || (post.media?.length === 1 && post.media[0].kind === 'video');

/**
 * One step further on Instagram.
 * @param {ReturnType<typeof createGraph>} g
 * @param {{ config: object, pause: () => Promise<void>, now: () => number }} ctx
 * @param {object} post
 * @param {object} s       the saved Instagram state
 * @param {(s: object) => Promise<void>} save
 */
export async function instagramStep(g, ctx, post, s, save) {
  const { config, pause } = ctx;
  const ig = config.meta.igId;
  const caption = post.captions?.instagram ?? '';
  const statusOf = async id => String((await g.get(id, { fields: 'status_code' })).status_code ?? '');
  const url = m => publicUrl(m.url, config);

  if (!s.container) {
    let made;
    const [first] = post.media;
    if (isReel(post)) {
      made = await g.post(`${ig}/media`, {
        media_type: 'REELS',
        video_url: url(first),
        caption,
        share_to_feed: true,
        cover_url: post.cover?.url ? publicUrl(post.cover.url, config) : undefined,
      });
    } else if (post.media.length === 1) {
      made = await g.post(`${ig}/media`, { image_url: url(first), caption, alt_text: first.alt || undefined });
    } else {
      if (!s.children) {
        const children = [];
        for (const m of post.media) {
          const child = m.kind === 'video'
            ? await g.post(`${ig}/media`, { media_type: 'VIDEO', video_url: url(m), is_carousel_item: true })
            : await g.post(`${ig}/media`, { image_url: url(m), is_carousel_item: true, alt_text: m.alt || undefined });
          children.push(idOf(child, 'a carousel item'));
        }
        s = { ...s, children };
        await save(s);
      }
      // Every item must be ready before the carousel container is made.
      for (let i = 0; ; i++) {
        const all = await Promise.all(s.children.map(statusOf));
        const bad = all.find(x => x === 'ERROR' || x === 'EXPIRED');
        if (bad) {
          // A dead item can never be used: forget the items so a retry starts clean.
          s = { ...s, children: undefined };
          await save(s);
          throw new MetaError(`Instagram couldn't use a carousel item (${bad}).`);
        }
        if (all.every(x => x === 'FINISHED')) break;
        if (i >= STATUS_LOOKS - 1) return s; // the next run looks again
        await pause();
      }
      made = await g.post(`${ig}/media`, { media_type: 'CAROUSEL', children: s.children.join(','), caption });
    }
    s = { ...s, container: idOf(made, 'the container') };
    await save(s);
  }

  for (let i = 0; ; i++) {
    const status = await statusOf(s.container);
    if (status === 'PUBLISHED') {
      // An earlier run published it and its answer was lost.
      s = { ...s, done: true };
      await save(s);
      return s;
    }
    if (status === 'FINISHED') break;
    if (status === 'ERROR' || status === 'EXPIRED') {
      // A dead container can never be published: forget it so a retry makes a new one.
      s = { ...s, container: undefined, children: undefined };
      await save(s);
      throw new MetaError(`Instagram couldn't use the media (${status}).`);
    }
    if (i >= STATUS_LOOKS - 1) return s; // still IN_PROGRESS (a reel can take minutes)
    await pause();
  }

  const out = await g.post(`${ig}/media_publish`, { creation_id: s.container });
  s = { ...s, id: idOf(out, 'the published post') };
  await save(s);
  const link = await g.get(s.id, { fields: 'permalink' }).then(
    j => (typeof j.permalink === 'string' ? j.permalink : undefined),
    () => undefined,
  );
  s = { ...s, link, done: true };
  await save(s);
  return s;
}

/** One step further on the Facebook Page. Same arguments as instagramStep. */
export async function facebookStep(g, ctx, post, s, save) {
  const { config, now } = ctx;
  const page = config.meta.pageId;
  const caption = post.captions?.facebook || post.captions?.instagram || '';

  if (isReel(post)) {
    if (!s.video) {
      s = { ...s, video: idOf(await g.post(`${page}/video_reels`, { upload_phase: 'start' }), 'the reel') };
      await save(s);
    }
    if (!s.uploaded) {
      await g.uploadFromUrl(s.video, publicUrl(post.media[0].url, config));
      s = { ...s, uploaded: true };
      await save(s);
    }
    // Finishing the same video again cannot make a second reel.
    await g.post(`${page}/video_reels`, { upload_phase: 'finish', video_id: s.video, video_state: 'PUBLISHED', description: caption });
    // The cover. The reel is out either way: a refused cover is kept as 'failed'.
    if (post.cover?.url && !s.cover) {
      const result = await g.uploadThumbnail(s.video, post.cover.url).then(
        () => 'set',
        e => {
          if (e instanceof MetaError && e.transient) throw e; // busy: try again next run
          return 'failed';
        },
      );
      s = { ...s, cover: result };
      await save(s);
    }
    s = { ...s, id: s.video, link: `https://www.facebook.com/reel/${s.video}`, done: true };
    await save(s);
    return s;
  }

  if (post.media.some(m => m.kind !== 'image')) throw new MetaError('A Facebook post with a video can only be posted as a reel.');

  // An earlier /feed call got no answer: is the post on the Page?
  if (s.publishing) {
    const tried = Date.parse(s.publishing);
    const since = Math.floor(tried / 1000) - 120;
    const list = await g.get(`${page}/posts`, { fields: 'id,message,permalink_url', since: String(since), limit: '25' });
    const found = (Array.isArray(list.data) ? list.data : [])
      .map(record)
      .find(p => typeof p?.message === 'string' && p.message.trim() === caption.trim());
    if (found) {
      s = { ...s, publishing: undefined, id: String(found.id), link: typeof found.permalink_url === 'string' ? found.permalink_url : undefined, done: true };
      await save(s);
      return s;
    }
    // Meta can take a moment to list a new post: look again next run.
    if (now() - tried < LOOKUP_WINDOW_MS) return s;
    throw new MetaError("A try to post on the Page got no answer and the post isn't on the Page. Check the Page; if the post isn't there, retry with \"repost\".");
  }

  if (!s.photos) {
    const photos = [];
    for (const m of post.media) {
      photos.push(idOf(await g.post(`${page}/photos`, { url: publicUrl(m.url, config), published: false, alt_text_custom: m.alt || undefined }), 'a photo'));
    }
    s = { ...s, photos };
    await save(s);
  }

  s = { ...s, publishing: new Date(now()).toISOString() };
  await save(s);
  let out;
  try {
    out = await g.publish(`${page}/feed`, { message: caption, attached_media: s.photos.map(id => ({ media_fbid: id })) });
  } catch (e) {
    // Meta answered no: nothing went out. No answer: it may have, so keep `publishing`.
    if (e instanceof MetaError && !e.unanswered) {
      s = { ...s, publishing: undefined };
      await save(s);
    }
    throw e;
  }
  s = { ...s, publishing: undefined, id: idOf(out, 'the post') };
  await save(s);
  const link = await g.get(s.id, { fields: 'permalink_url' }).then(
    j => (typeof j.permalink_url === 'string' ? j.permalink_url : undefined),
    () => undefined,
  );
  s = { ...s, link, done: true };
  await save(s);
  return s;
}

/**
 * What the token reaches: Pages (names, ids), the linked Instagram account,
 * granted permissions and Instagram's publishing limit. Never a token.
 */
export async function metaCheck({ config, fetch = globalThis.fetch }) {
  const { accessToken, pageId, igId } = config.meta;
  const out = {
    configured: Boolean(accessToken),
    instagram: Boolean(accessToken && igId),
    facebook: Boolean(accessToken && pageId),
    pageId: pageId || null,
    instagramId: igId || null,
  };
  if (!accessToken) return out;
  const g = createGraph({ config, fetch });
  const fields = 'id,name,instagram_business_account{id,username}';
  const pageOf = p => {
    const ig = record(p.instagram_business_account);
    return { id: p.id ?? null, name: p.name ?? null, instagram: ig ? { id: ig.id ?? null, username: ig.username ?? null } : null };
  };
  try {
    // A system user's or a person's token: the Pages it reaches.
    const list = await g.get('me/accounts', { fields });
    out.pages = (Array.isArray(list.data) ? list.data : []).map(record).filter(Boolean).map(pageOf);
  } catch {
    // A Page's own token: that Page.
    try {
      out.pages = [pageOf(await g.get('me', { fields }))];
    } catch (e) {
      out.error = e instanceof Error ? g.hide(e.message) : 'Meta refused.';
      return out;
    }
  }
  if (pageId && out.pages && !out.pages.some(p => String(p.id) === pageId)) {
    out.warning = 'META_PAGE_ID is not among the Pages this token reaches.';
  }
  try {
    const list = await g.get('me/permissions');
    out.permissions = (Array.isArray(list.data) ? list.data : [])
      .map(record)
      .filter(p => p?.status === 'granted' && typeof p.permission === 'string')
      .map(p => p.permission);
  } catch {
    // A Page token has no permission list; that's fine.
  }
  if (igId) {
    try {
      await g.usePageToken();
      const limit = await g.get(`${igId}/content_publishing_limit`, { fields: 'config,quota_usage' });
      out.instagramLimit = limit.data ?? limit;
    } catch (e) {
      out.instagramLimitError = e instanceof Error ? g.hide(e.message) : 'Meta refused.';
    }
  }
  return out;
}
