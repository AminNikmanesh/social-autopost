// social-autopost web UI. Plain JS modules, no framework, no outside requests.
// Post text is always put on the page with textContent / element building, never innerHTML.

if (new URLSearchParams(location.search).has('demo')) await import('./demo.js');

const TOKEN = document.querySelector('meta[name="ui-token"]')?.getAttribute('content') || '';
const NETS = ['instagram', 'facebook', 'tiktok'];
const NET_NAME = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok' };
const NET_SHORT = { instagram: 'IG', facebook: 'FB', tiktok: 'TT' };
const STATUS_LABEL = {
  draft: 'Draft', scheduled: 'Scheduled', publishing: 'Publishing',
  posted: 'Posted', failed: 'Failed', paused: 'Paused',
};
const DAY = 86400000;
const REFRESH_MS = 30000;

const S = {
  status: null,
  settings: null,
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  posts: [],
  view: localStorage.getItem('sa.view') === 'list' ? 'list' : 'week',
  weekStart: null, // civil date (UTC midnight ms) of the Monday shown
  openPost: null, // post shown in the drawer
  editing: null, // post being edited, or null for a new one
};

/* ---------- small helpers ---------- */

const $ = (sel, root = document) => root.querySelector(sel);

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

/** Only http(s) links are ever used as href, so a stored "javascript:" can't run. */
function safeHref(url) {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch { return null; }
}

/** Where a media thumbnail can be loaded from: http(s), inline image data, or a file in MEDIA_DIR. */
function mediaSrc(url) {
  if (typeof url !== 'string') return null;
  if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml)[;,]/i.test(url)) return url;
  if (/^[A-Za-z0-9._-]+$/.test(url)) return '/media/' + encodeURIComponent(url);
  return safeHref(url);
}

function mediaName(m) {
  const url = m?.url || '';
  if (url.startsWith('data:')) return m.alt || 'inline image';
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : u.host;
  } catch { return url; }
}

const isVideo = (url) => /\.(mp4|mov|m4v|webm)([?#]|$)/i.test(url || '');

/* ---------- time in the configured timezone ---------- */

const fmtCache = new Map();
function fmt(opts, locale) {
  const key = (locale || '') + '|' + S.tz + '|' + JSON.stringify(opts);
  let f = fmtCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, { timeZone: S.tz, ...opts });
    fmtCache.set(key, f);
  }
  return f;
}

