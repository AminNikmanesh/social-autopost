// Demo mode: open the UI with ?demo=1 to click through it without the engine.
// Every request to /api/* is answered here from made-up, in-memory sample data.
// Nothing is saved and nothing is posted anywhere.

const realFetch = window.fetch.bind(window);
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// A fixed demo zone, so screenshots never show the viewer's own zone. Override with ?tz=Area/City.
function demoZone() {
  const asked = new URLSearchParams(location.search).get('tz');
  if (asked) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: asked });
      return asked;
    } catch { /* unknown zone: use the default */ }
  }
  return 'Europe/London';
}
const tz = demoZone();
const settings = { timezone: tz, slots: ['08:30', '13:00', '18:30'] };
const started = Date.now();

// Wall-clock parts of an instant in the demo zone.
function wall(ms) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return parts;
}

// An ISO time for "dayOffset days from today, at hh:mm" in the demo zone.
function localAt(dayOffset, hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const today = wall(Date.now());
  const guess = Date.UTC(today.year, today.month - 1, today.day + dayOffset, h, m);
  let t = guess;
  for (let i = 0; i < 2; i++) {
    const w = wall(t);
    t -= Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) - guess;
  }
  return new Date(t).toISOString();
}

let seq = 100;
const newId = () => 'p_demo' + (seq++).toString(36);
const iso = (ms) => new Date(ms).toISOString();

