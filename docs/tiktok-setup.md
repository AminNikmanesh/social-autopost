# TikTok setup

This gets you `TIKTOK_APP_ID`, `TIKTOK_APP_SECRET`, `TIKTOK_AUTH_URL` and (optionally)
`TIKTOK_REDIRECT_URI` for `.env`, then connects your TikTok account.

**TikTok changes its developer programs, forms and limits often.** The steps below describe
how it worked when this was written. If a screen looks different, follow TikTok's current docs
at https://business-api.tiktok.com/portal/docs.

## Which TikTok API

social-autopost uses the **TikTok API for Business** at https://business-api.tiktok.com/, and
its **Accounts API** (posting to a TikTok account you own or manage).

It does not use the Content Posting API on developers.tiktok.com. That one audits apps built
for other people to use, and unaudited apps can only post privately.

## 1. Register as a developer

1. Sign in at https://business-api.tiktok.com/ with a TikTok For Business account.
2. Register as a developer. TikTok asks about you and how you will use the API.

## 2. Apply for Accounts API access

1. In the developer portal, apply for access to the **Accounts API** (sometimes listed as
   TikTok Accounts or Business Accounts).
2. Describe the use plainly, for example: "Self-hosted tool that publishes our own scheduled
   videos and photos to our own TikTok account."
3. Wait for approval. This can take a few days.

## 3. Make an app

1. Create an app in the developer portal.
2. Add the **TikTok Accounts** scope group, with the scopes for publishing and reading basic
   account info (for example `video.publish`, `video.list` and `user.info.basic`; the exact
   names may differ).
3. Set the **redirect URI**. It must be an https address you control:
   - If your copy of social-autopost is reachable at a public https address (a tunnel or a
     reverse proxy), use `https://<that address>/tiktok/callback`. The app then finishes the
     connection by itself. Set `PUBLIC_PORT` in `.env` and point the tunnel at that port: it
     serves only `/media/` and `/tiktok/callback`.
     **Expose only the public port (or only `/media/` and `/tiktok/callback`) through a tunnel
     or proxy, never `/` or `/api`.**
   - Otherwise use any https page you control, for example `https://example.com/tiktok`.
     After you approve, TikTok sends you to that page with a code in the address. You copy
     the whole address and paste it into the app (step 5).
4. Save the app and wait for it to be approved, if TikTok asks for a review.

## 4. Fill in `.env`

From the app's page in the portal:

```
TIKTOK_APP_ID=<App ID>
TIKTOK_APP_SECRET=<Secret>
TIKTOK_AUTH_URL=<the app's account-holder authorization URL>
TIKTOK_REDIRECT_URI=<the redirect URI you set, if it is not already inside the URL above>
```

The authorization URL is the link the portal gives you for an account holder to authorize
the app. It starts with `https://`. Put the secret straight into `.env`; never paste it into
a chat or a command line.

Restart the app after changing `.env`.

## 5. Connect your account

In the web UI, open **Settings, TikTok**, and click **Open connect link**. Or run:

```sh
node bin/cli.js tiktok-link
```

1. Open the link while signed in to the TikTok account you want to post to, and approve.
2. If the redirect points at this app, you are done. If it points somewhere else, copy the
   full address of the page you land on and paste it into the "Redirect address or code" box,
   or run `node bin/cli.js tiktok-code "<the address>"`.

Notes:

- A connect link is valid for 24 hours and works once. Get a new one for each try.
- A connection lasts about a year. The UI shows when it ends. Connect again before then.
- TikTok gives a new refresh token every time the access token is refreshed. The app saves
  each new one (sealed in `data/`). If you restore an old copy of `data/`, connect again.

## 6. Verify your media domain or URL prefix

TikTok only downloads media from a domain or URL prefix you have proven you own. It also does
not follow redirects, so the address must serve the file directly.

1. Set `PUBLIC_MEDIA_BASE_URL` in `.env` to where your media files are public.
2. Run:

   ```sh
   node bin/cli.js tiktok-verify            # verify the domain
   node bin/cli.js tiktok-verify --prefix   # or verify only the URL prefix
   ```

3. It prints the record TikTok wants, usually a **DNS TXT record** for a domain (or a file to
   place under the prefix). Add it with your DNS or hosting provider.
4. Run `tiktok-verify` again after the record is live. DNS can take a while to update.

## Good to know

- **No custom cover.** TikTok does not take a cover image through this API. It uses the first
  frame of the video. Put the frame you want first in the video.
- **Photos must be JPEG.**
- **Daily caps.** The Accounts API limits posts per account and per app per day. The numbers
  depend on your app and change over time. Check them in the developer portal.
- **"In drafts."** If TikTok puts a post in the account's inbox or drafts instead of
  publishing it, the post is marked failed with that reason. Open the TikTok app to finish it.
- **No answer.** If TikTok gives no answer when a post is sent (a timeout, a server error or an
  unreadable reply), it is marked failed and is not sent again by itself, because it may
  already be live. Check the profile. Retry with
  `--repost` (or "Post again" in the UI) only if it is not there.

## Labels and who can see a post

TikTok asks you to label AI-generated and commercial content. Set the defaults in `.env`
(all `false` unless you change them):

```
TIKTOK_AI_GENERATED=false     # content made or substantially edited with AI
TIKTOK_BRAND_ORGANIC=false    # promotes your own brand, product or business
TIKTOK_BRANDED_CONTENT=false  # a paid partnership with another brand
TIKTOK_PRIVACY_LEVEL=PUBLIC_TO_EVERYONE   # photo posts: PUBLIC_TO_EVERYONE, MUTUAL_FOLLOW_FRIENDS, FOLLOWER_OF_CREATOR, SELF_ONLY
```

Each post can override them in the "TikTok labels" part of the post form, or in a post file
as `tiktok.aiGenerated`, `tiktok.brandOrganic`, `tiktok.brandedContent` and
`tiktok.privacyLevel`. The privacy level is sent for photo posts; videos use the account's
own setting.

## Check it

```sh
node bin/cli.js check
```

It shows whether TikTok is set up and connected, the username, and until when the
connection lasts. The TikTok pill in the web UI turns green.