/* "UTC-7", "GMT+5:30", "-07:00" -> a zone name Intl knows (same rule as the server). */
function normalizeTz(tz) {
  const name = String(tz || '').trim();
  const m = /^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(name);
  if (!m) return name;
  const hours = Number(m[2]);
  const minutes = Number(m[3] || 0);
  if (hours > 14 || minutes > 59) return name;
  if (minutes === 0) return hours === 0 ? 'UTC' : `Etc/GMT${m[1] === '+' ? '-' : '+'}${hours}`;
  return `${m[1]}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function validTz(tz) {
  if (!tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** Wall-clock parts of an instant in S.tz. */
function zparts(ms) {
  const o = {};
  const f = fmt({ hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric' }, 'en-US');
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: (+o.hour) % 24, mi: +o.minute, s: +o.second };
}

function tzOffset(ms) {
  const p = zparts(ms);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/** The instant when the wall clock in S.tz shows y-m-d h:mi. */
function zonedToUtc(y, m, d, hh = 0, mi = 0) {
  const guess = Date.UTC(y, m - 1, d, hh, mi);
  let t = guess - tzOffset(guess);
  const off2 = tzOffset(t);
  if (guess - off2 !== t) t = guess - off2;
  return t;
}

const civilOf = (ms) => { const p = zparts(ms); return Date.UTC(p.y, p.m - 1, p.d); };
const civilKey = (c) => new Date(c).toISOString().slice(0, 10);
const dayKey = (ms) => civilKey(civilOf(ms));
const mondayOf = (c) => c - ((new Date(c).getUTCDay() + 6) % 7) * DAY;
function civilStart(c) {
  const d = new Date(c);
  return zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}
const minutesOf = (ms) => { const p = zparts(ms); return p.h * 60 + p.mi; };
const hhmm = (min) => String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
const slotMin = (s) => { const [a, b] = String(s).split(':').map(Number); return a * 60 + (b || 0); };

const timeText = (ms) => fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
const dateTimeText = (ms) => fmt({ weekday: 'short', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
const dateText = (ms) => fmt({ year: 'numeric', month: 'short', day: 'numeric' }).format(ms);
const civilFmt = (c, opts) => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', ...opts }).format(c);

function toLocalInput(ms) {
  const p = zparts(ms);
  const z = (n) => String(n).padStart(2, '0');
  return `${p.y}-${z(p.m)}-${z(p.d)}T${z(p.h)}:${z(p.mi)}`;
}
function fromLocalInput(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v || '');
  if (!m) return null;
  return zonedToUtc(+m[1], +m[2], +m[3], +m[4], +m[5]);
}

/* ---------- API ---------- */

async function api(method, path, body) {
  const headers = { 'x-ui-token': TOKEN, accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch('/api' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error('Cannot reach the app. Check that it is still running, then reload this page.');
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    let msg = (data && typeof data.error === 'string' && data.error) || `${res.status} ${res.statusText}`.trim();
    if (res.status === 401 || res.status === 403) {
      msg = TOKEN === '__UI_TOKEN__'
        ? 'This page was not opened through the app. Start it with "npm start" and open the address it prints.'
        : `${msg}. Reload the page to get a fresh key.`;
    }
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------- notices ---------- */

let noticeTimer = null;
function notify(text, kind = 'info') {
  const box = $('#notice');
  $('#noticeText').textContent = text;
  box.dataset.kind = kind;
  box.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  box.hidden = false;
  clearTimeout(noticeTimer);
  if (kind !== 'error') noticeTimer = setTimeout(() => { box.hidden = true; }, 6000);
}
$('#noticeClose').addEventListener('click', () => { $('#notice').hidden = true; });

/* ---------- post state ---------- */

// Same rule as the engine: a network has started once any id or marker is saved.
function startedOn(_net, s) {
  return !!(s && typeof s === 'object' && (s.id || s.container || s.children || s.video || s.uploaded
    || s.photos || s.share || s.publishing || s.done));
}
const anyStarted = (p) => Object.entries(p.state || {}).some(([n, s]) => startedOn(n, s));
/** Failed networks whose last try got no answer: the post may be live, so check before posting again. */
const unanswered = (p) => (p.networks || []).filter((n) => p.state?.[n]?.error && p.state[n].publishing);

function stepText(net, s) {
  if (net === 'instagram') {
    if (s.id) return 'Published, getting the link';
    if (s.container) return 'Uploaded, Instagram is processing it';
    if (s.children?.length) return `${s.children.length} carousel item${s.children.length === 1 ? '' : 's'} uploaded`;
  } else if (net === 'facebook') {
    if (s.publishing) return 'Sent, waiting to confirm it is on the Page';
    if (s.id) return 'Published, getting the link';
    if (s.uploaded) return 'Video uploaded, publishing';
    if (s.video) return 'Upload started';
    if (s.photos?.length) return `${s.photos.length} photo${s.photos.length === 1 ? '' : 's'} uploaded`;
  } else if (net === 'tiktok') {
    if (s.share) return 'Sent, TikTok is processing it';
    if (s.publishing) return 'Sent, no answer from TikTok yet';
  }
  return 'Started';
}

function netState(post, net) {
  const s = post.state?.[net] || {};
  const link = safeHref(s.link);
  if (s.done) return { key: 'done', label: 'Posted', link };
  if (s.error) return { key: 'error', label: 'Failed', error: s.error, tries: s.tries, link };
  if (startedOn(net, s)) return { key: 'working', label: stepText(net, s), tries: s.tries, link };
  if (post.status === 'scheduled') return { key: 'waiting', label: 'Waiting for its time' };
  if (post.status === 'paused') return { key: 'idle', label: 'Paused' };
  if (post.status === 'failed') return { key: 'idle', label: 'Not started' };
  return { key: 'idle', label: 'Not scheduled' };
}

function actionsFor(p) {
  const started = anyStarted(p);
  const st = p.status;
  return [
    { id: 'schedule', label: 'Schedule',
      ok: st === 'draft' || st === 'paused',
      why: st === 'scheduled' ? 'Already scheduled.' : 'Only drafts and paused posts can be scheduled.' },
    { id: 'pause', label: 'Pause',
      ok: st === 'scheduled' || st === 'publishing',
      why: st === 'paused' ? 'Already paused.' : 'Only scheduled posts can be paused.' },
    { id: 'retry', label: 'Retry',
      ok: st === 'failed',
      why: 'Only failed posts can be retried.' },
    { id: 'edit', label: 'Edit',
      ok: !started && st !== 'publishing' && st !== 'posted',
      why: 'Posting has started on a network, so it can no longer be changed.' },
    { id: 'delete', label: 'Delete',
      ok: !started && st !== 'publishing' && st !== 'posted',
      why: 'Posting has started on a network, so it can only be removed there.' },
  ];
}

function tiktokCaptionPreview(p) {
  if (p.tiktok?.caption) return { text: p.tiktok.caption, from: 'TikTok caption' };
  if (p.captions?.tiktok) return { text: p.captions.tiktok, from: 'TikTok caption' };
  return { text: p.captions?.instagram || '', from: 'From the Instagram caption (shortened to fit if needed)' };
}

/* ---------- header ---------- */

function renderHeader() {
  const ul = $('#pills');
  ul.replaceChildren();
  const nets = S.status?.networks || {};
  for (const n of NETS) {
    const x = nets[n] || {};
    let cls = 'off', sub = 'off';
    if (n === 'tiktok') {
      if (x.enabled && x.connected) { cls = 'ok'; sub = x.username ? '@' + x.username : 'connected'; }
      else if (x.enabled) { cls = 'bad'; sub = 'not connected'; }
    } else if (x.enabled && x.ready) { cls = 'ok'; sub = x.account || 'ready'; }
    else if (x.enabled) { cls = 'bad'; sub = 'problem'; }
    const title = cls === 'ok' ? `${NET_NAME[n]}: connected` : cls === 'bad'
      ? `${NET_NAME[n]}: set up but not working. Use Check connections in Settings.`
      : `${NET_NAME[n]}: not set up in .env`;
    ul.append(h('li', { class: 'pill ' + cls, title },
      h('span', { class: 'dot', 'aria-hidden': 'true' }),
      h('span', { class: 'pill-name' }, NET_NAME[n]),
      h('span', { class: 'pill-sub' }, sub)));
  }

  const sch = S.status?.scheduler;
  const el = $('#lastRun');
  if (!sch) { el.textContent = ''; return; }
  if (sch.running) { el.textContent = 'Running now'; return; }
  if (!sch.lastRun) { el.textContent = 'No run yet'; return; }
  const r = sch.lastResult || {};
  const bits = [];
  if (r.posted?.length) bits.push(`${r.posted.length} posted`);
  if (r.failed?.length) bits.push(`${r.failed.length} failed`);
  if (r.working?.length) bits.push(`${r.working.length} in progress`);
  const t = Date.parse(sch.lastRun);
  const when = dayKey(t) === dayKey(Date.now()) ? timeText(t) : dateTimeText(t);
  el.textContent = `Last run ${when}` + (bits.length ? `: ${bits.join(', ')}` : '');
  el.title = `Checks for due posts every ${sch.tickSeconds || 60} s while the app runs.`;
}

$('#runNow').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Running';
  try {
    const r = await api('POST', '/run') || {};
    if (r.skipped) notify(`Run skipped: ${r.skipped}`);
    else {
      const n = (k) => (r[k] || []).length;
      notify(`Run finished: ${n('posted')} posted, ${n('failed')} failed, ${n('working')} still in progress.`,
        n('failed') ? 'error' : 'info');
    }
    await refresh();
  } catch (err) {
    notify(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run now';
  }
});

/* ---------- schedule ---------- */

function netBadges(p, withState = true) {
  return h('span', { class: 'nets' }, (p.networks || []).map((n) => {
    const st = withState ? netState(p, n) : { key: 'idle', label: '' };
    return h('span', { class: 'net ns-' + st.key, title: `${NET_NAME[n]}: ${st.label}`, 'aria-label': `${NET_NAME[n]}: ${st.label}` },
      NET_SHORT[n] || n);
  }));
}

function statusTag(status) {
  return h('span', { class: 'status st-' + status }, STATUS_LABEL[status] || status);
}

function renderRange() {
  const a = S.weekStart, b = S.weekStart + 6 * DAY;
  let label;
  try {
    label = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).formatRange(a, b);
  } catch {
    label = civilFmt(a, { month: 'short', day: 'numeric' }) + ' to ' + civilFmt(b, { month: 'short', day: 'numeric', year: 'numeric' });
  }
  $('#range').textContent = label;
  $('#tzline').textContent = `Times are in ${S.tz}.` + ((S.settings?.slots || []).length ? '' : ' No posting slots yet: add them in Settings to see open slots here.');
  const thisWeek = mondayOf(civilOf(Date.now())) === S.weekStart;
  $('#today').disabled = thisWeek;
}

function postsByDay() {
  const map = new Map();
  for (const p of S.posts) {
    const t = Date.parse(p.at);
    if (!Number.isFinite(t)) continue;
    const k = dayKey(t);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(p);
  }
  return map;
}

function renderWeek() {
  const wrap = $('#week');
  wrap.replaceChildren();
  const now = Date.now();
  const todayKey = dayKey(now);
  const nowMin = minutesOf(now);
  const slots = [...new Set(S.settings?.slots || [])].sort();
  const byDay = postsByDay();

  for (let i = 0; i < 7; i++) {
    const c = S.weekStart + i * DAY;
    const key = civilKey(c);
    const isToday = key === todayKey;
    const isPast = key < todayKey;
    const posts = byDay.get(key) || [];
    const taken = new Set(posts.map((p) => minutesOf(Date.parse(p.at))));

    const entries = posts.map((p) => ({ t: minutesOf(Date.parse(p.at)), kind: 'post', p }));
    if (!isPast) {
      for (const s of slots) {
        const m = slotMin(s);
        if (taken.has(m) || (isToday && m <= nowMin)) continue;
        entries.push({ t: m, kind: 'slot' });
      }
    }
    if (isToday) entries.push({ t: nowMin, kind: 'now' });
    entries.sort((a, b) => a.t - b.t || (a.kind === 'now' ? -1 : b.kind === 'now' ? 1 : 0));

    const dayLabel = civilFmt(c, { weekday: 'long', month: 'long', day: 'numeric' });
    const col = h('section', { class: 'day' + (isToday ? ' is-today' : '') + (isPast ? ' is-past' : ''), 'aria-label': dayLabel + (isToday ? ' (today)' : '') },
      h('h2', { class: 'day-h' },
        h('span', { class: 'dow' }, civilFmt(c, { weekday: 'short' })),
        h('span', { class: 'dom' }, civilFmt(c, { day: 'numeric' })),
        h('span', { class: 'mon' }, civilFmt(c, { month: 'short' }))));

    const hasPosts = posts.length > 0;
    if (!entries.some((e) => e.kind !== 'now') && !hasPosts) {
      col.append(h('p', { class: 'day-empty' }, isPast ? 'Nothing posted' : 'No posts or slots'));
      if (isToday) col.append(h('ol', { class: 'rail' }, h('li', { class: 'r-now' }, h('span', { class: 'now-label' }, 'now ' + hhmm(nowMin)))));
    } else {
      const ol = h('ol', { class: 'rail' });
      for (const e of entries) {
        if (e.kind === 'now') {
          ol.append(h('li', { class: 'r-now' }, h('span', { class: 'now-label' }, 'now ' + hhmm(e.t))));
        } else if (e.kind === 'slot') {
          ol.append(h('li', { class: 'r-slot' },
            h('button', { type: 'button', class: 'slot', 'data-key': `slot-${key}-${e.t}`, title: 'Open slot: add a post here',
              'aria-label': `Open slot at ${hhmm(e.t)}, ${dayLabel}. Add a post here.`,
              onclick: () => openEditor(null, zonedToUtc(new Date(c).getUTCFullYear(), new Date(c).getUTCMonth() + 1, new Date(c).getUTCDate(), Math.floor(e.t / 60), e.t % 60)) },
              h('span', { class: 'slot-time' }, hhmm(e.t)), h('span', { class: 'slot-word' }, 'open slot'))));
        } else {
          ol.append(h('li', { class: 'r-post st-' + e.p.status }, postCard(e.p)));
        }
      }
      col.append(ol);
    }
    wrap.append(col);
  }
}

function postCard(p) {
  const t = Date.parse(p.at);
  return h('button', { type: 'button', class: 'card st-' + p.status, 'data-key': 'post-' + p.id, onclick: () => openDrawer(p),
    'aria-label': `${timeText(t)}, ${p.title || 'Untitled'}, ${STATUS_LABEL[p.status] || p.status}` },
    h('span', { class: 'card-top' },
      h('span', { class: 'card-time' }, timeText(t)),
      statusTag(p.status)),
    h('span', { class: 'card-title' }, p.title || 'Untitled'),
    h('span', { class: 'card-foot' },
      netBadges(p),
      h('span', { class: 'fmt' }, p.format === 'reel' ? 'Reel' : (p.media?.length > 1 ? `${p.media.length} photos` : 'Photo'))));
}

function progressChips(p) {
  return h('ul', { class: 'chips' }, (p.networks || []).map((n) => {
    const st = netState(p, n);
    const inner = [h('span', { class: 'chip-net' }, NET_NAME[n]), ' ', h('span', { class: 'chip-state' }, st.key === 'done' && st.link ? 'Open post' : st.label)];
    const chip = st.key === 'done' && st.link
      ? h('a', { class: 'chip ns-done', href: st.link, target: '_blank', rel: 'noopener noreferrer' }, inner)
      : h('span', { class: 'chip ns-' + st.key }, inner);
    return h('li', null, chip, st.error ? h('p', { class: 'chip-err', title: st.error }, st.error) : null);
  }));
}

function renderList() {
  const wrap = $('#list');
  wrap.replaceChildren();
  const posts = [...S.posts].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (!posts.length) {
    wrap.append(h('div', { class: 'list-empty' },
      h('p', null, 'Nothing planned this week.'),
      h('button', { type: 'button', class: 'btn primary', onclick: () => openEditor(null) }, 'New post')));
    return;
  }
  const tbody = h('tbody');
  for (const p of posts) {
    const t = Date.parse(p.at);
    tbody.append(h('tr', { class: 'st-' + p.status },
      h('td', { 'data-label': 'Time', class: 'c-time' }, dateTimeText(t)),
      h('td', { 'data-label': 'Title', class: 'c-title' },
        h('button', { type: 'button', class: 'linkbtn', 'data-key': 'post-' + p.id, onclick: () => openDrawer(p) }, p.title || 'Untitled')),
      h('td', { 'data-label': 'Networks', class: 'c-nets' }, (p.networks || []).map((n) => NET_NAME[n]).join(', ')),
      h('td', { 'data-label': 'Status', class: 'c-status' }, statusTag(p.status)),
      h('td', { 'data-label': 'Progress', class: 'c-prog' }, progressChips(p))));
  }
  wrap.append(h('table', { class: 'tbl' },
    h('caption', { class: 'sr-only' }, 'Posts this week'),
    h('thead', null, h('tr', null, ['Time', 'Title', 'Networks', 'Status', 'Progress'].map((x) => h('th', { scope: 'col' }, x)))),
    tbody));
}

function renderSchedule() {
  if (S.weekStart == null) return;
  renderRange();
  const week = S.view === 'week';
  $('#week').hidden = !week;
  $('#list').hidden = week;
  $('#vWeek').setAttribute('aria-pressed', String(week));
  $('#vList').setAttribute('aria-pressed', String(!week));
  // Keep keyboard focus on the same post or slot when the 30 s refresh rebuilds the view.
  const focusKey = document.activeElement?.closest?.('#week, #list') ? document.activeElement.dataset.key : null;
  if (week) renderWeek(); else renderList();
  if (focusKey) document.querySelector(`${week ? '#week' : '#list'} [data-key="${CSS.escape(focusKey)}"]`)?.focus();
}

async function loadPosts() {
  const from = new Date(civilStart(S.weekStart)).toISOString();
  const to = new Date(civilStart(S.weekStart + 7 * DAY)).toISOString();
  const r = await api('GET', `/posts?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  const lo = Date.parse(from), hi = Date.parse(to);
  S.posts = (r?.posts || []).filter((p) => { const t = Date.parse(p.at); return t >= lo && t < hi; });
}

