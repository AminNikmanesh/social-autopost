# Security policy

## Supported versions

| version | supported |
|---|---|
| 0.1.x | yes |

Fixes go into the latest release. Please update before you report.

## Report a problem privately

Please don't open a public issue, discussion or pull request for a security problem.

Use GitHub's private vulnerability reporting instead: open the repo's **Security** tab and
click **Report a vulnerability**, or go straight to
https://github.com/AminNikmanesh/social-autopost/security/advisories/new. Only the
maintainers can see the report.

Please include:

- what the problem is and what an attacker could do with it,
- the steps or a small test that shows it,
- the version or commit, your Node version and OS.

Leave out real tokens, ids and private links. Use made-up values. If you think a real token
leaked, revoke it first (see "If a token leaks" below).

We aim to answer within a week. We will tell you when a fix is ready and credit you in the
release notes, unless you'd rather not be named.

## What counts

- **Token or secret leaks:** a Meta or TikTok token, `APP_SECRET`, the UI token or an OAuth
  code ending up in a log, an error message, a post, an API answer, the UI, or an unsealed file.
- **UI or API exposure:** a way to reach the UI token or `/api` from anything other than a
  direct local connection, including through a proxy, a tunnel, the public listener, DNS
  rebinding or a cross-site request.
- **The public listener serving more than it should:** anything beyond `/media/` and
  `/tiktok/callback`, path traversal, or files outside `MEDIA_DIR`.
- **Double posting:** a way to make the app publish the same post twice, for example by
  losing an answer, racing two runs, or retrying.
- **OAuth problems:** a TikTok connect link or state that works twice, after it expires, or
  for someone else.
- Weak sealing of stored tokens.

## What does not count

- Problems that need someone who already controls your machine, your `.env` or your `data/`
  folder.
- Exposing the main port to the internet against the README's advice.
- Limits, outages or policy changes on the networks' own side.
- Missing hardening headers with no working attack.

## If a token leaks

Change `APP_SECRET`, connect TikTok again, and make a new Meta token. Revoke the old tokens
in the Meta and TikTok developer portals.
