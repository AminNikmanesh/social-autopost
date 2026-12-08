// Turning a post's media item into a URL the networks can fetch.
// - An absolute http(s) URL is used as it is.
// - A bare file name (a file in MEDIA_DIR) becomes PUBLIC_MEDIA_BASE_URL + "/" + name.
// Meta and TikTok download the file themselves, so it must be reachable from the
// internet (a bucket, a CDN, or a tunnel to this server's /media/ route).

import { join } from 'node:path';
import { SAFE_MEDIA_NAME } from './util.js';

export class MediaError extends Error {}

export const isAbsoluteUrl = u => typeof u === 'string' && /^https?:\/\/[^\s/]+/i.test(u);
export const isLocalName = u => typeof u === 'string' && SAFE_MEDIA_NAME.test(u);

/** The public URL for a media url-or-name. Throws MediaError when it can't be made. */
export function publicUrl(urlOrName, config) {
  if (isAbsoluteUrl(urlOrName)) return urlOrName;
  if (isLocalName(urlOrName)) {
    if (!config.publicMediaBaseUrl) {
      throw new MediaError(`"${urlOrName}" is a local file, but PUBLIC_MEDIA_BASE_URL is not set, so the network can't fetch it.`);
    }
    return `${config.publicMediaBaseUrl}/${encodeURIComponent(urlOrName)}`;
  }
  throw new MediaError(`"${String(urlOrName).slice(0, 80)}" is neither an http(s) URL nor a plain file name.`);
}

/** The path in MEDIA_DIR for a local name, or null. */
export function localPath(urlOrName, config) {
  return isLocalName(urlOrName) ? join(config.mediaDir, urlOrName) : null;
}

const pathOf = u => {
  try {
    return new URL(u).pathname;
  } catch {
    return String(u);
  }
};

export const isJpeg = u => /\.jpe?g$/i.test(pathOf(u));
export const isVideoName = u => /\.(mp4|mov)$/i.test(pathOf(u));
export const isImageName = u => /\.(jpe?g|png)$/i.test(pathOf(u));

/** "video" or "image" from a url's extension, or undefined. */
export function kindOf(u) {
  if (isVideoName(u)) return 'video';
  if (isImageName(u)) return 'image';
  return undefined;
}