$('#vWeek').addEventListener('click', () => { S.view = 'week'; localStorage.setItem('sa.view', 'week'); renderSchedule(); });
$('#vList').addEventListener('click', () => { S.view = 'list'; localStorage.setItem('sa.view', 'list'); renderSchedule(); });
async function goWeek(c) {
  S.weekStart = c;
  renderRange();
  try { await loadPosts(); } catch (e) { notify(e.message, 'error'); }
  renderSchedule();
}
$('#prev').addEventListener('click', () => goWeek(S.weekStart - 7 * DAY));
$('#next').addEventListener('click', () => goWeek(S.weekStart + 7 * DAY));
$('#today').addEventListener('click', () => { goWeek(mondayOf(civilOf(Date.now()))); $('#next').focus(); });
$('#newPost').addEventListener('click', () => openEditor(null));

/* ---------- detail drawer ---------- */

const drawer = $('#drawer');

function openDrawer(p) {
  S.openPost = p;
  renderDrawer();
  if (!drawer.open) drawer.showModal();
  $('#drawerBody .drawer-close')?.focus();
}

drawer.addEventListener('close', () => { S.openPost = null; });
drawer.addEventListener('click', (e) => { if (e.target === drawer) drawer.close(); });

function renderDrawer() {
  const p = S.openPost;
  const body = $('#drawerBody');
  body.replaceChildren();
  if (!p) return;
  const t = Date.parse(p.at);

  const head = h('div', { class: 'd-head' },
    h('div', { class: 'd-headtext' },
      h('h2', { id: 'dTitle' }, p.title || 'Untitled'),
      h('p', { class: 'd-meta' },
        statusTag(p.status), ' ',
        h('span', null, Number.isFinite(t) ? dateTimeText(t) : 'No time set'), ' ',
        h('span', { class: 'muted' }, p.format === 'reel' ? 'Reel' : 'Photo post'))),
    h('button', { type: 'button', class: 'btn small ghost drawer-close', onclick: () => drawer.close() }, 'Close'));

  // actions: each disabled one says why; when none is allowed, one line says why for all
  const list = actionsFor(p);
  const noneOk = !list.some((a) => a.ok);
  const allWhy = p.status === 'posted'
    ? 'This post is out. To change or remove it, open it on each network.'
    : 'Posting is under way, so nothing can be changed here. If it fails, Retry comes back.';
  const acts = h('div', { class: 'd-actions' + (noneOk ? ' none-ok' : '') }, list.map((a) => {
    const reasonId = noneOk ? 'why-all' : `why-${a.id}`;
    return h('div', { class: 'act' },
      h('button', { type: 'button', class: 'btn' + (a.id === 'delete' ? ' danger' : '') + (a.id === 'schedule' || a.id === 'retry' ? ' primary' : ''),
        disabled: !a.ok, 'aria-describedby': a.ok ? null : reasonId, onclick: () => doAction(a.id, p) }, a.label),
      a.ok || noneOk ? null : h('span', { class: 'act-why', id: reasonId }, a.why));
  }), noneOk ? h('p', { class: 'act-why act-all', id: 'why-all' }, allWhy) : null);

  const note = p.note ? h('p', { class: 'd-note' }, p.note) : null;

  // A try with no answer may have gone out anyway: ask the person to look before sending again.
  const silent = p.status === 'failed' ? unanswered(p) : [];
  const names = silent.map((n) => NET_NAME[n]).join(' and ');
  const warn = silent.length ? h('div', { class: 'd-warn', role: 'note' },
    h('p', null, `${names} gave no answer on the last try, so the post may already be live there. Look on ${names} first.`),
    h('p', null, 'Retry only looks for it again. If you checked and it is not there, use Post again.'),
    h('button', { type: 'button', class: 'btn small danger', onclick: () => {
      if (confirm(`Post again on ${names}? Only do this if you checked and the post is not there, or it may appear twice.`)) doAction('retry', p, { repost: true });
    } }, 'Post again')) : null;

  // per network
  const nets = h('section', { class: 'd-sec' }, h('h3', null, 'Progress'),
    h('ul', { class: 'd-nets' }, (p.networks || []).map((n) => {
      const st = netState(p, n);
      return h('li', { class: 'd-net ns-' + st.key },
        h('div', { class: 'd-net-row' },
          h('span', { class: 'dot', 'aria-hidden': 'true' }),
          h('strong', null, NET_NAME[n]),
          h('span', { class: 'd-net-state' }, st.label),
          st.link ? h('a', { class: 'textlink', href: st.link, target: '_blank', rel: 'noopener noreferrer' }, 'Open post') : null),
        st.error ? h('p', { class: 'd-err' }, st.error) : null,
        st.tries ? h('p', { class: 'hint' }, `Tries: ${st.tries} of 6`) : null);
    })));

  // media
  const items = [...(p.media || []).map((m) => ({ ...m, role: null }))];
  if (p.cover?.url) items.push({ url: p.cover.url, kind: 'image', role: 'Cover' });
  if (p.tiktok?.video?.url) items.push({ url: p.tiktok.video.url, kind: 'video', role: 'TikTok video' });
  const media = h('section', { class: 'd-sec' }, h('h3', null, 'Media'),
    h('ul', { class: 'd-media' }, items.map((m) => {
      const name = mediaName(m);
      const video = m.kind === 'video' || isVideo(m.url);
      const src = video ? null : mediaSrc(m.url);
      const tile = h('div', { class: 'thumb' + (video ? ' is-video' : '') });
      const fallback = () => tile.replaceChildren(h('span', { class: 'thumb-kind' }, video ? 'Video' : 'Image'), h('span', { class: 'thumb-name' }, name));
      if (src) {
        const img = h('img', { src, alt: m.alt || name, loading: 'lazy', decoding: 'async' });
        img.addEventListener('error', fallback, { once: true });
        tile.append(img);
      } else fallback();
      return h('li', null, tile, h('span', { class: 'thumb-cap' }, m.role ? `${m.role}: ${name}` : name));
    })));

  // captions
  const capIg = p.captions?.instagram || '';
  const capFb = p.captions?.facebook || '';
  const tt = tiktokCaptionPreview(p);
  const capBlocks = [];
  if ((p.networks || []).includes('instagram') || !capFb) capBlocks.push(['Instagram', capIg, null]);
  if ((p.networks || []).includes('facebook')) capBlocks.push(['Facebook', capFb || capIg, capFb ? null : 'Same as the Instagram caption']);
  if ((p.networks || []).includes('tiktok')) capBlocks.push(['TikTok', tt.text, tt.from === 'TikTok caption' ? null : tt.from]);
  const caps = h('section', { class: 'd-sec' }, h('h3', null, 'Captions'),
    capBlocks.map(([name, text, from]) => h('div', { class: 'cap' },
      h('p', { class: 'cap-h' }, h('strong', null, name), from ? h('span', { class: 'muted' }, ' ' + from) : null),
      h('p', { class: 'cap-text' + (text ? '' : ' muted') }, text || 'No caption'))));

  const foot = h('p', { class: 'd-foot hint' },
    `Created ${p.createdAt ? dateText(Date.parse(p.createdAt)) : 'unknown'}`,
    p.postedAt ? `, posted ${dateTimeText(Date.parse(p.postedAt))}` : '',
    '. ID ', h('code', null, p.id || ''));

  body.append(...[head, acts, warn, note, nets, media, caps, foot].filter(Boolean));
}

