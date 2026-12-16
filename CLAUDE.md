# SeatGoblin — project notes

SeatGoblin watches restaurant booking platforms and posts new tables (and Nesnězeno offers) to Discord, Telegram or ntfy, with optional checkout on some providers. User documentation is the Pages site in `docs/`.

## Commands

```bash
bun test --timeout 30000                 # unit tests (must pass; the default timeout flakes on a loaded box)
tools/site.sh                            # build the Pages site into .site/ (Docker Jekyll) and check internal links
tools/site.sh --serve                    # preview at http://localhost:4000/seatgoblin/
bun src/watch.mjs --config config.json --once --dry-run
bun src/book.mjs --config config.json --shop <slug> --date YYYY-MM-DD --epoch <unix> --pay --mock --no-notify
bun tools/discover.mjs --shop <slug> --date YYYY-MM-DD --party N
```

Use a scratch config under `~/.cache/` for live probes.

## Architecture notes

- `src/providers.mjs` is the provider registry; its header lists every export the rest of the code reads. A provider is one module plus one page in `docs/providers/`.
- `src/gate.mjs` decides what counts as a match and which slot may book; the money path is tested there without spawning a child.
- `src/watch.mjs` is only the CLI: flags, the polling loop and backoff, signals and exit. One watch list is a `createWatcher` instance (`src/watcher.mjs`) that holds all of its own state, so several can share a process; `src/poll.mjs` makes one cycle's requests for the jobs of any number of watchers, one request per identical ask, and defers a provider for its Retry-After.
- The watcher runs checkout as a child process (`src/book.mjs`) with the runtime it runs on. `src/claims.mjs` makes checkout one-at-a-time per config across every process: an exclusive-create `claims/checkout.json` that the watcher (or a manual `book --pay`) takes before checkout and settles by exit code; the watcher passes it to its child in `SEATGOBLIN_CHECKOUT_CLAIM`. `docs/auto-checkout.md` owns the rules. `state.json` keeps only alerts and observations, each save unions `seen` from disk, and a tried seating joins `seen` when it is claimed; a malformed file stops startup and fails every save on purpose, and the `attempted`/`unknown`/`pending` arrays of an older file are converted at load. Pending alerts are one file per seating in `claims/alerts/` (`src/alerts.mjs`), so no whole-file rewrite can lose one; whether one is an unknown payment is derived from the claim, never stored.
- A provider answer may carry `coverage: "partial"` or `"filtered"`. Only a complete answer can mark a seen slot gone (two absences ≥60 s apart, `src/state.mjs`) or forget an offer (`src/observations.mjs`).
- `src/commands.mjs` names commands as installed bins inside `node_modules`, and as `bun <path>` in a checkout.
- `deploy/seatgoblin.service` restarts only on failure; the clean exits listed in `docs/running.md` must stay stopped.

## Docs

- The site is Jekyll under `docs/`, built by GitHub Pages' own (older) Jekyll: keep Liquid conservative, and link with `relative_url` or `{{ site.baseurl }}`, never `../`.
- One fact, one place. Shared behaviour lives on `configuration.md`, `auto-checkout.md`, `cli.md` or `running.md`; provider-specific config, limits, checkout and endpoints live on that provider's page. README is a front door: install, quick start, links.
- A provider page carries front matter `layout: docs`, `kind: provider`, `label`, `checkout` (true/false) and `summary`. The providers index and the sidebar are generated from it, so adding a provider is one file; never list providers by hand elsewhere (blog posts excepted).
- Probe write-ups go in `docs/research/` with `kind: research`, `summary` and `probed`. Blog posts (`docs/blog/`, `kind: post`, `date`) are dated snapshots, never the canonical home of a fact.

## Hard rules

