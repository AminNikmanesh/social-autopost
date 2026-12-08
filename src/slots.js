// Posting slots: wall-clock times ("09:00", "12:00", ...) in an IANA time zone.
// nextFreeSlot finds the first slot at least 30 minutes from now that no other
// (non-draft) post already uses. All zone math goes through Intl, so daylight
// saving changes are handled: a slot time that doesn't exist on a spring-forward
// day is skipped, and one that happens twice on a fall-back day uses the first.

const SLOT = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const validSlot = s => typeof s === 'string' && SLOT.test(s);

/** Unique, valid, sorted slots. */
export function normalizeSlots(slots) {
  return [...new Set((Array.isArray(slots) ? slots : []).filter(validSlot))].sort();
}

const formatters = new Map();
function formatter(tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall-clock parts of an instant in a zone. */
export function wallClock(ms, tz) {
  const parts = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  if (parts.hour === 24) parts.hour = 0;
  return parts; // { year, month, day, hour, minute, second }
}

/** The zone's offset from UTC (ms) at an instant. */
function offsetAt(ms, tz) {
  const w = wallClock(ms, tz);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * The UTC instant of a wall-clock time in a zone, or null when that time does not
 * exist there (inside a daylight-saving gap). An ambiguous time gives the earlier one.
 */
export function zonedTime(year, month, day, hour, minute, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set([offsetAt(guess - 86400000, tz), offsetAt(guess, tz), offsetAt(guess + 86400000, tz)]);
  const hits = [...offsets]
    .map(o => guess - o)
    .filter(t => {
      const w = wallClock(t, tz);
      return w.year === year && w.month === month && w.day === day && w.hour === hour && w.minute === minute;
    })
    .sort((a, b) => a - b);
  return hits.length ? hits[0] : null;
}

/**
 * The next free slot as an ISO string, or null (no slots, or none free within `days`).
 * @param {{ slots: string[], timezone: string, posts?: Array<{status:string, at?:string, id?:string}>,
 *           now?: number, leadMs?: number, days?: number, ignoreId?: string }} opts
 */
export function nextFreeSlot({ slots, timezone, posts = [], now = Date.now(), leadMs = 30 * 60 * 1000, days = 90, ignoreId }) {
  const list = normalizeSlots(slots);
  if (!list.length) return null;
  const taken = posts
    .filter(p => p && p.status !== 'draft' && (ignoreId === undefined || p.id !== ignoreId) && typeof p.at === 'string')
    .map(p => Date.parse(p.at))
    .filter(Number.isFinite);
  const earliest = now + leadMs;
  const today = wallClock(now, timezone);
  for (let d = 0; d <= days; d++) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + d));
    const [y, m, day] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
    for (const slot of list) {
      const [, hh, mm] = SLOT.exec(slot);
      const t = zonedTime(y, m, day, Number(hh), Number(mm), timezone);
      if (t === null || t < earliest) continue;
      if (taken.some(x => Math.abs(x - t) <= 60_000)) continue;
      return new Date(t).toISOString();
    }
  }
  return null;
}