async function doAction(id, p, extra) {
  if (id === 'edit') { drawer.close(); openEditor(p); return; }
  if (id === 'delete') {
    if (!confirm(`Delete "${p.title || 'Untitled'}"? This cannot be undone.`)) return;
    try {
      await api('DELETE', `/posts/${encodeURIComponent(p.id)}`);
      drawer.close();
      notify('Post deleted.');
      await refresh();
    } catch (e) { notify(e.message, 'error'); }
    return;
  }
  try {
    const r = await api('POST', `/posts/${encodeURIComponent(p.id)}/${id}`, extra);
    const done = { schedule: 'Scheduled', pause: 'Paused', retry: 'Scheduled again for a new try' }[id];
    notify(`${done}: ${p.title || 'Untitled'}.`);
    if (r?.post) { S.openPost = r.post; renderDrawer(); }
    await refresh();
  } catch (e) { notify(e.message, 'error'); }
}

/* ---------- new / edit form ---------- */

const editor = $('#editor');
const form = $('#postForm');

function setWhen(mode) {
  form.elements.when.value = mode;
  $('#fAtWrap').hidden = mode !== 'at';
}

function openEditor(p, atMs) {
  S.editing = p;
  form.reset();
  $('#fError').hidden = true;
  $('#fTitle').textContent = p ? 'Edit post' : 'New post';
  $('#fDraft').hidden = !!p;
  $('#fSchedule').hidden = !!p;
  $('#fSave').hidden = !p;
  $('#fSlotOpt').hidden = !!p;
  $('#fAtTz').textContent = S.tz;

  const nets = S.status?.networks || {};
  for (const n of NETS) {
    const hint = form.querySelector(`[data-net-hint="${n}"]`);
    const x = nets[n] || {};
    const ready = n === 'tiktok' ? x.enabled && x.connected : x.enabled && x.ready;
    hint.textContent = ready ? '' : (x.enabled ? 'not working now' : 'not set up');
  }

  if (p) {
    form.elements.title.value = p.title || '';
    for (const box of form.querySelectorAll('input[name="net"]')) box.checked = (p.networks || []).includes(box.value);
    form.elements.format.value = p.format === 'post' ? 'post' : 'reel';
    form.elements.media.value = (p.media || []).map((m) => m.url).join('\n');
    form.elements.cover.value = p.cover?.url || '';
    form.elements.capIg.value = p.captions?.instagram || '';
    form.elements.capFb.value = p.captions?.facebook || '';
    form.elements.capTt.value = p.captions?.tiktok || p.tiktok?.caption || '';
    $('#fMore').open = !!(p.captions?.facebook || p.captions?.tiktok || p.tiktok?.caption);
    setTiktokOptions(p.tiktok);
    const v = Number.isFinite(Date.parse(p.at)) ? toLocalInput(Date.parse(p.at)) : '';
    form.elements.at.value = v;
    form.dataset.origAt = v;
    setWhen('at');
  } else {
    for (const box of form.querySelectorAll('input[name="net"]')) {
      const x = nets[box.value] || {};
      box.checked = box.value === 'tiktok' ? !!(x.enabled && x.connected) : !!(x.enabled && x.ready);
    }
    $('#fMore').open = false;
    setTiktokOptions(null);
    form.dataset.origAt = '';
    if (atMs) { form.elements.at.value = toLocalInput(atMs); setWhen('at'); }
    else setWhen((S.settings?.slots || []).length ? 'slot' : 'at');
  }
  updateFormat();
  updateCount();
  editor.showModal();
  form.elements.title.focus();
}

