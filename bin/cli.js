#!/usr/bin/env node
// social-autopost command line. Works directly on the data folder; only `start`
// runs the web server. Add --json to any command for machine-readable output.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigError, loadConfig, normalizeTimeZone, validTimeZone } from '../src/config.js';
import { metaCheck } from '../src/meta.js';
import { ValidationError, hasStarted, validatePost } from '../src/posts.js';
import { createScheduler } from '../src/scheduler.js';
import { createServer, retryPost } from '../src/server.js';
import { nextFreeSlot, normalizeSlots, validSlot, wallClock } from '../src/slots.js';
import { createStore } from '../src/store.js';
import { START_WITHIN_MS } from '../src/publisher.js';
import { TikTokError, codeFromInput, connectLink, exchangeCode, tiktokCheck } from '../src/tiktok.js';

const HELP = `social-autopost: schedule posts to Instagram, Facebook Pages and TikTok

Usage: social-autopost <command> [options]

  start                          web UI + scheduler (http://HOST:PORT)
  list [--all]                   posts not yet out (--all: every post)
  add <post.json>                add post(s) from a file (one post, an array, or {"posts": [...]})
  add --title T --networks instagram,facebook --media a.mp4 --caption "..." [--at ISO] [--format reel|post] [--cover c.jpg] [--schedule]
  schedule <id>                  draft/paused -> scheduled
  pause <id>                     scheduled -> paused
  retry <id> [--repost]          failed -> scheduled (--repost: you checked and the post is NOT on the network)
  delete <id>                    delete a post that hasn't started
  run                            one publish pass now (no server needed)
  check                          what the Meta token and TikTok connection reach
  tiktok-link                    the link to connect the TikTok account
  tiktok-code <code-or-url>      finish connecting with the code or the whole redirect URL
  tiktok-verify [--prefix]       verify PUBLIC_MEDIA_BASE_URL's domain (or URL prefix) with TikTok
  slots [--set 09:00,12:00] [--timezone Area/City | UTC-7]

Options: --json  machine-readable output`;

const BOOLEAN = new Set(['all', 'json', 'schedule', 'repost', 'prefix', 'help']);

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') opt.help = true;
    else if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      if (inline !== undefined) opt[k] = inline;
      else if (BOOLEAN.has(k)) opt[k] = true;
      else opt[k] = argv[++i] ?? '';
    } else pos.push(a);
  }
  return { pos, opt };
}

