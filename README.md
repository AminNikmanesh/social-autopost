# social-autopost

[![CI](https://github.com/AminNikmanesh/social-autopost/actions/workflows/test.yml/badge.svg)](https://github.com/AminNikmanesh/social-autopost/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

social-autopost is a small scheduler you run on your own computer or server. It posts reels,
photos and carousels to Instagram, Facebook Pages and TikTok at the times you pick, through
each network's official API. A local web page shows the week, what went out, and what failed
and why. It has no runtime dependencies and no build step, and it can also be driven by
Claude Code as a skill.

**Tested on real accounts:** photo posts to an Instagram business account and a Facebook Page,
end to end (December 2026). Reels and TikTok so far only against the test mocks.

![Demo](docs/demo.gif)

## Why

- **Free and self-hosted.** No monthly fee, no post caps of its own and no per-seat pricing.
  Your posts, tokens and schedule stay on your machine.
- **Posts to TikTok directly** through TikTok's Accounts API, not as a draft or a reminder on
  your phone. Most open tools can't do this. You need your own TikTok developer app with
  Accounts API access ([docs/tiktok-setup.md](docs/tiktok-setup.md)).
- **Careful about double posts.** Every step is saved before the next one starts. If a publish
  call gets no answer, the app looks the post up or asks you to check, instead of sending it
  again.
- **Zero dependencies.** Plain Node.js, no build step, nothing to `npm install`.
- **Readable code.** A few small files you can read in an afternoon. See
  [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Works as a Claude Code skill.** Ask Claude what's scheduled, or to retry a failed post.

| | social-autopost | typical hosted scheduler |
|---|---|---|
| Cost | Free (your own computer or server) | Monthly subscription, often per seat or per account |
| Post limits | Only the networks' own API limits | Plan limits on posts or scheduled posts, plus the networks' limits |
| Your data | Stays on your machine; tokens sealed at rest | Stored on the vendor's servers |
| TikTok direct post | Yes, through your own approved TikTok app | Depends on the service |
| Open source | Yes, MIT | Usually not |

## Features

- One post, up to three networks: Instagram (reel, photo, carousel), a Facebook Page (reel,
  photos) and TikTok (video, photos).
- A different caption per network, or one caption for all. TikTok gets a shortened copy of
  the Instagram caption if you don't write one.
- Posting slots (for example 08:30, 13:00, 18:30). A new post can take the next free slot.
- Careful about double posts. Every step is recorded before the next one starts. When a
  network's answer to a "publish" call is lost, the app looks the post up (Facebook) or stops
  and asks you to check (TikTok) instead of sending it again.
- Never posts late. Anything not started within 60 minutes of its time is skipped.
- A web UI with a week view and a list view, and a command line for scripts and Claude Code.
- Tokens are sealed at rest. The UI and API only listen on 127.0.0.1 by default.

## How it works

The app checks for due posts every 60 seconds. For each scheduled post, each network moves
through its own steps. The id from every step is saved before the next step starts, so a run
that stops halfway picks up where it left off.

```
scheduled post, time reached
 |
 +-- Instagram:  create container -> wait until FINISHED -> media_publish -> get permalink -> done
 |               (carousel: one container per image first, then the carousel container)
 |
 +-- Facebook:   reel:   start upload -> upload from URL -> finish and publish -> cover -> done
 |               photos: upload unpublished -> post to the feed -> done
 |               (no answer from the feed call? look for the post on the Page, never resend)
 |
 +-- TikTok:     refresh token if needed -> send video or photos -> save share id
                 -> poll status -> done with link
                 (no clear answer when sending? stop and ask you to check, no resend)

 all networks done   -> status "posted", links saved
 any network failed  -> status "failed", the others still finish on their own
```

Short network errors (rate limits, timeouts, 5xx) are tried again on the next run, up to 6
tries. On the calls that publish (Facebook's feed post, TikTok's publish), a timeout, a 5xx or
an unreadable answer is treated as "maybe posted", never as "not posted". A post that is not
done 6 hours after its time fails.

## Requirements

- Node.js 20 or newer.
- For Instagram and Facebook: a Meta developer app, an Instagram professional account linked to
  a Facebook Page, and a token. See [docs/meta-setup.md](docs/meta-setup.md).
- For TikTok: a TikTok API for Business app with Accounts API access. See
  [docs/tiktok-setup.md](docs/tiktok-setup.md).
- Somewhere public to host your media files (see below).

You can set up only the networks you use.

## Quick start

```sh
git clone https://github.com/AminNikmanesh/social-autopost.git
cd social-autopost
cp .env.example .env
```

Make a random `APP_SECRET` and put it in `.env`:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Fill in the Meta and TikTok settings you need, then start it:

```sh
npm start
```

Open http://127.0.0.1:8787 in your browser. Run `node bin/cli.js check` (or the
"Check connections" button in Settings) before your first post.

To try the UI with sample data and no accounts, open `public/index.html` through any static
file server with `?demo=1` at the end of the address. Nothing is posted in demo mode.

## Media hosting

Meta and TikTok do not take file uploads from this app. They download each file from a public
https address. A file on `localhost` or your home network will not work.

- Put your files in a bucket or CDN with public https links, and use those links as media.
- Or keep files in the `media/` folder and make them public with a tunnel or a reverse proxy.
  Set `PUBLIC_PORT` (for example `8788`) to start a second listener that serves only
  `/media/` and `/tiktok/callback`, and point the tunnel at that port. Set
  `PUBLIC_MEDIA_BASE_URL` to the public address of `/media` (for example
  `https://media.example.com/media`). A media entry that is a bare file name, like
  `morning-tips.mp4`, then becomes `PUBLIC_MEDIA_BASE_URL/morning-tips.mp4`.
- **Expose only the public port (or only `/media/` and `/tiktok/callback`) through a tunnel or
  proxy, never `/` or `/api`.** The main port refuses the API to anything relayed by a proxy,
  but the public listener is the safe thing to expose.
- TikTok only fetches from a domain or URL prefix you have verified with it. Verify it with
  `node bin/cli.js tiktok-verify` (see [docs/tiktok-setup.md](docs/tiktok-setup.md)).
- TikTok does not follow redirects. The address must serve the file directly.
- Instagram images must be JPEG. TikTok photos must be JPEG too.
- Reels should be vertical MP4 (H.264, AAC). Check each network's current limits for length
  and size.

## The web UI

![Schedule view](docs/screenshot.png)

- **Header:** a pill per network (green connected, grey not set up, red a problem), the last
  run, and a "Run now" button.
- **Schedule, Week:** seven days, each post at its time, and your empty slots as dashed
  markers. Click an empty slot to add a post there.
- **Schedule, List:** time, title, networks, status and progress per network, with links to
  live posts and error messages.
- **Post details:** captions, media, the step each network reached, links and errors, and the
  actions allowed right now (Schedule, Pause, Retry, Edit, Delete). A disabled action says why.
- **New post:** title, networks, format, media addresses, cover, captions, TikTok labels
  (AI-generated, own brand, paid partnership, who can see a photo post), and a time or "next
  free slot".
- **Settings:** timezone, posting slots, the TikTok connection, and a connection check.

All times are shown in the configured timezone. The page refreshes every 30 seconds.

## Command line

The CLI works on the same data folder and does not need the server running. Run it from the
repo folder. If you want a `social-autopost` command everywhere, run `npm link` once in the
repo folder.

```sh
node bin/cli.js start                  # web UI + scheduler
node bin/cli.js list [--all]           # posts not yet out (--all: every post)
node bin/cli.js add post.json          # add posts from a file
node bin/cli.js add --title "Five quick tips for a calmer morning" \
  --networks instagram,facebook,tiktok --media calmer-morning.mp4 \
  --caption "Mornings feel easier with a plan." [--at 2027-01-05T17:00:00Z] [--schedule]
node bin/cli.js schedule <id>          # draft or paused -> scheduled
node bin/cli.js pause <id>             # scheduled -> paused
node bin/cli.js retry <id> [--repost]  # failed -> scheduled
node bin/cli.js delete <id>            # only if nothing has started
node bin/cli.js run                    # one publish pass now
node bin/cli.js check                  # what the Meta token and TikTok connection reach
node bin/cli.js tiktok-link            # link to connect the TikTok account
node bin/cli.js tiktok-code "<url>"    # finish connecting with the redirect address
node bin/cli.js tiktok-verify          # verify your media domain with TikTok
node bin/cli.js slots --set 08:30,13:00,18:30 [--timezone Europe/Berlin]
```

Add `--json` to any command for machine-readable output. See
[examples/posts.example.json](examples/posts.example.json) for the post file format.

`retry --repost` is only for a post that failed with no answer from the network. Check the
network first. Use `--repost` only if the post is not there, or it may appear twice.

## TikTok labels

TikTok asks you to disclose AI-generated content and commercial content. Each post can set
`tiktok.aiGenerated`, `tiktok.brandOrganic` (promotes your own brand) and
`tiktok.brandedContent` (a paid partnership), and `tiktok.privacyLevel` for photo posts
(`PUBLIC_TO_EVERYONE`, `MUTUAL_FOLLOW_FRIENDS`, `FOLLOWER_OF_CREATOR` or `SELF_ONLY`). Posts
that don't set them use `TIKTOK_AI_GENERATED`, `TIKTOK_BRAND_ORGANIC`,
`TIKTOK_BRANDED_CONTENT` (all `false` by default) and `TIKTOK_PRIVACY_LEVEL` (default
`PUBLIC_TO_EVERYONE`). Set them honestly; the app does not decide for you.

## Posts only go out while the app runs

There is no cloud service behind this. Posts go out only while `npm start` (or
`node bin/cli.js start`) is running, or when you run `node bin/cli.js run`. If the app is off
at a post's time and is not back within 60 minutes, that post is skipped and marked failed
("not posted late"). It is never posted late. Retry it to give it a new time.

To keep it running, use a process manager, a system service, or a scheduled task that runs
`node bin/cli.js run` every few minutes.

## If posts go out an hour off

Slot times are worked out with the time zone data built into Node. When a region changes its
clock rules (for example, stops switching between summer and winter time), a Node release
from before the change still uses the old rules, so for part of the year the app is an hour
off. Your computer's clock and your browser can be right while Node is wrong.

To check, run `node bin/cli.js slots`: it prints the time the app believes it is. The
Settings page shows the same. If that is not what your clock shows, either update Node or
set a fixed offset, which never shifts with the seasons:

```sh
node bin/cli.js slots --timezone UTC-7
```

`TIMEZONE=UTC-7` in `.env` and the Timezone box in Settings take the same form (`UTC-7`,
`UTC+5:30`, `-07:00`). A zone set in Settings or with `slots --timezone` wins over `.env`.

## Limits

- Instagram allows 100 posts through the API per account in 24 hours. Carousels count as one.
- TikTok's Accounts API has daily caps per account and per app. They differ by app and change
  over time. Check your app's limits on the TikTok developer site.
- One Instagram account, one Facebook Page and one TikTok account per install. Run a second
  copy with its own `.env` and `DATA_DIR` for another set of accounts.
- No analytics, comment replies or approval steps.

## Security

- The server binds to `127.0.0.1` by default. Don't expose it to the internet. Expose only the
  public listener (`PUBLIC_PORT`: `/media/` and `/tiktok/callback`, nothing else) if you need to.
- The UI and API work only from this machine. The UI token is put into the page, and `/api`
  answers, only for a direct loopback connection with a loopback `Host` and no proxy headers
  (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `CF-Connecting-IP`, `X-Forwarded-Host`).
  Anything relayed by a proxy or tunnel gets a page without the token and `403` from the API.
  To use the UI from another computer, use an SSH tunnel to `127.0.0.1`.
- Every API call needs the UI token. Requests from other sites and unknown host names are refused.
- Each TikTok connect link works once, for 24 hours.
- Tokens are sealed (AES-GCM) in `data/` with a key made from `APP_SECRET`. They are never sent
  to the UI or written to logs, and they are removed from error messages.
- Never commit `.env` or `data/`. Both are in `.gitignore`.
- If `APP_SECRET` leaks, change it, connect TikTok again, and make a new Meta token.

## Use it as a Claude Code skill

`SKILL.md` lets Claude Code schedule and check posts for you through the CLI. Clone the repo
into `~/.claude/skills/social-autopost` (or point Claude Code at your clone), fill in `.env`, and
run `npm test`. Then ask, for example, "what's scheduled this week?" or "retry the failed
post". Claude asks before it schedules or runs anything that posts publicly, and it never
handles your tokens.

## Testing

```sh
npm test
```

The tests use local mock servers for the Meta and TikTok APIs. They never call the real
networks. Photo posting to Instagram and a Facebook Page has also been checked on real
accounts.
GitHub Actions runs them on Node 20, 22 and 24. [CONTRIBUTING.md](CONTRIBUTING.md) explains
how the mock servers work.

## Roadmap

- A Docker image
- Threads
- YouTube Shorts
- LinkedIn
- More than one account per network in one install
- Dark mode for the web UI

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems
privately, as described in [SECURITY.md](SECURITY.md).

If it saves you time, a star on GitHub helps other people find it.

## License

MIT. See [LICENSE](LICENSE).