// TikTok labels: the post's own choice, else the defaults the server reports.
function setTiktokOptions(t) {
  const d = S.status?.networks?.tiktok?.defaults || {};
  const pick = (v, fallback) => (typeof v === 'boolean' ? v : !!fallback);
  form.elements.ttAi.checked = pick(t?.aiGenerated, d.aiGenerated);
  form.elements.ttBrandOrganic.checked = pick(t?.brandOrganic, d.brandOrganic);
  form.elements.ttBranded.checked = pick(t?.brandedContent, d.brandedContent);
  form.elements.ttPrivacy.value = t?.privacyLevel || '';
  updateTiktokOptions();
}
function updateTiktokOptions() {
  $('#fTtOpts').hidden = !form.querySelector('input[name="net"][value="tiktok"]')?.checked;
}

function updateFormat() {
  $('#coverField').hidden = form.elements.format.value !== 'reel';
}
function updateCount() {
  const n = form.elements.capIg.value.length;
  $('#fCapIgCount').textContent = `${n} / 2200`;
}
form.addEventListener('change', (e) => {
  if (e.target.name === 'format') updateFormat();
  if (e.target.name === 'net') updateTiktokOptions();
  if (e.target.name === 'when') setWhen(e.target.value);
});
form.elements.capIg.addEventListener('input', updateCount);
for (const b of editor.querySelectorAll('[data-close]')) b.addEventListener('click', () => editor.close());

