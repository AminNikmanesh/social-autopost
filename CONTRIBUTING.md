# Contributing

Thanks for helping. Bug fixes, tests, docs and new networks are all welcome. For anything
bigger than a small fix, open an issue first so we can agree on the shape before you write it.

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before you change the publishing code. It
explains the data, the publishing steps and why each one is saved first.

## Run it locally

You need Node.js 20 or newer. There is nothing to install.

```sh
git clone https://github.com/AminNikmanesh/social-autopost.git
cd social-autopost
cp .env.example .env      # set APP_SECRET; network settings are optional
npm start                 # http://127.0.0.1:8787
```

To work on the UI without any accounts, serve `public/` with any static file server and open
`index.html?demo=1`. Demo mode uses sample data and posts nothing.

## Tests

```sh
npm test                  # node --test, every file in test/
node --test test/meta.test.js
```

The tests never call the real networks. `test/helpers.js` gives you what you need:

- `mockServer(handler)` starts a plain HTTP server on `127.0.0.1` at a random port. Your
  handler gets each request as `{ method, path, query, body, headers, raw }` and returns
  `{ status, json }`, `{ status, body, headers }`, or `'drop'` to close the socket with no
  answer (this is how the "maybe posted" cases are tested). Every request is also kept in
  `calls`, so a test can check exactly what was sent, and how many times.
- `testConfig(env)` builds a config from a plain object, without reading `.env`. Point a
  client at your mock with the test-only keys `META_GRAPH_URL`, `META_RUPLOAD_URL` or
  `TIKTOK_API_URL`. `PAUSE_MS` is set to 1 so polling is fast.
- `testStore(config)` makes a store in a fresh temp folder (`tempDir()`, cleaned up with
  `removeDir()`).
- `makePost(fields)` makes a stored post without API validation, so you can start from any
  state. `minutes(n)` gives a time `n` minutes from now.
- `noPause` and `quietLog` keep runs fast and quiet.

`node --test` loads every file in `test/` as a test file, so `helpers.js` must not do anything
when it is imported.

A good test for publishing code covers the happy path, a transient error that is retried, a
clear refusal, and a lost answer on the call that creates the post. The last one must never
lead to a second post.

## Code style

- Plain ES modules (`import`/`export`), Node built-ins only (`node:http`, `node:crypto`, ...).
- **No runtime dependencies and no build step.** If you think something needs a package, open
  an issue first.
- Small functions and plain names. Match the code around you.
- Comments explain why, not what: a network quirk, a limit, a reason a step is saved first.
- Errors are short sentences a user can act on. Never put a token, secret or OAuth code in an
  error, a log line, a post or an API answer. Pass messages through `scrub()` and `clip()`.
- The UI in `public/` is vanilla JS with no framework and no outside requests.
- Update the README, `SKILL.md` and `docs/` when behaviour, commands or settings change, and add
  a line to `CHANGELOG.md`.

## Adding a network

A network is a step function plus a few places that list the networks. Look at
`src/tiktok.js` and `tiktokStep` as the model.

1. **Client and step function** in `src/<network>.js`. The step function takes the post and
   the network's saved state, moves it forward, and calls `save()` with every id the network
   returns **before** the next call. Treat a timeout, a 5xx or an unreadable answer on the
   call that publishes as "maybe posted": record it, stop, and ask the user to check. Never
   send it again on your own.
2. **Errors.** Throw an error class of your own, like `MetaError` and `TikTokError`, with
   `transient: true` for short problems (rate limits, timeouts, 5xx) so the publisher tries
   again on the next run, and `false` for clear refusals.
3. **Register it.** Add it to `NETWORKS` and `NETWORK_NAMES` in `src/util.js`. In
   `src/publisher.js`, dispatch to its step function and add its error class to the known
   errors.
4. **Config.** Read its settings in `src/config.js`, add any secrets to `secretsOf()` so they
   are scrubbed, and add every key with a comment to `.env.example`.
5. **Validation.** Caption limits and media rules go in `src/posts.js`.
6. **Server, CLI and UI.** Status and `check` in `src/server.js` and `bin/cli.js`, the header
   pill and post form in `public/app.js`, and sample data in `public/demo.js`.
7. **Tests.** A `test/<network>.test.js` against a mock server, with the cases listed above.
8. **Docs.** A `docs/<network>-setup.md`, plus the README, `SKILL.md` and
   `docs/ARCHITECTURE.md` (its network state table and publishing section).

Use only the network's official API.

## Never commit secrets

- Never commit `.env`, `data/`, media files, tokens, account or Page ids, or private links. The
  `.gitignore` covers `.env` and `data/`. Check `git status` before every commit anyway.
- Test fixtures use made-up values and `example.com` addresses.
- Screenshots must come from demo mode (`?demo=1`), not a real account.

## Security issues

Don't open a public issue for a security problem. Follow [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your work is released under the [MIT License](LICENSE).
