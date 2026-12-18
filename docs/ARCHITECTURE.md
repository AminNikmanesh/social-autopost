# social-autopost: architecture

This document is for contributors. It explains how the pieces fit together, the data the app
keeps, the guarantees the publishing loop makes and why, the HTTP API, and the security model.

social-autopost is a small, self-hosted scheduler. It posts photos, carousels and short videos
(reels) to **Instagram**, **Facebook Pages** and **TikTok** through their official APIs. A local
web UI shows and manages the schedule, a CLI does the same from a terminal, and `SKILL.md` lets
Claude Code drive the CLI.

Runtime: Node.js 20+, plain ES modules, **no runtime dependencies**, no build step. Tests run
with `node --test` against local mock servers.

## Layout

```
bin/cli.js            the command line (also starts the server)
src/config.js         reads .env (a tiny parser) and the environment into one config object
src/store.js          JSON files in DATA_DIR: posts, sealed tokens, settings, one-time OAuth states
src/crypto.js         AES-GCM sealing, the signed OAuth state, constant-time compare, the UI token
src/posts.js          post validation and state helpers shared by the API and the CLI
src/media.js          turns a media entry into a public URL
src/caption.js        the caption sent to TikTok
src/slots.js          posting slots and the next free one, in an IANA time zone
src/meta.js           Graph API client, the Instagram and Facebook step functions, metaCheck()
src/tiktok.js         TikTok API for Business client: connect, tokens, the TikTok step function, tiktokCheck()
src/publisher.js      publishDue(): one pass over every due post
src/scheduler.js      runs publishDue on a timer, never two at once
src/server.js         the HTTP server: UI, JSON API, media files, TikTok callback, optional public listener
src/util.js           clip, scrub, network names, the safe media-name pattern
public/               the web UI (vanilla JS, no framework, no outside requests); ?demo=1 runs it on sample data
test/                 node:test suites and their mock Graph / rupload / TikTok servers
examples/             a sample posts file
docs/                 this file and the Meta / TikTok setup guides
```

## Configuration

Everything comes from `.env` or the environment (the environment wins). `.env.example` lists
every key with a comment. The important ones:

| key | meaning |
|---|---|
| `APP_SECRET` | Required, at least 32 characters. Seals stored tokens, signs OAuth state, and derives the UI token. |
| `UI_TOKEN` | Optional separate token for the UI and API (header `x-ui-token`). |
| `HOST` / `PORT` | Main listener, default `127.0.0.1` / `8787`. |
| `PUBLIC_PORT` / `PUBLIC_HOST` | Optional second listener serving only `/media/` and `/tiktok/callback`. |
| `ALLOWED_HOSTS` | Extra `Host` values accepted on the main port. |
| `DATA_DIR` / `MEDIA_DIR` | Data folder (default `./data`) and local media folder (default `./media`). |
| `PUBLIC_MEDIA_BASE_URL` | Public https address where the networks can download media files. |
| `TIMEZONE`, `TICK_SECONDS` | Zone for the UI and slots (default the machine's), seconds between runs (default 60). |
| `META_ACCESS_TOKEN`, `META_PAGE_ID`, `META_IG_ID`, `META_GRAPH_VERSION` | Meta settings. |
| `TIKTOK_APP_ID`, `TIKTOK_APP_SECRET`, `TIKTOK_AUTH_URL`, `TIKTOK_REDIRECT_URI` | TikTok app settings. |
| `TIKTOK_AI_GENERATED`, `TIKTOK_BRAND_ORGANIC`, `TIKTOK_BRANDED_CONTENT`, `TIKTOK_PRIVACY_LEVEL` | TikTok label defaults (false, false, false, `PUBLIC_TO_EVERYONE`). |
| `META_GRAPH_URL`, `META_RUPLOAD_URL`, `TIKTOK_API_URL`, `PAUSE_MS` | Test overrides only. |

Instagram is enabled when the token and `META_IG_ID` are set, Facebook when the token and
`META_PAGE_ID` are set. TikTok needs the app id and secret plus a connected account.

## Data

All data lives in `DATA_DIR` as JSON:

- `posts.json`: `{ "posts": [Post] }`
- `tokens.json`: `{ "tiktok": "v1.<iv>.<ciphertext>" }`, AES-256-GCM with a key derived from
  `APP_SECRET` (HKDF, label `social-autopost:seal`)
- `settings.json`: `{ "timezone": "Europe/London", "slots": ["08:30", "13:00", "18:30"] }`
- `oauth-states.json`: unused one-time OAuth state nonces and their expiry
- `run.lock`, `store.lock`: short-lived lock files (see "Concurrency")

### Post

```js
{
  id: "p_<12 hex>",
  title: "short label",
  status: "draft" | "scheduled" | "publishing" | "posted" | "failed" | "paused",
  at: "2027-01-05T17:00:00.000Z",        // when to post, UTC
  networks: ["instagram", "facebook", "tiktok"],
  format: "reel" | "post",               // reel = one video; post = 1 to 10 images
  media: [{ url: "https://cdn.example.com/a.mp4" | "a.mp4", kind: "video" | "image", alt: "" }],
  cover: { url } | null,                 // optional reel cover (JPEG)
  captions: { instagram, facebook?, tiktok? },   // Facebook falls back to the Instagram caption
  tiktok?: { caption?, video?: { url }, aiGenerated?, brandOrganic?, brandedContent?, privacyLevel? },
  state: { instagram?: State, facebook?: State, tiktok?: State },
  createdAt, updatedAt, postedAt?, note?   // note: a readable outcome with links and errors
}
```

Statuses: `draft` and `paused` are never touched by the publisher. `scheduled` posts are
published when their time comes. A post becomes `publishing` when its first network records a
step, `posted` when every selected network is done, and `failed` when any network failed. The
other networks of a failed post still finish on their own.

TikTok's caption is `tiktok.caption`, else `captions.tiktok`, else the Instagram caption
shortened by `src/caption.js` (the opening paragraphs up to about 300 characters, without
"share this" lines, a "comment WORD" call to action turned into a link-in-bio line, then the
hashtags).

### Network state

| network | fields |
|---|---|
| Instagram | `container`, `children[]`, `id`, `link`, `done`, `error`, `tries` |
| Facebook | `video`, `uploaded`, `cover: 'set' \| 'failed'`, `photos[]`, `publishing`, `id`, `link`, `done`, `error`, `tries` |
| TikTok | `share`, `publishing`, `completeAt`, `id`, `link`, `done`, `error`, `tries` |

## Publishing and its guarantees

`publishDue({ config, store, now, pause, fetch, log })` takes every post whose time has come
and whose status is `scheduled`, `publishing` or `failed` with a network still unfinished. It
moves each network one or more steps forward. It returns `{ posted, failed, working }`.

### Why every step is saved first

A network can crash, time out or lose its answer at any point. A post that was made but whose
answer never arrived must not be made again. So:

- **Every id a network returns is saved before the next call.** A run that stops halfway is
  picked up by the next run from the saved ids.
- **Instagram:** create a container (a reel with `video_url` and optional `cover_url`; one
  image; or one child container per item, then a `CAROUSEL` container). Poll `status_code` up
  to 6 times, `PAUSE_MS` apart; if it is still in progress the next run looks again. A
  container that says `PUBLISHED` was published by an earlier run whose answer was lost, so it
  is done without publishing again. `ERROR` or `EXPIRED` fails the network and drops the dead
  container, so a retry starts fresh. Then `media_publish` and the permalink.
- **Facebook reel:** `video_reels` start, then rupload with `file_url` (Meta fetches the file),
  then finish with `PUBLISHED` and the description. Finishing the same video twice cannot make
  a second reel. An optional cover is uploaded as the preferred thumbnail; if Meta refuses it,
  the cover is recorded as `failed` and the reel still counts as done.
- **Facebook photos:** upload each photo unpublished, save their ids, record the time in
  `publishing`, then call `/feed`. If `/feed` gets no usable answer, `publishing` stays and the
  next run searches the Page's posts since then for one with the same message. If it is still
  missing after 15 minutes, the network fails with a "check the Page" message. Only a clear
  refusal from Meta clears `publishing`.
- **TikTok:** refresh the access token 10 minutes before it expires and save the rotated
  refresh token at once. Record `publishing`, send the video (`/business/video/publish/`) or
  JPEG photos (`/business/photo/publish/`), then save the `share_id`. A `publishing` with no
  share means an earlier call got no usable answer: the network stops and asks you to check
  rather than risk a second post. Then poll `/business/publish/status/`: `FAILED` fails with
  TikTok's reason, `SEND_TO_USER_INBOX` fails ("in drafts"), `PUBLISH_COMPLETE` with post ids
  is done with a link. Complete without ids waits up to 15 minutes, then is done with the
  profile link. TikTok reports errors as HTTP 200 with `code != 0`.
- **"No usable answer" on publish calls.** For the calls that create a post (Facebook `/feed`
  and TikTok publish), a timeout, a dropped connection, HTTP 5xx or 408, or an unreadable body
  counts as "maybe posted", never as "not posted".

### Timing and retries

- A network **not started within 60 minutes** of `at` is not started ("not posted late").
- Anything **not done 6 hours** after `at` fails.
- Transient errors count a try: HTTP 5xx and 429, Meta codes 1, 2, 4, 17, 32, 341, 613 or
  `is_transient`, TikTok codes 40016, 40100, 40200, 40201, 40202, 40902, 50000, 50002, 60001,
  and no answer. A successful step resets the count. At 6 tries the network fails.
- Retry (`failed` to `scheduled`) clears only `error` and `tries` of the failed networks, so
  every saved id is kept, and moves `at` to now if it is more than 60 minutes ago. With
  `repost: true` it also clears the "no answer" marker (`publishing`); use that only after
  checking the network and finding the post is not there.

### Secrets in errors

Every error message is scrubbed of known secrets (config secrets, the Page token, the saved
TikTok tokens, OAuth codes), replaced by `[token]`, and clipped to 300 characters. Tokens are
never logged, saved in posts, or sent to the UI.

## Concurrency

- **Runs never overlap.** Inside the server, a second "run now" joins the run in progress.
  Across processes (the server and `social-autopost run`), `run.lock` holds off a second run;
  a lock whose process is gone, or older than 30 minutes, is taken over.
- **Writes never clobber each other.** Every read-change-write of a post goes through
  `store.updatePost(id, fn)`. It holds `store.lock` (created with O_EXCL, taken over after 10
  s) and has no await between read and write. So a pause from the UI, an edit from the CLI and
  a publisher save can't overwrite one another. Files are written to a temp file and renamed.

## Slots

`settings.slots` holds wall-clock times like `"08:30"`. `nextFreeSlot` returns the first slot
at least 30 minutes from now that no non-draft post uses within one minute. Zone math uses
`Intl`, so daylight-saving changes are handled (a fixed offset such as `UTC-7` is stored as
`Etc/GMT+7`, for machines whose Node zone data is out of date): a slot inside a spring-forward gap is skipped
that day, and a repeated time on a fall-back day uses the first one.

## HTTP API

All JSON, all under `/api`, and every request needs the header `x-ui-token` (see "Security").

| method + path | does |
|---|---|
| `GET /api/status` | `{ version, timezone, now, clock, networks: { instagram: {enabled, ready, account?}, facebook: {enabled, ready, account?}, tiktok: {enabled, connected, username?, connectedUntil?, defaults} }, scheduler: { tickSeconds, lastRun, lastResult, running }, publicMediaBase }` |
| `GET /api/posts?from=&to=&status=` | `{ posts }` sorted by `at`; `status` may be a comma list |
| `POST /api/posts` | create; `at` optional (next free slot, 400 if there are no slots); status `draft` by default; validated -> `201 { post }` or `400 { error }` |
| `GET /api/posts/:id` | `{ post }` |
| `PATCH /api/posts/:id` | edit; once any network has started, only `{ "status": "paused" }` is accepted (else 409). Editing a post that hasn't started resets its state. |
| `POST /api/posts/:id/schedule` | draft or paused -> scheduled (409 if it hasn't started and its time is more than 60 minutes ago) |
| `POST /api/posts/:id/pause` | scheduled or publishing -> paused |
| `POST /api/posts/:id/retry` | failed -> scheduled; body `{ "repost": true }` is optional (see above) |
| `DELETE /api/posts/:id` | only if nothing has started |
| `POST /api/run` | one publish pass now -> its result |
| `GET` / `PUT /api/settings` | `{ timezone, slots }` |
| `GET /api/tiktok/link` | `{ link }`: the connect link with a one-time state (24 h) |
| `POST /api/tiktok/code` | `{ code }` or `{ url }` (the pasted redirect address; its state is checked and used up) -> `{ connected, username }` |
| `GET /api/check` | `{ meta, tiktok }`: account names, ids, permissions and limits, never tokens |

Other routes: `GET /tiktok/callback?auth_code=&state=` finishes connecting (no UI token; the
one-time state must verify). `GET /media/<file>` serves a file from `MEDIA_DIR` (names
`[A-Za-z0-9._-]`, jpg/jpeg/png/mp4/mov only, with Range support). `GET /` serves the UI.

Validation on create and edit: known networks, media present, a reel is exactly one video, a
post is 1 to 10 images, Instagram caption at most 2200 characters, TikTok photos JPEG only, a
cover only for reels and only JPEG, and TikTok labels as booleans with a known privacy level.

## Security model

- **Local only for the UI and API.** The main listener binds `127.0.0.1` by default. The UI
  token is written into the page, and `/api` answers, only for a direct connection from a
  loopback address with a loopback `Host` and none of `X-Forwarded-For`, `Forwarded`,
  `X-Real-IP`, `CF-Connecting-IP`, `X-Forwarded-Host`. A proxy on the same machine connects
  from loopback too, so any forwarding header disqualifies a request. Anything else gets a
  page without the token and `403` from `/api`. Remote use means an SSH tunnel to `127.0.0.1`.
- **The public listener.** With `PUBLIC_PORT` set, a second listener serves only `/media/` and
  `/tiktok/callback`. That is the only port to expose through a tunnel or proxy.
- **Every `/api` request** must carry `x-ui-token`, compared in constant time. The token is
  `UI_TOKEN`, or an HMAC of `APP_SECRET`.
- **Host and Origin.** The main listener accepts only `127.0.0.1:<port>`, `localhost:<port>`,
  `[::1]:<port>` and `ALLOWED_HOSTS` as `Host` (a guard against DNS rebinding). It refuses a
  cross-site `Origin` (including `null`) on anything but GET and HEAD.
- **Limits and headers.** Bodies are capped at 1 MB. Responses carry
  `Content-Security-Policy: default-src 'self'; img-src 'self' https: data:; media-src 'self' https:; frame-ancestors 'none'`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`.
  The index page is `no-store`.
- **Files.** Static files come only from `public/`, media only from `MEDIA_DIR` with the safe
  name pattern. Dot files and path traversal are refused.
- **Tokens at rest.** `tokens.json` is sealed with AES-GCM. The app refuses to start without
  `APP_SECRET`.
- **OAuth state.** The TikTok connect link carries a signed state with a random nonce. The
  nonce is stored, works once, and expires after 24 hours.
- **Meta token in transit.** The Graph token is sent in the `Authorization` header, never in a
  URL or body. Rupload uses its `OAuth` header.

## CLI

`social-autopost start` (server, scheduler, and the public listener if `PUBLIC_PORT` is set),
`list [--all]`, `add <post.json>` or `add --title --at --networks --media --caption [--format]
[--cover] [--schedule]`, `schedule <id>`, `pause <id>`, `retry <id> [--repost]`, `delete <id>`,
`run`, `check`, `tiktok-link`, `tiktok-code <code-or-url>`, `tiktok-verify [--prefix]`,
`slots [--set 08:30,13:00,18:30] [--timezone Area/City]`. `--json` gives machine-readable
output. The CLI works directly on the data folder, so the server doesn't need to be running.

`tiktok-verify` adds the host of `PUBLIC_MEDIA_BASE_URL` (or, with `--prefix`, its URL prefix)
as a TikTok property, asks TikTok to verify it, and prints the DNS TXT record or file TikTok
wants until it is verified.

## Not included

Analytics, comment replies, approval workflows and multiple accounts. One Facebook Page, one
Instagram account and one TikTok account per install. Run a second copy with its own `.env`
and `DATA_DIR` for another set.