function formError(msg) {
  const el = $('#fError');
  el.textContent = msg;
  el.hidden = false;
  el.scrollIntoView({ block: 'nearest' });
}

function readForm() {
  const f = form.elements;
  const title = f.title.value.trim();
  const networks = [...form.querySelectorAll('input[name="net"]:checked')].map((x) => x.value);
  const format = f.format.value;
  const lines = f.media.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!title) return { error: 'Add a title so you can find the post later.', focus: f.title };
  if (!networks.length) return { error: 'Pick at least one network.', focus: form.querySelector('input[name="net"]') };
  if (!lines.length) return { error: 'Add the media: one address or file name per line.', focus: f.media };
  if (format === 'reel' && lines.length !== 1) return { error: 'A reel takes exactly one video.', focus: f.media };
  if (format === 'post' && lines.length > 10) return { error: 'A photo post takes at most 10 images.', focus: f.media };
  const media = lines.map((url) => ({ url, kind: format === 'reel' || isVideo(url) ? 'video' : 'image', alt: '' }));
  const cover = format === 'reel' && f.cover.value.trim() ? { url: f.cover.value.trim() } : null;
  const body = {
    title, networks, format, media, cover,
    captions: { instagram: f.capIg.value, facebook: f.capFb.value, tiktok: f.capTt.value },
  };
  if (networks.includes('tiktok')) {
    // Keep a TikTok-only video; the caption now lives in captions.tiktok.
    const keep = { ...(S.editing?.tiktok || {}) };
    delete keep.caption;
    body.tiktok = {
      ...keep,
      aiGenerated: f.ttAi.checked,
      brandOrganic: f.ttBrandOrganic.checked,
      brandedContent: f.ttBranded.checked,
    };
    if (f.ttPrivacy.value) body.tiktok.privacyLevel = f.ttPrivacy.value;
    else delete body.tiktok.privacyLevel;
  }
  if (f.when.value === 'at') {
    if (!f.at.value) return { error: 'Pick a date and time, or choose the next free slot.', focus: f.at };
    const ms = fromLocalInput(f.at.value);
    if (ms == null) return { error: 'That date and time could not be read.', focus: f.at };
    if (f.at.value !== form.dataset.origAt && ms < Date.now()) {
      return { error: 'That time has passed. Pick a time in the future: posts more than 60 minutes late are never posted.', focus: f.at };
    }
    body.at = new Date(ms).toISOString();
  }
  return { body };
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = e.submitter?.value || (S.editing ? 'save' : 'draft');
  const r = readForm();
  if (r.error) { formError(r.error); r.focus?.focus(); return; }
  $('#fError').hidden = true;
  const buttons = form.querySelectorAll('button[type="submit"]');
  buttons.forEach((b) => { b.disabled = true; });
  try {
    let post;
    if (S.editing) {
      post = (await api('PATCH', `/posts/${encodeURIComponent(S.editing.id)}`, r.body))?.post;
      notify(`Saved: ${r.body.title}.`);
    } else {
      post = (await api('POST', '/posts', { ...r.body, status: 'draft' }))?.post;
      if (mode === 'schedule' && post?.id) {
        post = (await api('POST', `/posts/${encodeURIComponent(post.id)}/schedule`))?.post || post;
        notify(`Scheduled for ${dateTimeText(Date.parse(post.at))}: ${r.body.title}.`);
      } else {
        notify(`Saved as a draft${post?.at ? ' for ' + dateTimeText(Date.parse(post.at)) : ''}: ${r.body.title}.`);
      }
    }
    editor.close();
    if (post?.at) {
      const wk = mondayOf(civilOf(Date.parse(post.at)));
      if (wk !== S.weekStart) S.weekStart = wk;
    }
    await refresh();
  } catch (err) {
    formError(err.message);
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
});

