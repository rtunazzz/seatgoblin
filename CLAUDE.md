# SeatGoblin — project notes

SeatGoblin watches TableCheck restaurant availability and posts new slots to Discord. User-facing setup, config, and behavior live in `README.md`; checkout findings live in `docs/auto-checkout.md`. Do not duplicate those here.

## Commands

```bash
bun test                                 # unit tests (must pass)
tools/site.sh                            # build the Pages site in docs/ (Docker Jekyll)
tools/site.sh --serve                    # preview at http://localhost:4000/seatgoblin/
bun src/watch.mjs --config config.json --once --dry-run
bun src/book.mjs --config config.json --shop <slug> --date YYYY-MM-DD --epoch <unix> --pay --mock --no-notify
bun tools/discover.mjs --shop <slug> --date YYYY-MM-DD --party N
```

Use a scratch config under `~/.cache/` for live probes. `--mock` implies the test PAN `4111111111111111` and test customer; it creates a real hold, tokenizes, then fails payment with no charge.

## Layout

- `src/watch.mjs` — polling loop, schedule, dedupe, notifications, booking spawn.
- `src/jobs.mjs` — one cycle's availability jobs: each shop's expanded dates × party sizes, or one job for a dateless shop.
- `src/lock.mjs` — one watcher per state file (abstract-socket lock plus pid file).
- `src/providers.mjs` — the provider map; each entry owns `parseShop`, `shopUrl`, `availability`, and optionally `booking`.
- `src/tablecheck.mjs` — TableCheck provider: legacy timetable, falling back to the v2 hub for a disabled shop.
- `src/tablecheck-client.mjs` — TableCheck shop parsing, storefront URLs, `fetchTimetable`/`openSlots`; the leaf the other TableCheck modules import.
- `src/tablecheck-hub.mjs` — TableCheck v2 hub: shop metadata and the availability calendar (monitor-only).
- `src/tablecheck-catalogue.mjs` — TableCheck read-only catalogue for `tools/ops.mjs`.
- `src/tablecheck-forms.mjs` — storefront HTML parsing: courses, questions, review form, error text. No requests.
- `src/html.mjs` — shared HTML reading for the page parsers: attributes, entities, visible text.
- `src/tabelog.mjs` — Tabelog provider: metadata and photo, re-exporting the client's availability and the catalogue's operations.
- `src/tabelog-client.mjs` — Tabelog calendar client: session cookies, 1.5 s request spacing, single-flight calendar; the leaf the other Tabelog modules import.
- `src/tabelog-catalogue.mjs` — Tabelog anonymous read-only catalogue for `tools/ops.mjs`: keyword suggestions, area/cuisine listings, restaurant page.
- `src/pocketconcierge.mjs` — Pocket Concierge provider: anonymous availability per venue and date.
- `src/pocketconcierge-client.mjs` — Pocket Concierge GraphQL client, sessions query and seat parsing; the leaf the other Pocket Concierge modules import.
- `src/pocketconcierge-booking.mjs` — Pocket Concierge login/signup, secret seats, and reservationCreate with the card on file.
- `src/pocketconcierge-catalogue.mjs` — Pocket Concierge anonymous catalogue reads for `tools/ops.mjs`.
- `src/hotpepper.mjs` — Hot Pepper day-calendar prefilter, then course-calendar seat checks (one request per arrival time on a date the calendar leaves open).
- `src/resy.mjs` — Resy `/4/find`, `/3/details`, `/3/book`; venue slug resolution via `venuesearch/search`.
- `src/dishcult.mjs` — Dish Cult monitor over ResDiary's widget API: `Setup` cached per shop, one `AvailabilitySearch` per date.
- `src/restaurantweek.mjs` — RestaurantWeek monitor: current edition, the restaurant's catalog row, then `slots` for a date.
- `src/nesnezeno.mjs` — dateless offer stock scans; `src/observations.mjs` owns the silent baseline and new/restock change semantics.
- `src/http.mjs` — shared request helpers: user agent, `readJson`, 429/Retry-After errors, pacer, `memoAsync`.
- `src/auth.mjs` — 0600 session files (`*.session.json`) and cookie helpers.
- `src/gate.mjs` — what counts as a slot match, the shop filters, and which slot may book (tested in `test/gate.test.mjs`).
- `src/schedule.mjs` — the poll delay: day window, burst, jitter, and the provider pacing floor.
- `src/embeds.mjs` — the slot, offer, and booking embeds, provider labels, and link buttons.
- `src/notify.mjs` — Discord webhook sender: batches embeds within message limits, `COLORS`.
- `src/shopimage.mjs` — per-shop photo for thumbnails, cached per process, 4 s timeout, null on failure.
- `src/state.mjs` — announced and attempted slot keys, slot observations (available → missing → gone → reopened), offer observation values, safe pending checkout alerts, and the unknown paid-attempt ledger; a malformed file stops startup.
- `src/targets.mjs` — the date target selectors (exact, range, rolling) and their expansion into the concrete `{ date, after, before }` a provider is asked for.
- `src/time.mjs` — timezone-aware date/clock helpers with cached formatters.
- `src/log.mjs` — JSON-lines logger to stdout and an optional file.
- `src/maplimit.mjs` — `allSettled` with a cap on how many run at once.
- `src/cli.mjs` — shared CLI start-up: flags/`--help`, config load, `pickShop` (by provider and id).
- `src/checkout.mjs` — HTTP hold → review → GMO token → payment; 3-D Secure detection.
- `src/gmo.mjs` — GMO/mul-pay tokenizer (AES-128-CBC, RSA-PKCS1, SHA-1 seal).
- `src/book.mjs` — provider-dispatched checkout CLI; opens Playwright only for TableCheck 3-D Secure.
- `src/config.mjs` — `shops[]` config normalization and validation.
- `src/commands.mjs` — the command names hints and usage lines print: bin and subcommand inside an installed package, `bun <path>` in a checkout.
- `package.json` — a bin-only package: `seatgoblin` (the watcher) and `seatgoblin-cli` (`tools/cli.mjs`), a `files` allowlist, and Playwright as an optional peer; no `main`, `exports`, build step, or required dependency.
- `tools/cli.mjs` — `seatgoblin-cli`: runs `book`, `login`, `ops`, or `discover` as if its module had been started directly.
- `src/operations.mjs` / `src/operations-contract.mjs` — `tools/ops.mjs` routing to each provider's `operations`, and the shared JSON result/error contract.
- `tools/login.mjs` — HTTP login (`pocketconcierge`, `resy`) or pasted cookies (`tabelog`). No browser.
- `tools/discover.mjs` — HTTP storefront probe; no browser.
- `tools/ops.mjs` — read-only JSON operations CLI (`docs/cli.md`).
- `docs/providers/` — one page per platform (endpoint, quirks, checkout). README links here instead of repeating protocol detail.
- `SECURITY.md` — what is stored where, and the private reporting path.
- `deploy/seatgoblin.service` — systemd unit; `Restart=on-failure` is the crash backstop, with clean paid/deadline and handled-signal exits excluded. The process also posts an embed on uncaught errors.

