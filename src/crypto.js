// Sealing stored tokens (AES-256-GCM) and signing the OAuth "state" (HMAC-SHA256).
// Every key comes from APP_SECRET through HKDF with its own purpose label, so the
// same secret never both encrypts and signs.

import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

const LABEL = 'social-autopost';

/** A 32-byte key for one purpose ("seal", "state", ...). */
export function deriveKey(secret, purpose) {
  if (typeof secret !== 'string' || !secret) throw new Error('APP_SECRET is missing.');
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.alloc(0), Buffer.from(`${LABEL}:${purpose}`, 'utf8'), 32));
}

const b64 = buf => Buffer.from(buf).toString('base64url');
const unb64 = s => Buffer.from(s, 'base64url');

/** Encrypt a JSON value -> "v1.<iv>.<ciphertext+tag>". */
export function seal(secret, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret, 'seal'), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `v1.${b64(iv)}.${b64(data)}`;
}

/** Decrypt what seal() made -> the object, or null (wrong secret, tampered, not ours). */
export function unseal(secret, sealed) {
  if (typeof sealed !== 'string') return null;
  const [v, iv, data] = sealed.split('.');
  if (v !== 'v1' || !iv || !data) return null;
  try {
    const raw = unb64(data);
    if (raw.length < 17) return null;
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret, 'seal'), unb64(iv));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString('utf8');
    const out = JSON.parse(plain);
    return out && typeof out === 'object' && !Array.isArray(out) ? out : null;
  } catch {
    return null;
  }
}

/** Compare two strings without leaking where they differ (lengths may differ). */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** The token the UI sends in x-ui-token: UI_TOKEN, else derived from APP_SECRET. */
export function uiTokenFor(secret, explicit) {
  if (typeof explicit === 'string' && explicit) return explicit;
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update('ui-token').digest('hex');
}

export const STATE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * A signed OAuth state: "<issued ms>.<nonce>.<hmac>". The nonce makes each state
 * unique so it can be used only once (the store keeps the unused ones).
 */
export function makeState(secret, now = Date.now(), nonce = randomBytes(12).toString('base64url')) {
  const at = String(Math.floor(now));
  const sig = createHmac('sha256', deriveKey(secret, 'state')).update(`${at}.${nonce}`).digest();
  return `${at}.${nonce}.${b64(sig)}`;
}

/** The nonce of a state made by makeState with this secret and less than 24 h old, else null. */
export function stateNonce(secret, state, now = Date.now()) {
  if (typeof state !== 'string' || state.length > 300) return null;
  const [at, nonce, sig, extra] = state.split('.');
  if (extra !== undefined || !/^\d+$/.test(at ?? '') || !/^[A-Za-z0-9_-]{8,64}$/.test(nonce ?? '') || !sig) return null;
  const issued = Number(at);
  if (!Number.isSafeInteger(issued) || now - issued > STATE_TTL_MS || issued > now + 60_000) return null;
  const want = b64(createHmac('sha256', deriveKey(secret, 'state')).update(`${at}.${nonce}`).digest());
  return safeEqual(want, sig) ? nonce : null;
}

/** True when the state's signature and age check out (does not use it up). */
export function verifyState(secret, state, now = Date.now()) {
  return stateNonce(secret, state, now) !== null;
}
