// Settings from a .env file (a tiny parser, no dependency) and the environment.
// Values already in the environment win over the file.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiTokenFor } from './crypto.js';

export class ConfigError extends Error {}

export const TIKTOK_PRIVACY_LEVELS = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'];

const MAKE_SECRET = `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`;

/** Parse KEY=VALUE lines. Supports comments, "export ", single/double quotes and \n in double quotes. */
export function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (/^"/.test(value)) {
      const end = value.indexOf('"', 1);
      value = (end > 0 ? value.slice(1, end) : value.slice(1)).replace(/\\n/g, '\n');
    } else if (/^'/.test(value)) {
      const end = value.indexOf("'", 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    out[m[1]] = value;
  }
  return out;
}

/**
 * The machine's time zone. Some Node builds (seen on Windows) report none, so try TZ next,
 * then a fixed zone from the current UTC offset (for example Etc/GMT+8 for UTC-8; it does not
 * follow daylight saving, so `guessed` is true and the app asks for TIMEZONE in .env).
 * @returns {{ zone: string, guessed: boolean }}
 */
export function machineZone({ env = process.env, resolved, offsetMinutes = new Date().getTimezoneOffset() } = {}) {
  if (resolved === undefined) {
    try { resolved = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { resolved = ''; }
  }
  if (validTimeZone(resolved)) return { zone: resolved, guessed: false };
  if (validTimeZone(env.TZ)) return { zone: env.TZ, guessed: false };
  if (offsetMinutes === 0) return { zone: 'UTC', guessed: true };
  if (Number.isInteger(offsetMinutes) && offsetMinutes % 60 === 0 && Math.abs(offsetMinutes) <= 720) {
    const hours = offsetMinutes / 60; // getTimezoneOffset is positive west of UTC, like Etc/GMT+N
    return { zone: `Etc/GMT${hours > 0 ? '+' : '-'}${Math.abs(hours)}`, guessed: true };
  }
  return { zone: 'UTC', guessed: true };
}

/**
 * A fixed offset written the way people write it ("UTC-7", "GMT+5:30", "-07:00") as a zone
 * name Intl knows: Etc/GMT+7 for whole hours (note the flipped sign), "+05:30" otherwise.
 * Anything else comes back trimmed and unchanged.
 */
export function normalizeTimeZone(tz) {
  if (typeof tz !== 'string') return tz;
  const name = tz.trim();
  const m = /^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(name);
  if (!m) return name;
  const hours = Number(m[2]);
  const minutes = Number(m[3] || 0);
  if (hours > 14 || minutes > 59) return name;
  if (minutes === 0) {
    if (hours === 0) return 'UTC';
    return `Etc/GMT${m[1] === '+' ? '-' : '+'}${hours}`;
  }
  return `${m[1]}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

export function validTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// The app's own folder. .env, data/ and media/ are found from here (or from
// SOCIAL_AUTOPOST_HOME), so the CLI works from any working directory, as it
// does when Claude runs it as a skill.
export const APP_HOME = fileURLToPath(new URL('..', import.meta.url));

const trimSlash = s => String(s).replace(/\/+$/, '');

/**
 * Build the config object.
 * @param {{ env?: Record<string,string|undefined>, cwd?: string, envFile?: string|false, requireSecret?: boolean }} [opts]
 */
export function loadConfig({ env = process.env, cwd = env.SOCIAL_AUTOPOST_HOME || APP_HOME, envFile, requireSecret = true } = {}) {
  let fileVars = {};
  if (envFile !== false) {
    const path = resolve(cwd, envFile || '.env');
    if (existsSync(path)) fileVars = parseEnv(readFileSync(path, 'utf8'));
  }
  const get = key => {
    const v = env[key] !== undefined && env[key] !== '' ? env[key] : fileVars[key];
    return typeof v === 'string' ? v.trim() : '';
  };

  const appSecret = get('APP_SECRET');
  if (requireSecret && !appSecret) {
    throw new ConfigError(`APP_SECRET is not set. Make one and put it in .env as APP_SECRET=<value>:\n  ${MAKE_SECRET}`);
  }
  if (requireSecret && appSecret.length < 32) {
    throw new ConfigError(`APP_SECRET is too short (use at least 32 random characters). Make one with:\n  ${MAKE_SECRET}`);
  }

  const port = Number(get('PORT') || 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('PORT must be a number between 0 and 65535.');
  const tick = Number(get('TICK_SECONDS') || 60);
  const detected = get('TIMEZONE') ? null : machineZone({ env });
  const timezone = get('TIMEZONE') ? normalizeTimeZone(get('TIMEZONE')) : detected.zone;
  if (!validTimeZone(timezone)) throw new ConfigError(`TIMEZONE "${get('TIMEZONE')}" is not a known time zone. Use an IANA name (for example Europe/Berlin) or a fixed offset (for example UTC-7).`);
  const publicBase = get('PUBLIC_MEDIA_BASE_URL');
  if (publicBase && !/^https:\/\//i.test(publicBase) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(publicBase)) {
    throw new ConfigError('PUBLIC_MEDIA_BASE_URL must start with https:// (plain http is accepted only for localhost, for testing).');
  }
  const publicPort = get('PUBLIC_PORT') ? Number(get('PUBLIC_PORT')) : null;
  if (publicPort !== null && (!Number.isInteger(publicPort) || publicPort < 0 || publicPort > 65535)) throw new ConfigError('PUBLIC_PORT must be a number between 0 and 65535.');
  const flag = (key, fallback) => {
    const v = get(key).toLowerCase();
    if (!v) return fallback;
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off'].includes(v)) return false;
    throw new ConfigError(`${key} must be true or false.`);
  };
  const privacy = get('TIKTOK_PRIVACY_LEVEL') || 'PUBLIC_TO_EVERYONE';
  if (!TIKTOK_PRIVACY_LEVELS.includes(privacy)) throw new ConfigError(`TIKTOK_PRIVACY_LEVEL must be one of ${TIKTOK_PRIVACY_LEVELS.join(', ')}.`);

  const tiktokRedirect = get('TIKTOK_REDIRECT_URI');
  return {
    appSecret,
    uiToken: appSecret ? uiTokenFor(appSecret, get('UI_TOKEN')) : get('UI_TOKEN'),
    host: get('HOST') || '127.0.0.1',
    port,
    publicHost: get('PUBLIC_HOST') || '127.0.0.1',
    publicPort,
    allowedHosts: get('ALLOWED_HOSTS').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    dataDir: resolve(cwd, get('DATA_DIR') || './data'),
    mediaDir: resolve(cwd, get('MEDIA_DIR') || './media'),
    publicMediaBaseUrl: publicBase ? trimSlash(publicBase) : '',
    timezone,
    timezoneGuessed: Boolean(detected?.guessed),
    tickSeconds: Number.isFinite(tick) && tick >= 5 ? tick : 60,
    pauseMs: get('PAUSE_MS') ? Math.max(0, Number(get('PAUSE_MS')) || 0) : 5000,
    meta: {
      accessToken: get('META_ACCESS_TOKEN'),
      pageId: get('META_PAGE_ID'),
      igId: get('META_IG_ID'),
      graphVersion: get('META_GRAPH_VERSION') || 'v27.0',
      graphUrl: trimSlash(get('META_GRAPH_URL') || 'https://graph.facebook.com'),
      ruploadUrl: trimSlash(get('META_RUPLOAD_URL') || 'https://rupload.facebook.com'),
    },
    tiktok: {
      appId: get('TIKTOK_APP_ID'),
      appSecret: get('TIKTOK_APP_SECRET'),
      authUrl: get('TIKTOK_AUTH_URL'),
      redirectUri: tiktokRedirect,
      apiUrl: trimSlash(get('TIKTOK_API_URL') || 'https://business-api.tiktok.com'),
      // Disclosure defaults; a post can override each one (post.tiktok).
      aiGenerated: flag('TIKTOK_AI_GENERATED', false),
      brandOrganic: flag('TIKTOK_BRAND_ORGANIC', false),
      brandedContent: flag('TIKTOK_BRANDED_CONTENT', false),
      privacyLevel: privacy,
    },
  };
}

/** Every secret value in the config, for scrubbing error text (add store.knownSecrets() for saved tokens). */
export function secretsOf(config) {
  return [config.appSecret, config.uiToken, config.meta?.accessToken, config.tiktok?.appSecret].filter(s => typeof s === 'string' && s);
}

export const instagramEnabled = c => Boolean(c.meta.accessToken && c.meta.igId);
export const facebookEnabled = c => Boolean(c.meta.accessToken && c.meta.pageId);
export const tiktokSetUp = c => Boolean(c.tiktok.appId && c.tiktok.appSecret);
