# Changelog

All notable changes to this project are listed here, newest first. Versions follow semantic
versioning.

## Unreleased

- A fixed offset such as `UTC-7` or `UTC+5:30` is accepted as the time zone (in `.env`,
  `slots --timezone` and Settings). Use it when Node's built-in zone data is older than
  your region's clock rules, which made slots an hour off for part of the year.
- `start`, `slots` and the Settings page show the time the app believes it is, so a wrong
  hour is easy to spot. `GET /api/status` and `slots --json` carry it as `clock`.
- A CI workflow that runs the tests on Node 20, 22 and 24.
- Issue forms, a pull request template, `CONTRIBUTING.md` and `SECURITY.md`.
- When Node reports no time zone (seen on Windows), the app tries `TZ`, then a fixed zone
  from the clock's UTC offset, and says at start to set `TIMEZONE` in `.env`. Before, it
  fell back to UTC without a word.
- Photo posting to Instagram and a Facebook Page checked on real accounts.

## 0.1.0 - 2026-12-08

First release.

### Added

- Post reels, photos and carousels to Instagram, reels and photos to a Facebook Page, and
  videos and photos to TikTok, through each network's official API.
- One post can go to up to three networks, with one caption for all or a different caption
  per network. TikTok gets a shortened copy of the Instagram caption if you don't write one.
- Posting slots. A new post can take the next free slot.
- Careful about double posts: every step is saved before the next one starts, so a stopped
  run picks up where it left off. When a publish call gets no answer, the app looks for the
  post on the Facebook Page, or stops and asks you to check TikTok, instead of sending it again.
- Short network errors are tried again, up to 6 tries. A post is never posted more than 60
  minutes late, and fails if it is not done 6 hours after its time.
- TikTok labels for AI-generated content, own brand and paid partnership, and who can see a
  photo post, with defaults in `.env`.
- A local web UI with a week view, a list view, post details, a new post form and settings,
  plus a demo mode with sample data (`?demo=1`).
- A command line for every action, with `--json` output, that works without the server.
- Connection checks for Meta and TikTok, TikTok account connect, and TikTok media domain
  verification from the CLI.
- An optional public listener that serves only `/media/` and `/tiktok/callback`.
- Security: the UI and API answer only direct local connections and need a UI token; tokens
  are sealed with AES-GCM at rest and removed from error messages; one-time TikTok connect
  links.
- `SKILL.md`, so Claude Code can schedule and check posts through the CLI.
- Tests against local mock servers for the Meta and TikTok APIs. No runtime dependencies.

