# Meta setup (Instagram and Facebook)

This gets you three values for `.env`: `META_ACCESS_TOKEN`, `META_PAGE_ID` and `META_IG_ID`.
It takes about 20 minutes. Meta changes its screens often, so the names of buttons may differ
a little. The official guides are at https://developers.facebook.com/docs/.

## What you need first

- A **Facebook Page** you manage.
- An **Instagram professional account** (Business or Creator), linked to that Page. In the
  Instagram app: Settings, Account type and tools. Link the Page from the Page's settings
  under Linked accounts.
- A **Business portfolio** (formerly Business Manager) at https://business.facebook.com/ that
  owns or has access to the Page and the Instagram account.

## 1. Make a Meta developer app

1. Go to https://developers.facebook.com/apps/ and create an app.
2. Pick the **Business** app type (or the use case for managing Pages and Instagram content,
   if Meta asks for a use case instead).
3. Connect the app to your Business portfolio when asked.
4. Add the products **Facebook Login for Business** (or Pages API) and **Instagram Graph API**
   if they are not added already.

While the app is in development mode it can only post for people and assets that have a role
in the app or the business. That is enough for your own accounts.

## 2. Make a system user

A system user's token does not expire when you log out or change your password. This is the
most reliable way to run a scheduler.

1. Open https://business.facebook.com/settings/ and go to **Users, System users**.
2. Add a system user with the **Admin** role (or Employee, if you prefer least access).
3. Click **Assign assets** and give it:
   - your **Facebook Page**, with full control (or at least content and messaging rights),
   - your **Instagram account**, with full control (or content rights).
4. In **Apps** for the business, make sure your developer app is listed. Assign it to the
   system user too.

## 3. Make the token

1. On the system user, click **Generate new token**.
2. Pick your app.
3. Set the expiry to **Never**.
4. Tick these permissions:
   - `pages_manage_posts`
   - `pages_read_engagement`
   - `pages_show_list`
   - `instagram_basic`
   - `instagram_content_publish`
   - `business_management`
5. Generate it and copy it once.

**Put the token straight into `.env`** as `META_ACCESS_TOKEN=...`. Do not paste it into a chat,
an issue, a terminal command or a shell history. Anyone with it can post to your Page.

A Page access token from the Graph API Explorer also works for a quick test, but it can expire
and is tied to your personal login.

## 4. Find the Page id and the Instagram id

Save `.env`, then run:

```sh
node bin/cli.js check
```

It lists the Pages the token reaches, each with its id, name, and the linked Instagram
account's id and username. It also lists the permissions that were granted. Put the ids in
`.env`:

```
META_PAGE_ID=<the Page id>
META_IG_ID=<the Instagram account id>
```

Leave `META_PAGE_ID` empty if you only post to Instagram, or `META_IG_ID` empty if you only
post to Facebook. Run `check` again. It warns if the Page id is not one the token reaches.

## 5. Check it

- `node bin/cli.js check` shows no error or warning.
- The header pills in the web UI are green for Instagram and Facebook.
- Post a test draft to a time a few minutes ahead, schedule it, and watch it in the UI.

## Common problems

- **"(#10) Application does not have permission":** a permission is missing from the token.
  Make a new token with all six permissions.
- **"(#200) ... not authorized":** the system user is not assigned the Page or the Instagram
  account, or lacks content rights on it.
- **Instagram id is empty in `check`:** the Instagram account is not a professional account,
  or it is not linked to that Page.
- **Media errors on Instagram:** the media address is not public https, the image is not JPEG,
  or the video does not meet Instagram's reel specs.
- **Rate limits:** Instagram allows 100 API posts per account in 24 hours.

If `APP_SECRET` or the token ever leaks, delete the token on the system user and make a new one.