// Small inline pictures so the drawer has real thumbnails without any outside request.
function swatch(bg, fg, label) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500" viewBox="0 0 400 500">` +
    `<rect width="400" height="500" fill="${bg}"/><circle cx="300" cy="120" r="70" fill="${fg}" opacity=".55"/>` +
    `<rect x="40" y="330" width="230" height="22" rx="11" fill="${fg}"/><rect x="40" y="370" width="160" height="22" rx="11" fill="${fg}" opacity=".6"/>` +
    `<text x="40" y="290" font-family="sans-serif" font-size="44" font-weight="700" fill="${fg}">${label}</text></svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

const links = {
  instagram: 'https://www.instagram.com/p/EXAMPLE/',
  facebook: 'https://www.facebook.com/reel/EXAMPLE',
  tiktok: 'https://www.tiktok.com/@example/video/EXAMPLE',
};
const doneState = (n) => ({ done: true, id: 'EXAMPLE', link: links[n], tries: 0 });

function makePost(p) {
  const at = p.at;
  const created = Date.parse(at) - 3 * DAY;
  return {
    id: newId(),
    title: p.title,
    status: p.status,
    at,
    networks: p.networks || ['instagram', 'facebook', 'tiktok'],
    format: p.format || 'reel',
    media: p.media || [{ url: 'https://media.example.com/' + p.file, kind: 'video', alt: '' }],
    cover: p.cover === undefined ? null : p.cover,
    captions: { instagram: '', facebook: '', tiktok: '', ...(p.captions || {}) },
    tiktok: p.tiktok,
    state: p.state || {},
    createdAt: iso(created),
    updatedAt: iso(created + HOUR),
    postedAt: p.postedAt,
    note: p.note,
  };
}

// Where "today" falls decides which earlier slot today already passed.
const nowH = wall(Date.now()).hour;
const todayPast = nowH >= 13 ? '08:30' : null;

const posts = [
  makePost({
    title: 'Five quick tips for a calmer morning',
    status: 'posted', at: localAt(-2, '08:30'), file: 'calmer-morning.mp4',
    cover: { url: 'https://media.example.com/calmer-morning-cover.jpg' },
    captions: { instagram: 'Mornings feel easier with a plan.\n\n1. Lay out clothes the night before\n2. Keep breakfast simple\n3. Leave ten spare minutes\n4. One screen-free moment\n5. Say one kind thing\n\nWhich one will you try first?' },
    state: { instagram: doneState('instagram'), facebook: doneState('facebook'), tiktok: doneState('tiktok') },
    postedAt: localAt(-2, '08:32'),
    note: 'Posted on Instagram, Facebook and TikTok.',
  }),
  makePost({
    title: 'A ten-minute tidy-up routine',
    status: 'failed', at: localAt(-1, '18:30'), file: 'ten-minute-tidy.mp4',
    captions: { instagram: 'Set a timer, pick one room, and stop when it rings. Small and often beats big and rare.', tiktok: 'Ten minutes, one room, done. #tidyup' },
    state: {
      instagram: doneState('instagram'),
      facebook: doneState('facebook'),
      tiktok: { publishing: localAt(-1, '18:31'), error: 'No answer from TikTok after the video was sent (timed out), so it was not sent again. It may be live: check the profile before posting again.', tries: 1 },
    },
    note: 'Instagram and Facebook posted. TikTok failed.',
  }),
  makePost({
    title: 'Three ways to plan a week of meals',
    status: 'posted', at: localAt(-1, '08:30'), format: 'post', networks: ['instagram', 'facebook'],
    media: [
      { url: swatch('#dfe9e3', '#2f5f48', 'Plan'), kind: 'image', alt: 'Slide 1: Plan' },
      { url: swatch('#f3e7d6', '#7a4e1d', 'Shop'), kind: 'image', alt: 'Slide 2: Shop' },
      { url: swatch('#e6e3f4', '#3e3486', 'Cook'), kind: 'image', alt: 'Slide 3: Cook' },
    ],
    captions: { instagram: 'Plan on Sunday, shop once, cook twice. Save this for your next weekly shop.' },
    state: { instagram: doneState('instagram'), facebook: doneState('facebook') },
    postedAt: localAt(-1, '08:31'),
    note: 'Posted on Instagram and Facebook.',
  }),
  makePost({
    title: 'How to keep a plant alive on a busy week',
    status: 'publishing', at: iso(Date.now() - 4 * MIN), file: 'busy-week-plants.mp4',
    captions: { instagram: 'Water on the same day each week and keep it near light. That is most of it.' },
    state: {
      instagram: doneState('instagram'),
      facebook: { video: 'EXAMPLE', uploaded: true, tries: 0 },
      tiktok: { publishing: iso(Date.now() - 3 * MIN), share: 'v_pub_url~EXAMPLE', tries: 0 },
    },
  }),
  makePost({
    title: 'Packing a lunch in five minutes',
    status: 'scheduled', at: localAt(1, '08:30'), file: 'five-minute-lunch.mp4',
    captions: { instagram: 'A five-minute lunch: one grain, one protein, one crunchy thing, one treat.' },
  }),
  makePost({
    title: 'A simple evening wind-down',
    status: 'scheduled', at: localAt(1, '18:30'), file: 'evening-wind-down.mp4', networks: ['instagram', 'tiktok'],
    captions: { instagram: 'Lights low, screens away, one page of a book. Try it for a week.' },
  }),
  makePost({
    title: 'What to keep in a car emergency kit',
    status: 'scheduled', at: localAt(2, '13:00'), format: 'post', networks: ['instagram', 'facebook'],
    media: [
      { url: swatch('#e3ecf6', '#2a5486', 'Kit'), kind: 'image', alt: 'Slide 1: Kit' },
      { url: 'https://media.example.com/car-kit-2.jpg', kind: 'image', alt: '' },
    ],
    captions: { instagram: 'Water, a torch, a blanket, a charger and a first-aid kit. Check it twice a year.' },
  }),
  makePost({
    title: 'Saying no without feeling guilty',
    status: 'paused', at: localAt(3, '13:00'), file: 'saying-no.mp4',
    captions: { instagram: 'A clear no is kinder than a vague maybe.' },
  }),
  makePost({
    title: 'Weekend walk ideas near home',
    status: 'draft', at: localAt(4, '08:30'), file: 'weekend-walks.mp4',
    captions: { instagram: '' },
  }),
];
if (todayPast) {
  posts.push(makePost({
    title: 'One habit that makes Mondays lighter',
    status: 'posted', at: localAt(0, todayPast), file: 'lighter-mondays.mp4',
    captions: { instagram: 'Write tomorrow\'s first task before you stop today.' },
    state: { instagram: doneState('instagram'), facebook: doneState('facebook'), tiktok: doneState('tiktok') },
    postedAt: localAt(0, todayPast),
    note: 'Posted on Instagram, Facebook and TikTok.',
  }));
}

const status = {
  version: '0.1.0-demo',
  timezone: tz,
  networks: {
    instagram: { enabled: true, ready: true, account: '@example.account' },
    facebook: { enabled: true, ready: true, account: 'Example Page' },
    tiktok: { enabled: true, connected: true, username: 'example', connectedUntil: iso(started + 330 * DAY), defaults: { aiGenerated: false, brandOrganic: false, brandedContent: false, privacyLevel: 'PUBLIC_TO_EVERYONE' } },
  },
  scheduler: { tickSeconds: 60, lastRun: iso(started - 40 * 1000), lastResult: { posted: [], failed: [], working: [posts[3].id] }, running: false },
  publicMediaBase: 'https://media.example.com',
};

/* ---------- helpers ---------- */

const reply = (body, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
const fail = (code, error) => reply({ error }, code);
const find = (id) => posts.find((p) => p.id === id);
const clone = (x) => JSON.parse(JSON.stringify(x));

function startedOn(n, s) {
  if (!s) return false;
  return !!(s.container || s.id || s.video || s.share || s.publishing || s.children?.length || s.photos?.length);
}
const anyStarted = (p) => p.networks.some((n) => startedOn(n, p.state[n]));

function validate(b) {
  const known = ['instagram', 'facebook', 'tiktok'];
  if (!Array.isArray(b.networks) || !b.networks.length) return 'Pick at least one network.';
  if (b.networks.some((n) => !known.includes(n))) return 'Unknown network.';
  if (!Array.isArray(b.media) || !b.media.length) return 'Add at least one media file.';
  if (b.format === 'reel' && b.media.length !== 1) return 'A reel takes exactly one video.';
  if (b.format === 'post' && b.media.length > 10) return 'A carousel takes at most 10 images.';
  if ((b.captions?.instagram || '').length > 2200) return 'The Instagram caption is longer than 2200 characters.';
  if (b.format === 'post' && b.networks.includes('tiktok') && b.media.some((m) => !/\.jpe?g([?#]|$)/i.test(m.url))) {
    return 'TikTok photo posts need JPEG images (.jpg or .jpeg).';
  }
  return null;
}

function nextFreeSlot() {
  if (!settings.slots.length) return null;
  const taken = new Set(posts.filter((p) => p.status !== 'draft').map((p) => Date.parse(p.at)));
  for (let d = 0; d < 60; d++) {
    for (const s of [...settings.slots].sort()) {
      const t = Date.parse(localAt(d, s));
      if (t > Date.now() + 5 * MIN && !taken.has(t)) return iso(t);
    }
  }
  return null;
}

function runOnce() {
  const result = { posted: [], failed: [], working: [] };
  for (const p of posts) {
    if (p.status === 'publishing') {
      for (const n of p.networks) if (!p.state[n]?.done) p.state[n] = doneState(n);
    } else if (p.status === 'scheduled' && Date.parse(p.at) <= Date.now()) {
      for (const n of p.networks) p.state[n] = doneState(n);
    } else continue;
    p.status = 'posted';
    p.postedAt = iso(Date.now());
    p.updatedAt = p.postedAt;
    p.note = 'Posted (demo).';
    result.posted.push(p.id);
  }
  status.scheduler.lastRun = iso(Date.now());
  status.scheduler.lastResult = result;
  return result;
}

/* ---------- the fake API ---------- */

async function handle(method, path, query, body) {
  await new Promise((r) => setTimeout(r, 120));
  status.now = iso(Date.now());

  if (path === '/api/status' && method === 'GET') return reply({ ...status, timezone: settings.timezone });
  if (path === '/api/settings' && method === 'GET') return reply(settings);
  if (path === '/api/settings' && method === 'PUT') {
    if (body?.timezone) settings.timezone = body.timezone;
    if (Array.isArray(body?.slots)) settings.slots = body.slots;
    return reply(settings);
  }
  if (path === '/api/run' && method === 'POST') return reply(runOnce());
  if (path === '/api/check' && method === 'GET') {
    return reply({
      meta: {
        ok: true,
        facebook: { pageId: 'EXAMPLE_PAGE_ID', name: 'Example Page', canPost: true },
        instagram: { igId: 'EXAMPLE_IG_ID', username: 'example.account', publishingLimit: { used: 4, quota: 100, hours: 24 } },
        tokenExpires: 'never (system user)',
      },
      tiktok: { ok: true, connected: true, username: 'example', connectedUntil: status.networks.tiktok.connectedUntil, mediaPrefixVerified: true },
    });
  }
  if (path === '/api/tiktok/link' && method === 'GET') return reply({ link: 'https://www.example.com/tiktok-connect-demo?state=demo' });
  if (path === '/api/tiktok/code' && method === 'POST') {
    if (!body?.code && !body?.url) return fail(400, 'Send the code or the redirect address.');
    if (body.url && !/[?&](auth_)?code=/.test(body.url)) return fail(400, 'That address has no code in it. Paste the full address TikTok sent you to.');
    return reply({ connected: true, username: 'example' });
  }

  if (path === '/api/posts' && method === 'GET') {
    const from = query.get('from') ? Date.parse(query.get('from')) : -Infinity;
    const to = query.get('to') ? Date.parse(query.get('to')) : Infinity;
    const st = query.get('status');
    const list = posts
      .filter((p) => { const t = Date.parse(p.at); return t >= from && t < to && (!st || p.status === st); })
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    return reply({ posts: clone(list) });
  }
  if (path === '/api/posts' && method === 'POST') {
    const err = validate(body || {});
    if (err) return fail(400, err);
    const at = body.at || nextFreeSlot();
    if (!at) return fail(400, 'No free slot: add posting times in Settings, or give the post a time.');
    const p = makePost({ ...body, at, status: body.status || 'draft', state: {} });
    p.createdAt = p.updatedAt = iso(Date.now());
    posts.push(p);
    return reply({ post: clone(p) });
  }

  const m = /^\/api\/posts\/([^/]+)(?:\/(schedule|pause|retry))?$/.exec(path);
  if (m) {
    const p = find(decodeURIComponent(m[1]));
    if (!p) return fail(404, 'No post with that id.');
    const act = m[2];
    const touch = () => { p.updatedAt = iso(Date.now()); return reply({ post: clone(p) }); };
    if (!act && method === 'GET') return reply({ post: clone(p) });
    if (!act && method === 'PATCH') {
      if (anyStarted(p) && !(Object.keys(body || {}).length === 1 && body.status === 'paused')) {
        return fail(409, 'Posting has started on a network, so this post can no longer be changed.');
      }
      const next = { ...p, ...body, captions: { ...p.captions, ...(body?.captions || {}) } };
      const err = validate(next);
      if (err) return fail(400, err);
      Object.assign(p, next);
      return touch();
    }
    if (!act && method === 'DELETE') {
      if (anyStarted(p)) return fail(409, 'Posting has started on a network, so this post cannot be deleted here.');
      posts.splice(posts.indexOf(p), 1);
      return reply({ deleted: true });
    }
    if (act === 'schedule' && method === 'POST') {
      if (p.status !== 'draft' && p.status !== 'paused') return fail(409, 'Only drafts and paused posts can be scheduled.');
      if (Date.parse(p.at) < Date.now() - HOUR) return fail(409, 'That time is more than 60 minutes ago. Edit the time first.');
      p.status = 'scheduled';
      return touch();
    }
    if (act === 'pause' && method === 'POST') {
      if (p.status !== 'scheduled' && p.status !== 'publishing') return fail(409, 'Only scheduled posts can be paused.');
      p.status = 'paused';
      return touch();
    }
    if (act === 'retry' && method === 'POST') {
      if (p.status !== 'failed') return fail(409, 'Only failed posts can be retried.');
      for (const n of p.networks) {
        const s = p.state[n];
        if (s?.error) { delete s.error; delete s.tries; if (body?.repost) delete s.publishing; }
      }
      if (Date.parse(p.at) < Date.now() - HOUR) p.at = iso(Date.now());
      p.status = 'scheduled';
      p.note = undefined;
      return touch();
    }
  }
  return fail(404, `Demo mode has no answer for ${method} ${path}.`);
}

window.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return realFetch(input, init);
  const method = (init.method || 'GET').toUpperCase();
  let body;
  try { body = init.body ? JSON.parse(init.body) : undefined; } catch { return fail(400, 'Body is not JSON.'); }
  return handle(method, url.pathname, url.searchParams, body);
};

document.documentElement.dataset.demo = '1';
console.info('social-autopost demo mode: sample data, nothing is posted.');