## Hard rules

- Watching has no runtime dependencies. Playwright is dynamically imported only for 3-D Secure; never make it a required dependency.
- Bun is the runtime and the tooling: the bins keep the `#!/usr/bin/env -S bun --no-env-file` shebang, and the watcher starts checkout with the runtime it runs on. No `node`, `npm`, or build step.
- Nothing reads `.env` implicitly: it holds the live webhook, card, and `AUTO_BOOK`/`AUTO_PAY`, and only systemd's `EnvironmentFile` loads it. Keep `env = false` in `bunfig.toml` and `--no-env-file` in the shebangs, the checkout spawn, and the unit.
- Auto-checkout is off by default. Never enable it, use a real card, or submit a real payment while testing. Use `--mock` / `MOCK_CARD=1`.
- Tabelog and Hot Pepper are monitor-only. Never automate their sign-in or booking, and never commit a session file.
- Nesnězeno is monitor-only. Never activate, claim, or redeem an offer; the provider does not report tables.
- Login is HTTP-only. Never add a Playwright login capture; providers either take credentials or a pasted Cookie header.
- Session files hold cookies/tokens only, never passwords, and are written 0600. They stay out of git.
- A Tabelog shop forces `poll.seconds` and every computed poll delay to at least 120 s; keep it there. Process-start behavior belongs to `docs/providers/tabelog.md`. The calendar is one request per shop per cycle, the vacancy call one per bookable target date.
- A shop makes at most 366 checks per cycle (its expanded dates × party sizes), checked at load and at each check, and at most four availability checks run at once across all shops. Keep both; per-shop pacing and backoff beyond that belong to #6.
- Never log or commit full card numbers, webhook URLs, session cookies, or `.env` files. The booking log only records the last four digits.
- Protocol detail (endpoints, response shapes, pacing) lives in `docs/providers/` or `docs/auto-checkout.md`. README keeps config and behaviour only; do not restate the specs. It is the drift site.
- Pocket Concierge booking uses the default card on file; never call addCard, setDefaultCard, or setup-intent. Refuse waitlist seats.
- Resy booking needs `x-resy-auth-token`; the client key is an app identifier and may be overridden with `RESY_API_KEY`.
- Dish Cult and RestaurantWeek are monitor-only: no booking adapter, no login, no voucher purchase. Never call the Dish Cult frontend API (Cloudflare-blocked from Node) or request RestaurantWeek's `menusCount` or capacity counters.
- Do not commit `config.json`, `state.json`, `*.log`, `data/`, or `.env*` (`.env.example` is the template).
- The review URL is session-bound; a browser is required to finish 3-D Secure with the same cookies.
- A hold lasts ~5 minutes. `expireHold()` is best-effort; avoid leaving holds behind during tests.
- Real booking requires a card. Every verified Hikiniku course was `prepay_required`.
- The checkout is shop-specific: it supports the common storefront and required checkbox questions. Do not guess at text/radio questions or non-GMO gateways; fail clearly and document the limitation.

## Testing

- Unit-test parsing, brand detection, payment classification, the GMO seal, and date target expansion (`test/`). The captured GMO request seal is a fixture and must keep matching.
- Live probes are manual and opt-in; do not add live TableCheck calls to `bun test`. `test/watch.test.mjs` runs the real watcher against a local webhook and a stub checkout child; `test/book.test.mjs` runs the checkout CLI against fake providers. Nothing reaches a provider.
- A child process gets its fakes from a preload file (`--import <file>`, or `BUN_OPTIONS=--preload=<file>` for the processes it starts); Bun silently skips a `data:` URL there. `test/helpers/preload.mjs` writes one.
- `test/package.test.mjs` packs the package, installs the tarball against a loopback registry, and runs the installed bins; every bin run is gated on proving the offline preload holds.
- `AGENTS.md` is a symlink to this file.