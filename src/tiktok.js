// TikTok API for Business, Accounts API (business-api.tiktok.com, open_api/v1.3):
// lets a business publish to its own TikTok account.
//
// Connecting: the account owner opens the app's authorization URL (with a signed
// state this server made); TikTok redirects to TIKTOK_REDIRECT_URI with an
// auth_code, which is exchanged for an access token (about a day) and a refresh
// token (about a year). Both are kept sealed in tokens.json.
//
// Posting: /business/video/publish/ (a reel) or /business/photo/publish/ (JPEG
// photos) answers a share id; /business/publish/status/ is then polled until
// PUBLISH_COMPLETE (or FAILED). `publishing` is saved before the publish call and
// the share id right after, so a call whose answer was lost is never repeated
// blindly. TikTok reports errors as HTTP 200 with code != 0.

import { makeState, stateNonce } from './crypto.js';
import { tiktokCaption } from './caption.js';
import { isJpeg, publicUrl } from './media.js';
import { isReel } from './meta.js';
import { clip, record, scrub } from './util.js';

const TIMEOUT_MS = 30_000;
const REFRESH_EARLY_MS = 10 * 60 * 1000; // refresh the access token 10 min before it runs out
const NO_ID_WAIT_MS = 15 * 60 * 1000; // PUBLISH_COMPLETE without post ids: wait this long for them
const TRANSIENT_CODES = new Set([40016, 40100, 40200, 40201, 40202, 40902, 50000, 50002, 60001]);
const RECONNECT_CODES = new Set([40103, 40107, 40131]);

export class TikTokError extends Error {
  constructor(message, { transient = false, unanswered = false, code } = {}) {
    super(message);
    this.transient = transient;
    this.unanswered = unanswered;
    this.code = code;
  }
}

export const tiktokConfigured = config => Boolean(config.tiktok.appId && config.tiktok.appSecret);

/**
 * One API call. Throws TikTokError; secrets in `hide` (plus the token and app secret) are scrubbed.
 * publish: the call creates a post. Then a server error, a timeout or an unreadable
 * answer counts as "no answer" (the post may have gone out).
 */