- Watching has no runtime dependencies. Playwright is dynamically imported only for 3-D Secure; never make it a required dependency.
- Bun is the runtime and the tooling: the bins keep the `#!/usr/bin/env -S bun --no-env-file` shebang, and the watcher starts checkout with the runtime it runs on. No `node`, `npm`, or build step.
- Nothing reads `.env` implicitly: it holds the live webhook, card, and `AUTO_BOOK`/`AUTO_PAY`, and only systemd's `EnvironmentFile` loads it. Keep `env = false` in `bunfig.toml` and `--no-env-file` in the shebangs, the checkout spawn, and the unit.
- Auto-checkout is off by default. Never enable it, use a real card, or submit a real payment while testing. Use `--mock` / `MOCK_CARD=1`.
- Tabelog and Hot Pepper are monitor-only. Never automate their sign-in or booking, never document their booking chain, and never commit a session file.
- Nesnězeno is monitor-only. Never activate, claim, or redeem an offer; the provider does not report tables.
- Dish Cult and RestaurantWeek are monitor-only: no booking adapter, no login, no voucher purchase. Never call the Dish Cult frontend API (Cloudflare-blocked) or request RestaurantWeek's `menusCount` or capacity counters.
- Hosted mode (`seatgoblin-cli host`, `docs/hosting.md`) is alert-only: no checkout, no provider sessions or logins, no cards. A friend's alerts go only to their own browsers through Apple's, Google's, Mozilla's or Microsoft's push service, their ntfy topic on the configured server, or a Discord webhook; every other notification host is refused.
- Login is HTTP-only. Never add a Playwright login capture; providers either take credentials or a pasted Cookie header.
- Session files hold cookies/tokens only, never passwords, and are written 0600. They stay out of git.
- Keep Tabelog's pacing floor and request budget as `docs/providers/tabelog.md` describes them.
- Keep the per-shop check cap and the global concurrency limit (`docs/configuration.md`, Date targets), enforced at load and at each check; per-shop pacing and backoff beyond that belong to #6.
- A link in a notification comes only from a provider's public builder (`shopUrl`, a slot or offer `url`, `reservationsUrl`); a checkout hold or result never supplies a URL to a message or a log, and only the `3ds` outcome carries one.
- Never log or commit full card numbers, webhook or ntfy URLs, Telegram bot tokens, session cookies, or `.env` files. The booking log only records the last four digits.
- Pocket Concierge booking uses the default card on file; never call addCard, setDefaultCard, or setup-intent. Refuse waitlist seats.
- Resy booking needs `x-resy-auth-token`; the client key is a public app identifier, not a credential.
- Never reintroduce a process lock: it is released on death, exactly when "we may have paid" must survive. Checkout exclusivity is the one checkout claim per config; only a definitely-unpaid exit deletes it, never a prune.
- Do not commit the local files `SECURITY.md` lists as gitignored.
- TableCheck's review URL is session-bound; a browser is required to finish 3-D Secure with the same cookies.
- Avoid leaving TableCheck holds behind during tests; `expireHold()` is best-effort.
- TableCheck checkout supports the common storefront and required checkbox questions. Do not guess at text/radio questions or non-GMO gateways; fail clearly and document the limitation.

## Testing

- Unit-test parsing, brand detection, payment classification, the GMO seal, and date target expansion (`test/`). The captured GMO request seal is a fixture and must keep matching.
- Live probes are manual and opt-in; never add live provider calls to `bun test`. `test/watch.test.mjs` runs the real watcher against a local hub that answers all three notification targets and a stub checkout child; `test/book.test.mjs` runs the checkout CLI against fake providers.
- A child process gets its fakes from a preload file (`--import <file>`, or `BUN_OPTIONS=--preload=<file>` for the processes it starts); Bun silently skips a `data:` URL there. `test/helpers/preload.mjs` writes one.
- Every suite that starts a child calls `guardSuite` (`guardCliSuite` for the ops suites) at its module's top level, so a skipped preload, a socket off the machine or another runtime leaves it with no test; `test/helpers/offline.mjs` owns the details. Children start on a clean env, so an operator's `BUN_OPTIONS` cannot reach them.
- `test/package.test.mjs` packs the package, installs the tarball against a loopback registry, and runs the installed bins; every bin run is gated on proving the offline preload holds.
- `AGENTS.md` is a symlink to this file.
