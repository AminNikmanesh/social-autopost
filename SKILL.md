---
name: social-autopost
description: Schedule and post reels, photos and carousels to Instagram, Facebook Pages and TikTok with the self-hosted social-autopost CLI. Use when the user wants to schedule or post a reel or photo to Instagram, Facebook or TikTok, see what is scheduled or what went out, pause or move a post, retry a failed post, set posting times, check the account connections, or connect a TikTok account.
---

# social-autopost

A self-hosted scheduler with a CLI. You drive it with `node bin/cli.js` from the repo folder.
The CLI works directly on the data folder, so the web server does not need to be running,
but posts only go out while `start` is running or when `run` is called.

## Install

1. Clone the repo into `~/.claude/skills/social-autopost`, or use an existing clone and work
   from that folder.
2. Run `npm test`. It needs Node.js 20+ and no installs.
3. The user copies `.env.example` to `.env` and fills it in themselves: `APP_SECRET`, the Meta
   token and ids, the TikTok app settings, and `PUBLIC_MEDIA_BASE_URL`. Point them to
   `docs/meta-setup.md` and `docs/tiktok-setup.md`. Do not ask them to paste any of these
   values into the chat.

## Commands

Run from the repo folder. Add `--json` when you need to read the result.

| task | command |
|---|---|
| what's planned | `node bin/cli.js list --json` (add `--all` for posts already out) |
| add a post from a file | `node bin/cli.js add post.json --json` |
| add a post from flags | `node bin/cli.js add --title "..." --networks instagram,facebook,tiktok --media file.mp4 --caption "..." [--at ISO] [--format reel\|post] [--cover cover.jpg] --json` |
| schedule a draft | `node bin/cli.js schedule <id> --json` |
| pause | `node bin/cli.js pause <id> --json` |
| retry a failed post | `node bin/cli.js retry <id> --json` (`--repost` only after the user checked, see rules) |
| delete (nothing started) | `node bin/cli.js delete <id> --json` |
| post what is due now | `node bin/cli.js run --json` |
| check connections | `node bin/cli.js check --json` |
| connect TikTok | `node bin/cli.js tiktok-link`, then `node bin/cli.js tiktok-code "<redirect URL>"` |
| verify media domain for TikTok | `node bin/cli.js tiktok-verify --json` |
| posting slots | `node bin/cli.js slots --json`, or `slots --set 08:30,13:00,18:30 [--timezone Area/City]` |
| web UI + scheduler | `npm start`, then http://127.0.0.1:8787 |

A post file follows `examples/posts.example.json`. Media is a public https URL or a file name
under `PUBLIC_MEDIA_BASE_URL`; with flags, several images are comma-separated in `--media`.
Without `--at`, a post takes the next free slot. New posts are drafts unless `--schedule` is
given or the file sets `"status": "scheduled"` (treat both as scheduling).

## Rules

- **Never print, echo, paste or ask for tokens or secrets.** Don't `cat .env`, don't put a token
  on a command line, and don't repeat one if it shows up in output. If a value must change, the
  user edits `.env` themselves.
- **Ask before anything that posts publicly.** That means `schedule`, `add --schedule`, `retry`,
  `run`, and `start` while posts are due. Before `schedule`, show the user the post (title,
  networks, format, media, captions) and its time in their timezone, and wait for a clear yes.
- **Run `check` before the first post** of a session and fix any warning (missing Page, missing
  permission, TikTok not connected, media domain not verified) before scheduling.
- **A failed post with an unanswered try must be checked first.** If a network's error says it
  got no answer (its state still has `publishing`), the post may be live. Ask the user to look
  on that network. Use `retry --repost` only if they confirm it is not there. A plain `retry`
  is fine for other errors.
- **TikTok labels are the user's call.** For a TikTok post, ask whether it is AI-generated,
  promotes their own brand, or is a paid partnership, and set `tiktok.aiGenerated`,
  `tiktok.brandOrganic`, `tiktok.brandedContent` in the post file (defaults come from
  `TIKTOK_AI_GENERATED`, `TIKTOK_BRAND_ORGANIC`, `TIKTOK_BRANDED_CONTENT`, all false).
- Never expose the main port through a tunnel or proxy; only the public listener
  (`PUBLIC_PORT`, `/media/` and `/tiktok/callback`) may be public.
- Posts more than 60 minutes late are never posted. If the time has passed, agree a new time
  with the user rather than forcing it.
- Report links from the result (`state.<network>.link`) after posting. Quote errors as they
  are; they never contain tokens.
- Keep media public: localhost addresses won't work, TikTok needs a verified domain or URL
  prefix and follows no redirects, Instagram images must be JPEG.