/* ---------- settings ---------- */

function slotRow(value = '') {
  const input = h('input', { type: 'time', step: '60', value, 'aria-label': 'Slot time', required: true });
  const li = h('li', { class: 'slot-row' }, input,
    h('button', { type: 'button', class: 'btn small ghost', onclick: () => { li.remove(); slotEmpty(); },
      'aria-label': `Remove slot ${value || ''}`.trim() }, 'Remove'));
  input.addEventListener('change', () => li.lastChild.setAttribute('aria-label', `Remove slot ${input.value}`));
  return li;
}
function slotEmpty() { $('#slotEmpty').hidden = $('#slotList').children.length > 0; }

/* The server's idea of "now" in the posting zone, for the user to compare with their clock. */
function renderTzClock() {
  const el = $('#tzClock');
  if (!el) return;
  const c = S.status?.clock;
  el.textContent = c ? `The app's clock says ${c} in this timezone. If your clock shows another hour, enter a fixed offset instead, like UTC-7.` : '';
}

function renderSettings() {
  $('#tz').value = S.settings?.timezone || S.tz;
  renderTzClock();
  const list = $('#slotList');
  list.replaceChildren(...(S.settings?.slots || []).map((s) => slotRow(s)));
  slotEmpty();
  renderTiktokStatus();
  const base = S.status?.publicMediaBase;
  $('#mediaBase').textContent = base
    ? `Media file names become addresses under ${base}.`
    : 'PUBLIC_MEDIA_BASE_URL is not set, so media must be given as full public https addresses.';
}

function renderTiktokStatus() {
  const x = S.status?.networks?.tiktok || {};
  const el = $('#ttStatus');
  el.dataset.kind = x.enabled && x.connected ? 'ok' : x.enabled ? 'bad' : 'off';
  if (!x.enabled) el.textContent = 'TikTok is not set up. Add the TikTok app settings to .env and restart the app.';
  else if (x.connected) {
    const until = x.connectedUntil && Number.isFinite(Date.parse(x.connectedUntil)) ? ` until ${dateText(Date.parse(x.connectedUntil))}` : '';
    el.textContent = `Connected${x.username ? ' as @' + x.username : ''}${until}. Connect again before then to keep posting.`;
  } else el.textContent = 'Not connected yet.';
  $('#ttLink').disabled = !x.enabled;
}

(function fillTimezones() {
  let zones = [];
  try { zones = Intl.supportedValuesOf('timeZone'); } catch { /* old browser */ }
  $('#tzList').replaceChildren(...zones.map((z) => h('option', { value: z })));
})();

$('#addSlot').addEventListener('click', () => {
  const row = slotRow('');
  $('#slotList').append(row);
  slotEmpty();
  row.querySelector('input').focus();
});

