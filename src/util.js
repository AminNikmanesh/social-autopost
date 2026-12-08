// Small helpers shared by the network clients, the publisher and the server.

/** Shorten text to at most n characters, marking the cut. */
export function clip(text, n = 300) {
  const s = String(text ?? '');
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** Replace every secret value found in text with "[token]". */
export function scrub(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 4) out = out.split(s).join('[token]');
  }
  return out;
}

/** A plain object, or null. */
export function record(x) {
  return x && typeof x === 'object' && !Array.isArray(x) ? x : null;
}

export const NETWORKS = ['instagram', 'facebook', 'tiktok'];
export const NETWORK_NAMES = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok' };

/** A file name that may be served from / resolved against the media folder. */
export const SAFE_MEDIA_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}\.(?:jpe?g|png|mp4|mov)$/i;

export const sleep = ms => new Promise(r => setTimeout(r, ms));