async function call(ctx, method, path, { token, query, body, hide = [], publish = false } = {}) {
  const { config, fetch = globalThis.fetch } = ctx;
  const base = `${config.tiktok.apiUrl}/open_api/v1.3`;
  const secrets = [...hide, token, config.tiktok.appSecret];
  let res;
  try {
    res = await fetch(`${base}${path}${query ? `?${new URLSearchParams(query)}` : ''}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { 'access-token': token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new TikTokError("TikTok didn't answer.", { transient: true, unanswered: true });
  }
  const json = record(await res.json().catch(() => null));
  const code = Number(json?.code);
  if (publish && (res.status >= 500 || res.status === 408 || !json)) {
    throw new TikTokError(`TikTok gave no usable answer (HTTP ${res.status}).`, { transient: true, unanswered: true });
  }
  if (!res.ok || !json || code !== 0) {
    const said = typeof json?.message === 'string' ? json.message : `HTTP ${res.status}`;
    const transient = res.status >= 500 || res.status === 429 || TRANSIENT_CODES.has(code);
    const tail = Number.isFinite(code) ? ` (code ${code})` : '';
    throw new TikTokError(clip(scrub(`TikTok said: ${said}${tail}`, secrets)), { transient, code: Number.isFinite(code) ? code : undefined });
  }
  return record(json.data) ?? {};
}

// ---- tokens

async function loadKeys(ctx) {
  const k = await ctx.store.getTokens('tiktok');
  if (!k || typeof k.access !== 'string' || typeof k.refresh !== 'string' || typeof k.openId !== 'string') return null;
  return k;
}

function keysFrom(data, now, before) {
  const { access_token: access, refresh_token: refresh, open_id: openId, expires_in: life, refresh_token_expires_in: refreshLife } = data;
  if (typeof access !== 'string' || !access) throw new TikTokError('TikTok gave no access token.');
  return {
    access,
    accessUntil: now + (Number(life) > 0 ? Number(life) : 86400) * 1000,
    refresh: typeof refresh === 'string' && refresh ? refresh : before?.refresh,
    refreshUntil: Number(refreshLife) > 0 ? now + Number(refreshLife) * 1000 : before?.refreshUntil ?? now + 365 * 86400000,
    openId: typeof openId === 'string' && openId ? openId : before?.openId,
    username: before?.username,
  };
}

/** A usable access token, refreshed (and the rotated refresh token saved) when close to expiry. */
export async function freshKeys(ctx, now) {
  if (!tiktokConfigured(ctx.config)) throw new TikTokError('TikTok is not set up (TIKTOK_APP_ID, TIKTOK_APP_SECRET).');
  const k = await loadKeys(ctx);
  if (!k) throw new TikTokError('The TikTok account is not connected. Connect it from Settings or with `social-autopost tiktok-link`.');
  if (k.accessUntil - REFRESH_EARLY_MS > now) return k;
  if (k.refreshUntil <= now) throw new TikTokError('The TikTok connection ran out (it lasts about a year). Connect the TikTok account again.');
  let data;
  try {
    data = await call(ctx, 'POST', '/tt_user/oauth2/refresh_token/', {
      body: { client_id: ctx.config.tiktok.appId, client_secret: ctx.config.tiktok.appSecret, grant_type: 'refresh_token', refresh_token: k.refresh },
      hide: [k.refresh, k.access],
    });
  } catch (e) {
    if (e instanceof TikTokError && RECONNECT_CODES.has(e.code)) {
      throw new TikTokError('TikTok no longer accepts the saved connection (disconnected, or it expired). Connect the TikTok account again.');
    }
    throw e;
  }
  const next = keysFrom(data, now, k);
  // Saved before it is used: the old refresh token may already be dead.
  await ctx.store.putTokens('tiktok', next);
  return next;
}

// ---- connecting

/** The redirect URI used in the code exchange: TIKTOK_REDIRECT_URI, else the one inside TIKTOK_AUTH_URL. */
export function redirectUriOf(config) {
  if (config.tiktok.redirectUri) return config.tiktok.redirectUri;
  try {
    return new URL(config.tiktok.authUrl).searchParams.get('redirect_uri') || undefined;
  } catch {
    return undefined;
  }
}

const validAuthUrl = config => {
  try {
    const u = new URL(config.tiktok.authUrl);
    return u.protocol === 'https:' && /(^|\.)tiktok\.com$/i.test(u.hostname) ? u : null;
  } catch {
    return null;
  }
};

/**
 * The authorization link with a one-time signed state (valid 24 h, kept in the
 * store until used), or null when not set up.
 */
export function connectLink(config, store, now = Date.now()) {
  if (!tiktokConfigured(config) || !config.tiktok.authUrl) return null;
  const u = validAuthUrl(config);
  if (!u) return null;
  const state = makeState(config.appSecret, now);
  store.addOAuthState(state.split('.')[1], now);
  u.searchParams.set('state', state);
  return u.toString();
}

/** Check a returned state and use it up: true only once per link. */
export function takeState(config, store, state, now = Date.now()) {
  const nonce = stateNonce(config.appSecret, state, now);
  return Boolean(nonce && store.takeOAuthState(nonce, now));
}

/**
 * The auth code from what the user pasted: { code } (a raw code) or { url } (the
 * whole redirect URL, whose state must verify and is used up). Throws TikTokError.
 */
export function codeFromInput(input, config, store, now = Date.now()) {
  const raw = record(input) ?? {};
  let code = typeof raw.code === 'string' ? raw.code.trim() : '';
  let url = typeof raw.url === 'string' ? raw.url.trim() : '';
  // A pasted URL in the code box works too.
  if (!url && /^https?:\/\//i.test(code)) {
    url = code;
    code = '';
  }
  if (url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      throw new TikTokError("That doesn't look like a URL. Paste the whole address TikTok sent you to.");
    }
    if (u.searchParams.get('error')) throw new TikTokError(`TikTok said: ${clip(u.searchParams.get('error_description') || u.searchParams.get('error'), 200)}`);
    if (!takeState(config, store, u.searchParams.get('state'), now)) {
      throw new TikTokError('The link has expired, was already used, or was not made by this app. Get a new connect link and try again.');
    }
    code = u.searchParams.get('auth_code') || u.searchParams.get('code') || '';
  }
  if (!code || code.length > 2000 || /\s/.test(code)) throw new TikTokError('No authorization code found.');
  return code;
}

/** Exchange an auth code for tokens and keep them sealed. -> { connected, username } */
export async function exchangeCode(ctx, code, now = Date.now()) {
  if (!tiktokConfigured(ctx.config)) throw new TikTokError('TikTok is not set up (TIKTOK_APP_ID, TIKTOK_APP_SECRET).');
  const body = { client_id: ctx.config.tiktok.appId, client_secret: ctx.config.tiktok.appSecret, grant_type: 'authorization_code', auth_code: code };
  const redirect = redirectUriOf(ctx.config);
  if (redirect) body.redirect_uri = redirect;
  const data = await call(ctx, 'POST', '/tt_user/oauth2/token/', { body, hide: [code] });
  if (typeof data.refresh_token !== 'string' || typeof data.open_id !== 'string') throw new TikTokError('TikTok gave no refresh token.');
  const k = keysFrom(data, now);
  try {
    const who = await call(ctx, 'GET', '/business/get/', {
      token: k.access,
      query: { business_id: k.openId, fields: JSON.stringify(['username', 'display_name']) },
      hide: [k.refresh],
    });
    if (typeof who.username === 'string') k.username = who.username;
  } catch {
    // The username is only for links; posting works without it.
  }
  await ctx.store.putTokens('tiktok', k);
  return { connected: true, username: k.username ?? null };
}

// ---- posting

/**
 * The disclosure and privacy settings for one post: post.tiktok.<x> when set,
 * else the config defaults (TIKTOK_AI_GENERATED, TIKTOK_BRAND_ORGANIC,
 * TIKTOK_BRANDED_CONTENT, TIKTOK_PRIVACY_LEVEL).
 */
export function tiktokOptions(post, config) {
  const t = post?.tiktok ?? {};
  const d = config.tiktok;
  const pick = (x, fallback) => (typeof x === 'boolean' ? x : Boolean(fallback));
  return {
    aiGenerated: pick(t.aiGenerated, d.aiGenerated),
    brandOrganic: pick(t.brandOrganic, d.brandOrganic),
    brandedContent: pick(t.brandedContent, d.brandedContent),
    privacyLevel: t.privacyLevel || d.privacyLevel || 'PUBLIC_TO_EVERYONE',
  };
}

/**
 * One step further on TikTok.
 * @param {{ config: object, store: object, fetch?: typeof fetch, now: () => number }} ctx
 */
export async function tiktokStep(ctx, post, s, save) {
  const { config, now } = ctx;
  const k = await freshKeys(ctx, now());
  const caption = tiktokCaption(post);
  const reel = isReel(post);
  const opts = tiktokOptions(post, config);

  if (!s.share) {
    // A publish call whose answer never came: it may be out. Never post blindly again.
    if (s.publishing) {
      throw new TikTokError("A try to post on TikTok got no answer. Check the TikTok account; if the post isn't there, retry with \"repost\".");
    }
    const files = reel && post.tiktok?.video?.url ? [post.tiktok.video] : post.media;
    if (!reel && files.some(m => m.kind !== 'image')) throw new TikTokError('TikTok photo posts take images only.');
    const urls = files.map(m => publicUrl(m.url, config));
    if (!reel && urls.some(u => !isJpeg(u))) throw new TikTokError('TikTok photo posts take JPEG images only.');
    let path;
    let body;
    if (reel) {
      path = '/business/video/publish/';
      body = {
        business_id: k.openId,
        video_url: urls[0],
        post_info: {
          caption: caption.slice(0, 2200),
          is_brand_organic: opts.brandOrganic,
          is_branded_content: opts.brandedContent,
          disable_comment: false,
          disable_duet: false,
          disable_stitch: false,
          is_ai_generated: opts.aiGenerated,
        },
      };
    } else {
      path = '/business/photo/publish/';
      body = {
        business_id: k.openId,
        photo_images: urls.slice(0, 35),
        photo_cover_index: 0,
        post_info: {
          privacy_level: opts.privacyLevel,
          title: caption.split('\n')[0].trim().slice(0, 90),
          caption: caption.slice(0, 4000),
          auto_add_music: false,
          is_brand_organic: opts.brandOrganic,
          is_branded_content: opts.brandedContent,
          disable_comment: false,
        },
      };
      // The AI-generated label is sent for photos only when set.
      if (opts.aiGenerated) body.post_info.is_ai_generated = true;
    }
    s = { ...s, publishing: new Date(now()).toISOString() };
    await save(s);
    let data;
    try {
      data = await call(ctx, 'POST', path, { token: k.access, body, hide: [k.refresh], publish: true });
    } catch (e) {
      // TikTok answered no: nothing went out. No answer: it may have, so keep `publishing`.
      if (e instanceof TikTokError && !e.unanswered) {
        s = { ...s, publishing: undefined };
        await save(s);
      }
      throw e;
    }
    if (typeof data.share_id !== 'string' || !data.share_id) {
      throw new TikTokError("TikTok gave no share id. Check the TikTok account before posting again.");
    }
    s = { ...s, publishing: undefined, share: data.share_id };
    await save(s);
  }

  const d = await call(ctx, 'GET', '/business/publish/status/', { token: k.access, query: { business_id: k.openId, publish_id: s.share }, hide: [k.refresh] });
  const status = String(d.status ?? '');
  if (status === 'FAILED') throw new TikTokError(`TikTok couldn't post it (${clip(String(d.reason ?? 'no reason given'), 100)}).`);
  if (status === 'SEND_TO_USER_INBOX') throw new TikTokError('TikTok put it in the account\'s drafts instead: post it from the TikTok app.');
  if (status !== 'PUBLISH_COMPLETE') return s; // still processing: the next run looks again

  const ids = Array.isArray(d.post_ids) ? d.post_ids.filter(x => typeof x === 'string' || typeof x === 'number').map(String) : [];
  const profile = k.username ? `https://www.tiktok.com/@${k.username}` : undefined;
  if (!ids.length) {
    // Out, but the post id appears only once it is public (can take minutes).
    const since = s.completeAt ? Date.parse(s.completeAt) : now();
    if (now() - since < NO_ID_WAIT_MS) {
      if (!s.completeAt) {
        s = { ...s, completeAt: new Date(since).toISOString() };
        await save(s);
      }
      return s;
    }
    s = { ...s, done: true, link: profile };
    await save(s);
    return s;
  }
  const kind = reel ? 'video' : 'photo';
  s = { ...s, completeAt: undefined, id: ids[0], link: profile ? `${profile}/${kind}/${ids[0]}` : undefined, done: true };
  await save(s);
  return s;
}

// ---- check and media verification

/** The property TikTok verifies: the domain of PUBLIC_MEDIA_BASE_URL, or its URL prefix. */
export function mediaProperty(config, { prefix = false } = {}) {
  if (!config.publicMediaBaseUrl) return null;
  let u;
  try {
    u = new URL(config.publicMediaBaseUrl);
  } catch {
    return null;
  }
  return prefix
    ? { url: `${u.origin}${u.pathname.replace(/\/+$/, '')}/`, property_type: 2 }
    : { url: u.hostname, property_type: 1 };
}

const PROPERTY_STATUS = ['waiting for verification', 'verified', 'not verified yet: check the DNS record or file, then verify again'];

/**
 * Set up? connected? until when? plus a fresh connect link. With { verify: true }
 * also runs TikTok's domain / URL-prefix verification for PUBLIC_MEDIA_BASE_URL
 * (adds the property if new, asks TikTok to verify, reports the record to add).
 * Never returns a token.
 */
export async function tiktokCheck(ctx, { verify = false, prefix = false, now = Date.now() } = {}) {
  const { config } = ctx;
  const out = { setUp: tiktokConfigured(config), connected: false };
  if (!out.setUp) return out;
  try {
    const k = await loadKeys(ctx);
    if (k) Object.assign(out, { connected: true, username: k.username ?? null, connectedUntil: new Date(k.refreshUntil).toISOString() });
  } catch (e) {
    out.error = e instanceof Error ? clip(e.message) : 'Could not read the saved tokens.';
  }
  out.redirectUri = redirectUriOf(config) ?? null;
  // No link here: each link carries a one-time state (connectLink, GET /api/tiktok/link).
  if (!validAuthUrl(config)) out.linkProblem = 'TIKTOK_AUTH_URL (the app\'s authorization URL on business-api.tiktok.com / www.tiktok.com) is missing or not an https TikTok URL.';
  if (!verify) return out;

  const meta = mediaProperty(config, { prefix });
  if (!meta) {
    out.propertyError = 'PUBLIC_MEDIA_BASE_URL is not set, so there is no domain or URL prefix to verify.';
    return out;
  }
  const auth = { app_id: config.tiktok.appId, secret: config.tiktok.appSecret };
  const info = d => record(d.url_property_info) ?? {};
  try {
    const list = await call(ctx, 'GET', '/business/property/list/', { query: { app_id: config.tiktok.appId, secret: config.tiktok.appSecret } });
    const known = (Array.isArray(list.url_property_info_list) ? list.url_property_info_list : [])
      .map(record)
      .find(p => p?.url === meta.url && Number(p.property_type ?? meta.property_type) === meta.property_type);
    let p = known ?? info(await call(ctx, 'POST', '/business/property/add/', { body: { ...auth, url_property_meta: meta } }));
    if (Number(p.property_status) !== 1) {
      // Until the record is in place TikTok answers "Verification failed"; keep what
      // list/add said (it carries the record to add) and report why.
      try {
        p = { ...p, ...info(await call(ctx, 'POST', '/business/property/verify/', { body: { ...auth, url_property_meta: meta } })) };
      } catch (e) {
        out.verifyError = e instanceof Error ? e.message : 'TikTok refused.';
      }
    }
    const status = Number(p.property_status);
    const verified = status === 1;
    out.property = {
      url: meta.url,
      type: meta.property_type === 1 ? 'domain' : 'url-prefix',
      status: PROPERTY_STATUS[status] ?? `status ${status}`,
      verified,
    };
    if (!verified) {
      out.property.howTo = meta.property_type === 1
        ? { dnsTxtRecord: { name: meta.url, content: p.signature ?? null } }
        : { file: { name: p.file_name || null, content: p.signature ?? null, placeAt: meta.url } };
    }
  } catch (e) {
    out.propertyError = e instanceof Error ? e.message : 'TikTok refused.';
  }
  return out;
}