class UserError extends Error {}

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  if (!cmd || opt.help || cmd === 'help') {
    console.log(HELP);
    return;
  }
  const config = loadConfig();
  const store = createStore({ dataDir: config.dataDir, secret: config.appSecret, timezone: config.timezone });
  const out = (value, text) => console.log(opt.json ? JSON.stringify(value, null, 2) : text ?? JSON.stringify(value, null, 2));
  const settings = await store.getSettings();
  const when = iso => {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '-';
    const w = wallClock(t, settings.timezone);
    const two = n => String(n).padStart(2, '0');
    return `${w.year}-${two(w.month)}-${two(w.day)} ${two(w.hour)}:${two(w.minute)}`;
  };
  // What the app believes the time is. Node's own zone data can be older than a region's
  // latest clock rules, so this is printed for the user to compare with their clock.
  const clock = tz => {
    const w = wallClock(Date.now(), tz);
    return `${String(w.hour).padStart(2, '0')}:${String(w.minute).padStart(2, '0')}`;
  };
  const clockNote = tz => `It is now ${clock(tz)} in ${tz}. If your clock shows another hour, set a fixed offset, for example: slots --timezone UTC-7`;
  // Read-check-write one post in a single step (store.updatePost).
  const change = async (id, fn) => {
    if (!id) throw new UserError('Give a post id (see `social-autopost list`).');
    const saved = await store.updatePost(id, fn);
    if (!saved) throw new UserError(`No post ${id}.`);
    return saved;
  };
  const line = p => {
    const progress = p.networks.map(n => {
      const s = p.state?.[n] ?? {};
      return `${n}:${s.done ? 'done' : s.error ? 'error' : s.tries ? `try${s.tries}` : Object.keys(s).length ? 'working' : '-'}`;
    }).join(' ');
    return `${when(p.at)}  ${p.id}  ${p.status.padEnd(10)}  ${progress}  ${p.title}`;
  };

  switch (cmd) {
    case 'start': {
      const scheduler = createScheduler({ config, store });
      const server = createServer({ config, store, scheduler });
      const listen = (srv, port, host) => new Promise((ok, fail) => {
        srv.once('error', fail);
        srv.listen(port, host, ok);
      });
      await listen(server, config.port, config.host);
      // The optional public listener: only /media/ and /tiktok/callback.
      let publicServer = null;
      if (config.publicPort !== null) {
        publicServer = createServer({ config, store, publicOnly: true });
        await listen(publicServer, config.publicPort, config.publicHost);
      }
      scheduler.start();
      const { port } = server.address();
      console.log(`social-autopost is running: http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${port}/`);
      if (publicServer) console.log(`Public listener (only /media/ and /tiktok/callback): ${config.publicHost}:${publicServer.address().port}`);
      console.log(`Time zone ${settings.timezone}, publishing every ${config.tickSeconds} s. Ctrl+C to stop.`);
      console.log(clockNote(settings.timezone));
      if (config.timezoneGuessed) {
        console.error(`Note: this machine did not report its time zone, so ${config.timezone} was guessed from the clock (it does not follow daylight saving). Set TIMEZONE in .env, for example TIMEZONE=America/New_York.`);
      }
      const stop = () => {
        scheduler.stop();
        store.releaseRunLock();
        publicServer?.close();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return 'running';
    }

    case 'list': {
      const posts = (await store.listPosts())
        .filter(p => opt.all || p.status !== 'posted')
        .sort((a, b) => (Date.parse(a.at) || Infinity) - (Date.parse(b.at) || Infinity));
      out({ posts }, posts.length ? posts.map(line).join('\n') : 'No posts.');
      return;
    }

    case 'add': {
      let items;
      if (pos[1]) {
        let data;
        try {
          data = JSON.parse(readFileSync(resolve(pos[1]), 'utf8'));
        } catch (e) {
          throw new UserError(`Can't read ${pos[1]}: ${e.message}`);
        }
        items = Array.isArray(data) ? data : Array.isArray(data?.posts) ? data.posts : [data];
      } else {
        const media = String(opt.media ?? '').split(',').map(s => s.trim()).filter(Boolean);
        const caption = opt.caption ?? '';
        items = [{
          title: opt.title,
          at: opt.at,
          networks: String(opt.networks ?? '').split(',').map(s => s.trim()).filter(Boolean),
          format: opt.format,
          media,
          cover: opt.cover ? { url: opt.cover } : null,
          captions: { instagram: caption },
        }];
      }
      const made = [];
      for (const [i, item] of items.entries()) {
        let fields;
        try {
          fields = validatePost({ ...item, status: opt.schedule ? 'scheduled' : item.status ?? 'draft' });
        } catch (e) {
          if (e instanceof ValidationError) throw new UserError(`Post ${i + 1}: ${e.message}`);
          throw e;
        }
        if (!fields.at) {
          const s = await store.getSettings();
          fields.at = nextFreeSlot({ slots: s.slots, timezone: s.timezone, posts: await store.listPosts() });
          if (!fields.at) throw new UserError(`Post ${i + 1}: no "at" and no free slot (set slots with \`social-autopost slots --set 09:00,15:00\`).`);
        }
        made.push(await store.createPost({ ...JSON.parse(JSON.stringify(fields)), state: {} }));
      }
      out({ posts: made }, made.map(p => `added ${line(p)}`).join('\n'));
      return;
    }

    case 'schedule': {
      const saved = await change(pos[1], p => {
        if (!['draft', 'paused'].includes(p.status)) throw new UserError(`A ${p.status} post can't be scheduled.`);
        if (!hasStarted(p) && Date.parse(p.at) < Date.now() - START_WITHIN_MS) throw new UserError('Its time is more than 60 minutes ago; edit it first.');
        return { ...p, status: 'scheduled' };
      });
      out({ post: saved }, `scheduled ${line(saved)}`);
      return;
    }

    case 'pause': {
      const saved = await change(pos[1], p => {
        if (!['scheduled', 'publishing'].includes(p.status)) throw new UserError(`A ${p.status} post can't be paused.`);
        return { ...p, status: 'paused' };
      });
      out({ post: saved }, `paused ${line(saved)}`);
      return;
    }

    case 'retry': {
      const saved = await change(pos[1], p => {
        try {
          return retryPost(p, { repost: Boolean(opt.repost) });
        } catch (e) {
          throw new UserError(e.message);
        }
      });
      out({ post: saved }, `retrying ${line(saved)}`);
      return;
    }

    case 'delete': {
      if (!pos[1]) throw new UserError('Give a post id (see `social-autopost list`).');
      const gone = await store.deletePost(pos[1], p => {
        if (hasStarted(p)) throw new UserError('This post has started publishing (or is out), so it cannot be deleted.');
      });
      if (!gone) throw new UserError(`No post ${pos[1]}.`);
      out({ ok: true, id: pos[1] }, `deleted ${pos[1]}`);
      return;
    }

    case 'run': {
      const result = await createScheduler({ config, store }).runOnce();
      out(result, result.skipped
        ? `Skipped: ${result.skipped}`
        : `posted: ${result.posted.join(', ') || '-'}\nfailed: ${result.failed.join(', ') || '-'}\nworking: ${result.working.join(', ') || '-'}`);
      return;
    }

    case 'check': {
      const [meta, tiktok] = await Promise.all([metaCheck({ config }), tiktokCheck({ config, store })]);
      out({ meta, tiktok });
      return;
    }

    case 'tiktok-link': {
      const link = connectLink(config, store);
      if (!link) throw new UserError('TikTok is not set up: TIKTOK_APP_ID, TIKTOK_APP_SECRET and TIKTOK_AUTH_URL are needed.');
      out({ link }, `Open this link while signed in to the TikTok account (valid 24 hours):\n${link}\n\nThen run: social-autopost tiktok-code "<the whole address you were sent to>"`);
      return;
    }

    case 'tiktok-code': {
      if (!pos[1]) throw new UserError('Give the code, or the whole redirect URL in quotes.');
      let code;
      try {
        code = codeFromInput({ code: pos[1] }, config, store);
        const r = await exchangeCode({ config, store }, code);
        out(r, `Connected${r.username ? ` to @${r.username}` : ''}.`);
      } catch (e) {
        if (e instanceof TikTokError) throw new UserError(e.message);
        throw e;
      }
      return;
    }

    case 'tiktok-verify': {
      const r = await tiktokCheck({ config, store }, { verify: true, prefix: Boolean(opt.prefix) });
      out(r);
      return;
    }

    case 'slots': {
      const next = {};
      if (opt.set !== undefined) {
        const list = String(opt.set).split(',').map(s => s.trim()).filter(Boolean);
        const bad = list.filter(s => !validSlot(s));
        if (bad.length) throw new UserError(`Not HH:MM (24-hour): ${bad.join(', ')}`);
        next.slots = normalizeSlots(list);
      }
      if (opt.timezone !== undefined) {
        const zone = normalizeTimeZone(String(opt.timezone));
        if (!validTimeZone(zone)) throw new UserError(`Unknown time zone: ${opt.timezone}. Use an IANA name (Europe/Berlin) or a fixed offset (UTC-7).`);
        next.timezone = zone;
      }
      const s = Object.keys(next).length ? await store.putSettings(next) : await store.getSettings();
      const free = nextFreeSlot({ slots: s.slots, timezone: s.timezone, posts: await store.listPosts() });
      out({ ...s, nextFree: free, clock: clock(s.timezone) }, `time zone: ${s.timezone}\n${clockNote(s.timezone)}\nslots: ${s.slots.join(', ') || '(none)'}\nnext free: ${free ? when(free) : '-'}`);
      return;
    }

    default:
      throw new UserError(`Unknown command "${cmd}". Try: social-autopost help`);
  }
}

main().then(
  r => {
    if (r !== 'running') process.exitCode = 0;
  },
  e => {
    if (e instanceof ConfigError || e instanceof UserError) {
      console.error(e.message);
      process.exitCode = 1;
      return;
    }
    console.error(e?.message ?? e);
    process.exitCode = 1;
  },
);