$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#setMsg');
  const tz = normalizeTz($('#tz').value);
  if (!validTz(tz)) { msg.dataset.kind = 'bad'; msg.textContent = `"${$('#tz').value.trim()}" is not a timezone name. Pick one from the list, like Europe/Berlin, or enter a fixed offset like UTC-7.`; $('#tz').focus(); return; }
  const slots = [...new Set([...$('#slotList').querySelectorAll('input')].map((i) => i.value).filter(Boolean))].sort();
  try {
    const r = await api('PUT', '/settings', { timezone: tz, slots });
    S.settings = (r && (r.settings || (r.timezone ? r : null))) || { timezone: tz, slots };
    applyTz();
    renderSettings();
    msg.dataset.kind = 'ok';
    msg.textContent = 'Saved.';
    await refresh();
  } catch (err) { msg.dataset.kind = 'bad'; msg.textContent = err.message; }
});

$('#ttLink').addEventListener('click', async () => {
  const msg = $('#ttMsg');
  const fb = $('#ttLinkFallback');
  try {
    const r = await api('GET', '/tiktok/link');
    const link = safeHref(r?.link);
    if (!link) throw new Error('The app did not return a connect link.');
    fb.href = link;
    fb.hidden = false;
    window.open(link, '_blank', 'noopener');
    msg.dataset.kind = '';
    msg.textContent = 'The connect page opened in a new tab.';
  } catch (err) { msg.dataset.kind = 'bad'; msg.textContent = err.message; }
});

$('#ttForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#ttMsg');
  const v = $('#ttCode').value.trim();
  if (!v) { msg.dataset.kind = 'bad'; msg.textContent = 'Paste the address TikTok sent you to, or the code from it.'; $('#ttCode').focus(); return; }
  try {
    const r = await api('POST', '/tiktok/code', /^https?:\/\//i.test(v) ? { url: v } : { code: v });
    $('#ttCode').value = '';
    msg.dataset.kind = 'ok';
    msg.textContent = r?.connected ? `Connected${r.username ? ' as @' + r.username : ''}.` : 'TikTok did not confirm the connection.';
    await refresh();
    renderTiktokStatus();
  } catch (err) { msg.dataset.kind = 'bad'; msg.textContent = err.message; }
});

function tree(v) {
  if (v === null || v === undefined) return h('span', { class: 'muted' }, 'none');
  if (Array.isArray(v)) {
    if (!v.length) return h('span', { class: 'muted' }, 'none');
    return h('ul', { class: 'tree-list' }, v.map((x) => h('li', null, tree(x))));
  }
  if (typeof v === 'object') {
    return h('dl', { class: 'tree' }, Object.entries(v).flatMap(([k, x]) => [h('dt', null, k), h('dd', null, tree(x))]));
  }
  if (typeof v === 'boolean') return h('span', { class: v ? 'yes' : 'no' }, v ? 'yes' : 'no');
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && Number.isFinite(Date.parse(v))) {
    return h('span', { title: v }, dateTimeText(Date.parse(v)) + ', ' + new Date(v).getUTCFullYear());
  }
  return h('span', null, String(v));
}

$('#checkBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const out = $('#checkOut');
  const msg = $('#checkMsg');
  btn.disabled = true;
  msg.dataset.kind = '';
  msg.textContent = 'Asking Meta and TikTok';
  try {
    const r = await api('GET', '/check');
    out.replaceChildren(
      h('section', null, h('h3', null, 'Meta (Instagram and Facebook)'), tree(r?.meta)),
      h('section', null, h('h3', null, 'TikTok'), tree(r?.tiktok)));
    out.hidden = false;
    msg.textContent = `Checked at ${timeText(Date.now())}.`;
  } catch (err) {
    msg.dataset.kind = 'bad';
    msg.textContent = err.message;
  } finally { btn.disabled = false; }
});

/* ---------- tabs ---------- */

function showTab(name) {
  for (const b of document.querySelectorAll('.tab')) {
    if (b.dataset.tab === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  $('#schedule').hidden = name !== 'schedule';
  $('#settings').hidden = name !== 'settings';
  if (name === 'settings') renderSettings();
  history.replaceState(null, '', location.search + (name === 'settings' ? '#settings' : ''));
}
for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => showTab(b.dataset.tab));

/* ---------- refresh loop ---------- */

function applyTz() {
  const want = S.settings?.timezone || S.status?.timezone;
  const tz = validTz(want) ? want : (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  if (tz !== S.tz) { S.tz = tz; fmtCache.clear(); }
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    S.status = await api('GET', '/status');
    applyTz();
    if (S.weekStart == null) S.weekStart = mondayOf(civilOf(Date.now()));
    await loadPosts();
    renderHeader();
    renderSchedule();
    if (!$('#settings').hidden) renderTiktokStatus();
    if (S.openPost && drawer.open) {
      try {
        const r = await api('GET', `/posts/${encodeURIComponent(S.openPost.id)}`);
        if (r?.post && r.post.updatedAt !== S.openPost.updatedAt) { S.openPost = r.post; renderDrawer(); }
      } catch { /* deleted elsewhere: leave the drawer as it is */ }
    }
  } catch (e) {
    notify(e.message, 'error');
  } finally {
    refreshing = false;
  }
}

async function start() {
  if (document.documentElement.dataset.demo) {
    $('.brand').append(h('span', { class: 'demo-tag', title: 'Sample data in this browser tab only. Nothing is posted.' }, 'Demo data'));
  } else if (TOKEN === '__UI_TOKEN__') {
    notify('This page was not opened through the app. Start it with "npm start" and open the address it prints.', 'error');
  }
  try {
    S.settings = await api('GET', '/settings');
  } catch (e) {
    notify(e.message, 'error');
  }
  await refresh();
  if (S.weekStart == null) { S.weekStart = mondayOf(civilOf(Date.now())); renderSchedule(); }
  if (location.hash === '#settings') showTab('settings');
  setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
}

start();
