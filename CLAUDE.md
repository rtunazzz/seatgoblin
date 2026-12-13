# SeatGoblin — project notes

SeatGoblin watches restaurant booking platforms and posts new tables (and Nesnězeno offers) to Discord, with optional checkout on some providers. User documentation is the Pages site in `docs/`; this file holds only what a contributor needs beyond it.

## Commands

```bash
bun test --timeout 30000                 # unit tests (must pass; the default timeout flakes on a loaded box)
tools/site.sh                            # build the Pages site into .site/ (Docker Jekyll) and check internal links
tools/site.sh --serve                    # preview at http://localhost:4000/seatgoblin/
bun src/watch.mjs --config config.json --once --dry-run
bun src/book.mjs --config config.json --shop <slug> --date YYYY-MM-DD --epoch <unix> --pay --mock --no-notify
bun tools/discover.mjs --shop <slug> --date YYYY-MM-DD --party N
```

Use a scratch config under `~/.cache/` for live probes. `--mock` implies the test PAN `4111111111111111` and test customer; it creates a real hold, tokenizes, then fails payment with no charge.

## Architecture notes

- `src/providers.mjs` is the provider registry; its header lists every export the rest of the code reads. A provider is one module plus one page in `docs/providers/`.
- `src/gate.mjs` decides what counts as a match and which slot may book; the money path is tested there without spawning a child.
- The watcher runs checkout as a child process (`src/book.mjs`) with the runtime it runs on, one attempt per process. `state.json` carries the attempted/unknown/pending ledger that makes that safe across restarts; a malformed file stops startup on purpose.
- A provider answer may carry `coverage: "partial"` or `"filtered"`. Only a complete answer can mark a seen slot gone (two absences ≥60 s apart, `src/state.mjs`).
- `src/commands.mjs` names commands as installed bins inside `node_modules`, and as `bun <path>` in a checkout.
- `deploy/seatgoblin.service`: `Restart=on-failure` is the crash backstop; clean exits (paid booking, stop time, dates exhausted, handled signals) stay stopped.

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
- Login is HTTP-only. Never add a Playwright login capture; providers either take credentials or a pasted Cookie header.
- Session files hold cookies/tokens only, never passwords, and are written 0600. They stay out of git.
- A Tabelog shop forces `poll.seconds` and every computed poll delay to at least 120 s; keep it there. Each cycle makes two calendar requests per Tabelog shop (English and Japanese) and one vacancy request per bookable target date and party size.
- A shop makes at most 366 checks per cycle (its expanded dates × party sizes), checked at load and at each check, and at most four availability checks run at once across all shops. Keep both; per-shop pacing and backoff beyond that belong to #6.
- Never log or commit full card numbers, webhook URLs, session cookies, or `.env` files. The booking log only records the last four digits.
- Pocket Concierge booking uses the default card on file; never call addCard, setDefaultCard, or setup-intent. Refuse waitlist seats.
- Resy booking needs `x-resy-auth-token`; the client key is an app identifier and may be overridden with `RESY_API_KEY`.
- Do not commit `config.json`, `state.json`, `*.log`, `data/`, or `.env*` (`.env.example` is the template).
- TableCheck's review URL is session-bound; a browser is required to finish 3-D Secure with the same cookies.
- A TableCheck hold lasts ~5 minutes. `expireHold()` is best-effort; avoid leaving holds behind during tests.
- TableCheck checkout supports the common storefront and required checkbox questions. Do not guess at text/radio questions or non-GMO gateways; fail clearly and document the limitation.

## Testing

- Unit-test parsing, brand detection, payment classification, the GMO seal, and date target expansion (`test/`). The captured GMO request seal is a fixture and must keep matching.
- Live probes are manual and opt-in; never add live provider calls to `bun test`. `test/watch.test.mjs` runs the real watcher against a local webhook and a stub checkout child; `test/book.test.mjs` runs the checkout CLI against fake providers.
- A child process gets its fakes from a preload file (`--import <file>`, or `BUN_OPTIONS=--preload=<file>` for the processes it starts); Bun silently skips a `data:` URL there. `test/helpers/preload.mjs` writes one.
- `test/package.test.mjs` packs the package, installs the tarball against a loopback registry, and runs the installed bins; every bin run is gated on proving the offline preload holds.
- `AGENTS.md` is a symlink to this file.
