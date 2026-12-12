<p align="center">
  <img width="140" src="https://raw.githubusercontent.com/rtunazzz/seatgoblin/main/assets/icon.svg" alt="SeatGoblin icon">
</p>

<h1 align="center">SeatGoblin</h1>

<p align="center">
  SeatGoblin is a <strong>restaurant availability monitor and sniper</strong> for TableCheck, Tabelog, Pocket Concierge, Hot Pepper, Resy, Dish Cult, and RestaurantWeek, plus Nesnězeno discounted-offer alerts.
  <br>
  Any mix of platforms in one process, date and time windows, party-size ranges, filters, burst polling, dedupe, and optional HTTP checkout on TableCheck, Pocket Concierge, and Resy.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2ea44f"></a>
  <img alt="Bun 1.4.1+" src="https://img.shields.io/badge/bun-1.4.1%2B-f9f1e1?logo=bun&logoColor=black">
  <img alt="No account to watch" src="https://img.shields.io/badge/account-not%20required-5865f2">
  <img alt="Notifications: Discord" src="https://img.shields.io/badge/notifications-Discord-5865f2?logo=discord&logoColor=white">
</p>

<p align="center">
  <img width="100%" src="https://raw.githubusercontent.com/rtunazzz/seatgoblin/main/assets/social.png" alt="SeatGoblin — restaurant availability, watched">
</p>

## What it does

SeatGoblin watches seven booking platforms and posts a Discord alert the moment a seat opens. It also watches Nesnězeno for new/restocked discounted offers. A monitor tells you when something opens, a bot acts on supported reservations, and a sniper acts within seconds of a release — checkout stays off unless you enable it.

- **Watches many shops and platforms from one process.** TableCheck, Tabelog, Pocket Concierge, Hot Pepper, Resy, Dish Cult, RestaurantWeek, or Nesnězeno per entry. Reservation providers use party sizes and date targets — exact dates, inclusive ranges, or a rolling window; the offer provider is dateless.
- **Filters what reaches you.** Exact dates, inclusive ranges, or a rolling window with weekday filters, narrowed by `after` / `before`; several party sizes at once, meal service, price ceiling, waitlist off, and a minimum-notice cutoff.
- **Burst-polls the release window.** Every 120 s by default, every 60 s from 08:55 to 09:15, with jitter, fair provider lanes, independent shop/provider backoff (max 15 min), and `Retry-After` support on explicit throttling.
- **Notifies once per opening, once per offer change.** Discord embeds with the appropriate provider link; `state.json` stops restarts from re-pinging, a slot that was confirmed gone alerts once more when it comes back, and a slot is remembered per platform, so the same restaurant id on two platforms is two alerts. The first complete offer scan is a silent baseline.
- **Reports degraded availability without hiding partial results.** Successful siblings still alert, one coalesced health digest follows persistent degradation, and a recovery notice follows a healthy round. Writing runs also publish a redacted `status.json` with per-shop/provider health and retry timestamps.
- **Runs on a schedule.** Sleeps outside `poll.from`–`poll.to`, exits at `stopAt`, and a state-file lock blocks a second writer (`--once --dry-run` excepted).
- **Read-only by default.** The optional checkout can hold and pay, but stays off until you enable it.

## Requirements

- [Bun](https://bun.sh) 1.4.1+ — no dependencies to install, no account, no API key for watching
- Linux for every run that writes state or notifies/books: the single-writer lock uses a Linux kernel abstract socket. Other platforms only support `--once --dry-run`; there is no lock-file fallback.
- A Discord webhook (Server Settings → Integrations → Webhooks)
- Optional: Playwright + Chromium, only when a card triggers 3-D Secure. The package declares it as an optional peer and never installs it; the [checkout requirements](docs/auto-checkout.md#requirements) have the command.

## Install

SeatGoblin is two commands with no dependencies of their own. Config and state live in the directory you run it from, never inside the install, so a checkout and an installed package share one workflow: a directory holding `config.json`, `state.json`, the logs, and any session files.

| Installed | Checkout | Does |
|---|---|---|
| `seatgoblin` | `bun src/watch.mjs` | the watcher (and auto-checkout, when enabled) |
| `seatgoblin-cli book` | `bun src/book.mjs` | one checkout attempt |
| `seatgoblin-cli login` | `bun tools/login.mjs` | save or remove a provider session |
| `seatgoblin-cli ops` | `bun tools/ops.mjs` | read-only JSON operations for scripts and agents ([docs/cli.md](docs/cli.md)) |
| `seatgoblin-cli discover` | `bun tools/discover.mjs` | probe a TableCheck storefront |

From a checkout, run the `bun` forms from the repository root. The package is not on a registry yet, so to install the commands, pack the checkout and install the tarball. **Do not install a configured checkout by directory: Bun copies the whole directory, including ignored secrets, sessions, state, and logs.**

```bash
mkdir -p ~/.cache/seatgoblin
bun pm pack --destination ~/.cache/seatgoblin
bun add -g ~/.cache/seatgoblin/seatgoblin-0.1.0.tgz
seatgoblin-cli ops providers list
```

Every installed command takes the same flags as its checkout form, reads `config.json` from the working directory unless given `--config`, and keeps its state, log, lock file, and session files beside that config. `seatgoblin-cli --help` lists the subcommands; `seatgoblin-cli <command> --help` gives each one's options.

## Quick start

```bash
git clone https://github.com/rtunazzz/seatgoblin.git && cd seatgoblin
cp config.example.json config.json
$EDITOR config.json         # platform, shop, dates, party size, windows
export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
bun src/watch.mjs
```

`provider` picks the platform — `tablecheck` (default), `tabelog`, `pocketconcierge`, `hotpepper`, `resy`, `dishcult`, `restaurantweek`, or `nesnezeno`. Each page under `docs/providers/` lists that provider's fields; the rest of the config is shared where it applies.

Run one check without notifying or booking:

```bash
bun src/watch.mjs --once --dry-run
```

Run the tests:

```bash
bun test
```

Keep it running:

```bash
nohup bun src/watch.mjs >> watcher.out 2>&1 & echo $!
```

For a run you care about, use systemd instead: `deploy/seatgoblin.service` restarts the watcher after a crash or reboot and reads `.env` for the webhook. It stays stopped after a confirmed paid booking, `stopAt`, or an intentional `SIGINT`/`SIGTERM` exit. Copy it to `~/.config/systemd/user/`, fix `WorkingDirectory` and `ExecStart` for where the watcher runs from (the unit's comments show both forms), then `systemctl --user enable --now seatgoblin`. Nothing else reads `.env`: Bun's automatic `.env` loading is off in the installed commands and for commands run from the checkout root (`bunfig.toml` only applies there), so export variables yourself for a manual run. Bun loads `.env` from the current directory, so `bun <path>/src/book.mjs` run from another directory needs `--no-env-file`. The bins' `env -S` shebang needs GNU coreutils 8.30+ or BSD `env` (not BusyBox).

## Example workflows

A workflow is just a combination of shops, date targets, polling, and how you act on a match. You can mix these examples in one `shops[]` array. Reservation alerts always support manual booking through their Discord link; auto-checkout is a separate opt-in for supported providers.

### Catch a cancellation for a fixed date

Use an exact date and a narrow time window when you know where and when you want to eat. Leave the watcher running: when a matching table appears, follow the alert link promptly or let an explicitly enabled booking adapter handle it.

```json
{
  "shop": "https://www.tablecheck.com/en/shops/your-shop/reserve",
  "partySize": 2,
  "targets": [{ "date": "2027-01-15", "after": "18:00", "before": "21:00" }]
}
```

The same pattern works on monitor-only platforms, except that you always finish on the provider's site. For RestaurantWeek, an account or paid **Advance Booking** voucher does not reserve a restaurant, date, or time: the voucher supplies a payment code and 24-hour early access, and you still select the actual table when bookings open. Monitoring can catch that exact table or a newly appearing one later; if you already booked what you wanted, there is nothing more to watch for that meal.

### Poll a known release window

When a restaurant releases tables at a known time, combine an exact target with a `poll.burst` that brackets the release. Normal polling covers cancellations outside that window; the burst checks more frequently when speed matters. The [configuration reference](#config) shows the burst fields, and each provider's minimum polling interval still applies.

Keep this alert-only when you want to choose manually. For a competitive release where any matching table is acceptable, see the auto-checkout workflow below.

### Keep a rolling search for flexible plans

Use a rolling target when the restaurant matters more than the exact day. This watches Fridays and Saturdays for the next 30 days, for either one or two people, without editing the config as dates pass:

```json
{
  "shop": "https://www.tablecheck.com/en/shops/your-shop/reserve",
  "partySize": [1, 2],
  "targets": [{ "days": 30, "weekdays": ["fri", "sat"], "after": "18:00" }]
}
```

At each shop's local midnight the window advances automatically. Add more shops to run the same search across restaurants or platforms; an exact-date entry placed before the rolling rule can override it for a special occasion.

### Book a matching table automatically

Use this only when your filters describe something you are genuinely willing to book: the watcher selects the first bookable match rather than waiting for you to tap a link. It is useful for short-lived releases and cancellations, but the supported providers, sessions, cards, holds, and payment behavior matter.

Read [Auto-checkout](#auto-checkout-optional) and [its watcher-safety notes](docs/auto-checkout.md#watcher-integration) before enabling it. Checkout stays off by default, and monitor-only providers never enter this path.

### Catch discounted food near home or work

Nesnězeno is a different inventory workflow: watch discounted offers around coordinates you can collect from instead of watching restaurant tables. Use a small radius and an optional CZK price ceiling to limit noise:

```json
{
  "provider": "nesnezeno",
  "shop": "50.0755,14.4378",
  "name": "Near home",
  "radius": 3,
  "targets": [],
  "filter": { "maxPrice": 100 }
}
```

The first complete non-dry-run scan establishes a **silent baseline**, so a quiet first run is expected. Later new offers and stock increases alert; the same product on a new pickup day or in a new pickup window counts as new. Decreases and sellouts stay silent. The Discord alert includes the vendor, stock, prices, pickup window, and offer link. Open the link and buy the offer yourself—SeatGoblin never claims or redeems it, and an alert does not guarantee stock remains.

There is currently no favorite-vendor or food-category filter, so separate small home/work areas are more useful than one broad area. See the [Nesnězeno provider notes](docs/providers/nesnezeno.md) for coordinates, pricing, and polling details.

## Config

`config.json` is one global block plus a `shops` array. Values in a shop override the global ones. Reservation shops require dated `targets`; Nesnězeno uses `targets: []` (or omit it) because offers carry their own pickup dates and windows.

```json
{
  "locale": "en",
  "timezone": "Asia/Tokyo",
  "partySize": 2,
  "stopAt": "2026-12-10T12:00:00+09:00",
  "poll": {
    "from": "08:00",
    "to": "22:00",
    "seconds": 120,
    "jitter": 0.1,
    "burst": { "from": "08:55", "to": "09:15", "seconds": 60 }
  },
  "notify": { "discordWebhookEnv": "DISCORD_WEBHOOK_URL" },
  "shops": [
    {
      "shop": "your-first-shop-slug",
      "name": "First Shop",
      "targets": [
        { "date": "2026-12-08" },
        { "date": "2026-12-09", "before": "16:00" },
        { "from": "2026-12-10", "to": "2026-12-12", "after": "11:00", "before": "13:00" }
      ]
    },
    {
      "shop": "your-second-shop-slug",
      "name": "Second Shop",
      "partySize": 1,
      "targets": [{ "days": 14, "weekdays": ["sat", "sun"] }]
    },
    {
      "provider": "tabelog",
      "shop": "https://tabelog.com/en/tokyo/A1301/A130101/13277198/",
      "name": "Sushi Banya Kai",
      "partySize": 1,
      "targets": [{ "date": "2026-12-20", "after": "11:00" }]
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `shops[].provider` | Optional: inferred from a shop URL, else `tablecheck`. One of `tablecheck`, `tabelog`, `pocketconcierge`, `hotpepper`, `resy`, `dishcult`, `restaurantweek`, `nesnezeno` |
| `shops[].shop` | Provider identity: reservation slug/URL/id, or Nesnězeno `latitude,longitude` (or storefront URL with coordinates) |
| `shops[].course` | Pocket Concierge course id (optional filter); Hot Pepper course id (required) |
| `shops[].times` | Hot Pepper arrival times, e.g. `["18:00", "18:30"]`. Optional: read from the shop page when omitted, narrowed by the target window |
| `shops[].name` | Display name in Discord; defaults to the provider identity |
| `shops[].radius` | Nesnězeno search radius in kilometres, default 10, maximum 300 |
| `shops[].locale` | `en`, `ja`, etc. |
| `shops[].timezone` | Shop timezone, used for date rollover and slot/pickup labels. Dish Cult, RestaurantWeek, and Nesnězeno shops default to `Europe/Prague`, and Pocket Concierge, Tabelog, and Hot Pepper shops to `Asia/Tokyo`; TableCheck and Resy take the global `timezone`, else `Asia/Tokyo` |
| `shops[].partySize` | Reservation adults to query, 1–20. One size, an array (`[1, 2]`), or a range (`{ "min": 1, "max": 3 }`) — each is watched separately; unused by Nesnězeno |
| `shops[].targets` | Dated targets for reservation providers; `[]` or omitted for Nesnězeno |
| `shops[].targets[].date` | One day, `YYYY-MM-DD` |
| `shops[].targets[].from` / `to` | An inclusive range of days, in place of `date`; at most 366 |
| `shops[].targets[].days` | A rolling window in place of `date`: today through N−1 days ahead by the shop's calendar |
| `shops[].targets[].weekdays` | For a range or window only: keep these days, `mon` to `sun` |
| `shops[].targets[].before` / `after` | Local `HH:MM` window; both optional |
| `stopAt` | ISO timestamp with offset; the watcher exits at or after it |
| `poll` | Day window, normal interval, burst interval, jitter fraction |
| `shops[].filter` | Optional `{ waitlist, meal, maxPrice, minNoticeHours }`, global or per shop |
| `booking` | Optional `{ "enabled": true, "pay": false, "courseId": null }`, global or per shop |

### Filtering

`filter` runs before anything is alerted or booked. A filter the provider cannot evaluate is a config error, not a silent no-op.

| Key | Drops | Providers |
|---|---|---|
| `waitlist` | waitlist seats when `false` (default `true`) | Pocket Concierge, Resy |
| `meal` | any service not listed, e.g. `"dinner"` or `["lunch", "dinner"]` | TableCheck, Pocket Concierge |
| `maxPrice` | courses above this price; Nesnězeno offers above this CZK major-unit price | Pocket Concierge, Nesnězeno |
| `minNoticeHours` | seats sooner than this, e.g. `24` | reservation providers |

```json
{
  "partySize": [1, 2],
  "filter": { "meal": "dinner", "waitlist": false, "minNoticeHours": 2, "maxPrice": 15000 }
}
```

Unsupported filters fail at startup: Nesnězeno supports only `maxPrice` among the meal, price, and notice filters. Check each provider page for meal and waitlist support.

Defaults are `timezone` `Asia/Tokyo`, a 08:00–22:00 window every 120 s ±10%, and a 08:55–09:15 burst every 60 s. Nesnězeno's `poll.seconds` must be at least 60 s, and no poll runs sooner than 60 s after the last one, burst and jitter included. Poll windows follow the global `timezone`, not per-shop ones. A shop's own `timezone` always wins; below that, Dish Cult, RestaurantWeek, and Nesnězeno shops use `Europe/Prague` and Pocket Concierge, Tabelog, and Hot Pepper shops `Asia/Tokyo` whatever the global `timezone` says, so set a shop's `timezone` only for a venue elsewhere — Dish Cult also operates in the UK, Ireland, Australia, and New Zealand. TableCheck and Resy use the global `timezone`. A config made only of Czech platforms polls on `Europe/Prague` unless `timezone` is set. Outside the window the watcher sleeps until the next `poll.from`; `stopAt` caps every sleep.

### Date targets

Each `targets[]` entry is one of three shapes, and any of them may carry an `after` / `before` window in the shop's local time.

| Shape | Watches |
|---|---|
| `{ "date": "2026-12-20" }` | That one day |
| `{ "from": "2026-12-20", "to": "2026-12-27" }` | Every day from `from` through `to`, both included. At most 366 days |
| `{ "days": 14 }` | Today and the following 13 days by the shop's calendar, read again at every check |

A range or a rolling window can add `"weekdays": ["sat", "sun"]` to keep only those days (`mon` to `sun`).

Entries may overlap. A date takes the window of the first entry that names it, so an exception goes above the rule it carves out of. This watches every evening for a month from 17:00, and Christmas Eve only until 16:00:

```json
"targets": [
  { "date": "2026-12-24", "before": "16:00" },
  { "days": 30, "after": "17:00" }
]
```

A date that has passed is not asked for again. A shop of exact dates and ranges is finished once its last date has, and the watcher exits when every shop is. A dateless shop is never finished, so one Nesnězeno area keeps the watch running. A shop with a rolling window never finishes: it moves on at the shop's midnight, and when its weekday filter leaves nothing for today it waits. A range or window is checked one date at a time, the same as if its dates were listed by hand.

Each check is one date for one party size, and a shop may make at most 366 per cycle, counted over all its entries together: days named by two entries count once, and passed days not at all. So two disjoint year-long ranges, or a 366-day window with two party sizes, are refused as a config error, for exact dates and ranges as much as for a rolling window. Shorten the window or drop party sizes. The count is taken when the config loads and again at every check.

Requests go out at most four at a time across every shop, with at most two per provider and fair shop ordering inside each provider lane. A slow provider therefore does not consume every worker; a large watch still takes a longer cycle instead of reaching the booking sites all at once. Ordinary failures back off only their shop, starting at 60 s and doubling to 15 min per unsuccessful shop round. Explicit rate limits and blocks back off that provider's whole lane, and a valid `Retry-After` is a hard minimum even when it exceeds 15 min. Other shops and providers keep polling, while deferred observations are counted separately rather than treated as empty.

## Notifications

Each alert's title is the restaurant and when (`Ginza X — Sun, Dec 20 · 19:30 · party of 2`), and its first line says what happened with a relative "in 8 days" stamp. A lone slot adds its service, details (course, seating, fees) and your matched window as fields; several new slots at one restaurant in one check become one alert that lists the times per date, linking each time that has its own booking page. Times are the shop's local time, named in the footer with the provider; the shop photo is the thumbnail. Every alert has a book button under the message.

Colours mean the same thing on every post: green a new table or offer, bright green a confirmed booking, yellow something uncertain (waitlist seat, unconfirmed checkout, failed check), orange something that needs you now (3-D Secure, sign-in, unknown payment outcome), red a failure, blue watcher status.

Nesnězeno embeds instead show live stock, the CZK price with its discount, and the pickup window with when it starts. They alert only for positive-stock new offer/day/window identities and stock increases; decreases, sellouts, and equal stock are silent state updates. They never claim table availability. Offer and slot batches keep their own buttons.

A slot you were alerted to stays quiet until it is confirmed gone: two complete empty answers for its provider, shop, date, and party at least 60 seconds apart. If that exact seating then comes back, its alert says **Available again** once (or, when merged with party sizes that are new, names the ones that came back); a positive before the second empty answer keeps the original alert, and a slot you were never alerted to comes back as new. Only a complete answer counts as empty: a failed, disabled, or malformed check, a partial or filtered answer (a TableCheck v2 hub, a Tabelog read missing a calendar, its Japanese fallback, or the session that fallback needs, a Pocket Concierge `course`, every Hot Pepper answer, a RestaurantWeek restaurant missing from the current edition), a slot your filters hold back, and a time outside the target window never make a slot gone. Each party size is tracked on its own. A reopened seating whose checkout was already attempted keeps its warning and never books again.

For Nesnězeno, the first fully successful scan saves a silent baseline; a failed scan never does. Dry runs never save baselines or observations. Removing an area from the config drops its saved observations on the next writing run, so adding it back starts with a new silent baseline.

On Tabelog the link goes straight to the checkout page for that date and time, with a note that signing in is required. Lifecycle embeds cover startup (which also says whether auto-checkout is on, and when the watcher stops), crashes, and the stop time. Availability failures instead produce one coalesced **Availability degraded** digest after two unsuccessful shop rounds (or provider throttle rounds), at most one new digest per 30 minutes; a later healthy round sends **Availability recovered**. Positive results from sibling targets and shops are still delivered. Crash alerts are unchanged.

### Operational status

Every writing check atomically replaces `status.json` beside the config. Its versioned, allowlisted JSON contains the latest planned/complete/partial/failed/disabled/deferred counts, per-shop and per-provider health, consecutive unsuccessful rounds, last-attempt/success timestamps, retry deadlines, and the next scheduled check. It never contains raw errors, response bodies, shop display names, URLs, booking tokens, cookies, config, or secrets. The file is written `0600` and gitignored.

Readers must treat a missing or malformed file, or one whose `freshUntil` has passed, as **unknown**, never healthy. `readStatus()` in `src/status.mjs` applies that rule for local consumers. `--once --dry-run` neither creates nor updates the file.

A confirmed booking gets its own embed: restaurant, date, time, party, reservation id when the provider returns one, price, card last four, course, the cancellation policy, and a link button to the reservation. Every other checkout notice (3-D Secure, payment failed, sign-in needed) is titled with the event and restaurant and starts with the seating it concerns. They are sent by `book.mjs`, so they only appear when a webhook is configured.

The webhook URL comes from the environment variable named by `notify.discordWebhookEnv`; [SECURITY.md](SECURITY.md) covers what is stored and what is not.

## CLI and environment

| Flag / env | Meaning |
|---|---|
| `--config <file>` | Config JSON (default `config.json` in the working directory) |
| `--once` | One check, then exit (no startup test); logs all six observation counts and never claims no matches after a failed, partial, disabled, or deferred observation; takes the state-file lock unless combined with `--dry-run` |
| `--dry-run` | Print slots, never notify, book, or write state/status |
| `--no-test` | Skip the startup lifecycle post |
| `--log <file>` | Log file name inside the config directory |
| `-h`, `--help` | Usage for `seatgoblin`, `seatgoblin-cli`, and each of its subcommands |
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error` |
| `DISCORD_WEBHOOK_URL` | Webhook URL; env name is configurable |
| `AUTO_BOOK=1` / `AUTO_PAY=1` | Enable the optional checkout module |
| `MOCK_CARD=1` | Use the mock PAN in the TableCheck booking module |
| `PC_EMAIL` / `PC_PASSWORD` | Pocket Concierge login for the login command |
| `RESY_EMAIL` / `RESY_PASSWORD` | Resy login for the login command |
| `RESY_API_KEY` | Override Resy's public client key if it rotates |
| `RESY_PAYMENT_METHOD_ID` | Saved Resy card id for bookings that carry a fee |

## Mixing platforms

Each entry in `shops[]` picks its own platform, so one process can watch all of them at once. Paste the URL you are looking at and the provider is inferred; set `provider` when the value is a bare id.

```json
{
  "shops": [
    { "shop": "https://www.tablecheck.com/en/shops/your-shop/reserve", "targets": [{ "date": "2026-12-20" }] },
    { "shop": "https://tabelog.com/en/tokyo/A1301/A130101/13277198/", "targets": [{ "date": "2026-12-20" }] },
    { "shop": "https://resy.com/venues/87134", "partySize": 2, "targets": [{ "date": "2026-12-20" }] }
  ]
}
```

## Provider notes

Endpoints, response shapes, and rate limits live under `docs/providers/`; this section is only what changes the config.

- **[TableCheck](docs/providers/tablecheck.md)** — the slug, legacy shop URL, or exact v2 landing URL. Public legacy and verified v2 hub availability, no login. V2 hub alerts are monitor-only, explicitly partial coverage, and do not support meal or course/menu selection.
- **[Tabelog](docs/providers/tabelog.md)** — the restaurant URL; the numeric id is derived from it. Reads the English booking calendar and its ~82-day window. Monitor-only: the alert links to the checkout page. A saved session is optional and is sent when present.
- **[Pocket Concierge](docs/providers/pocketconcierge.md)** — restaurant URL or numeric venue id, optional `course` filter. Instant and waitlist sessions are separate alerts.
- **[Hot Pepper](docs/providers/hotpepper.md)** — shop id and `course` id; arrival times are read from the shop page unless you pin `times`. The shop's day calendar is read first, so a closed or phone-only date costs no seat requests; every other date costs one request per arrival time.
- **[Resy](docs/providers/resy.md)** — venue URL or numeric id. In Tokyo, Resy is TableCheck inventory with no first-party slots; use the `tablecheck` provider there.
- **[Dish Cult](docs/providers/dishcult.md)** — restaurant URL or ResDiary microsite name; there is no venue directory to search. One request per date, anonymous. Monitor-only: the alert links to Dish Cult for that time and party and repeats the venue's fee and card warning.
- **[RestaurantWeek](docs/providers/restaurantweek.md)** — restaurant slug. Anonymous and seasonal: it watches the edition on sale and reports a slot only for a party size the festival lists. Monitor-only; vouchers are bought on the festival's site.
- **[Nesnězeno](docs/providers/nesnezeno.md)** — explicit `latitude,longitude` and optional kilometre radius. New and restocked CZK offers, including channel-only shops. Monitor-only; pickup windows are not bookable slots.

## Signing in

Watching needs no account. Booking does, and login is HTTP-only:

```bash
PC_EMAIL=you@example.com PC_PASSWORD=... bun tools/login.mjs --provider pocketconcierge
RESY_EMAIL=you@example.com RESY_PASSWORD=... bun tools/login.mjs --provider resy
bun tools/login.mjs --provider tabelog --cookies "name=value; name2=value2"
# installed: seatgoblin-cli login takes the same arguments
```

Pocket Concierge and Resy take credentials directly. Tabelog takes cookies: sign in in your browser, copy the site's `Cookie` request header, and pass it with `--cookies` (or `--cookie-file`). The other providers have nothing to sign in to, and the login command refuses them. Sessions are written to `<config dir>/<provider>.session.json` with mode `0600` and are gitignored; the file only holds cookies/tokens, never a password. For Tabelog the session is optional: watching works anonymously, and the watcher sends the saved cookie when the file exists and drops it for the run if Tabelog rejects it. `--logout` removes it. When booking needs a sign-in before anything is written, the alert tells you which login command to run.

Pocket Concierge signup is also HTTP: `--signup` creates the account, then `--confirm <token>` consumes the emailed confirmation token. Akamai occasionally challenges rapid account creation from one IP; the normal login flow is unaffected.

## Auto-checkout (optional)

`src/book.mjs` (`seatgoblin-cli book` when installed) books exactly one slot. It is off unless `booking.enabled` / `AUTO_BOOK=1` is set. [Watcher integration](docs/auto-checkout.md#watcher-integration) owns exit codes, attempt persistence, unknown paid outcomes, manual recovery, and shutdown behavior.

**Legacy TableCheck** creates a real hold and pays through the GMO gateway. A browser opens **only** for a 3-D Secure challenge. V2 hub slots never enter this checkout path.

**Pocket Concierge** books the matched seat with the default card on file and refuses waitlists.

**Resy** takes a short-lived `book_token` and confirms it; a fee-bearing venue needs `RESY_PAYMENT_METHOD_ID`.

Read [docs/auto-checkout.md](docs/auto-checkout.md) before enabling it. Without `--pay` the script stops after the hold or details step and tells you what it would book.

## Discovering a TableCheck shop

```bash
bun tools/discover.mjs --shop your-shop-slug --date 2026-12-08 --party 2
seatgoblin-cli discover --shop your-shop-slug --date 2026-12-08 --party 2   # installed
```

It probes the common storefront over HTTP: the reserve form and course list, timetable JSON, courses for that date, and script bundle names. When the timetable is disabled, it also verifies v2 shop metadata and prints normalized hub positives, partial-coverage diagnostics, and the working reservation link. Hub errors are reported without aborting the saved report. It saves the full report under `data/`. No browser is required.

## FAQ

**Can it snipe a TableCheck reservation?**
It can snipe released or cancelled slots by polling fast around the release window and, optionally, creating the hold and paying. 3-D Secure may require a human.

**Does it work with any TableCheck restaurant?**
It monitors the common legacy storefront and positively identified v2 hub shops. Auto-checkout remains legacy-only. Other availability or checkout APIs need an adapter; see [Limitations](#limitations).

**Do I need an account?**
No for watching. Auto-checkout needs a provider session for Pocket Concierge or Resy (see [Signing in](#signing-in)); TableCheck checkout takes customer details and a card directly. Tabelog, Hot Pepper, Dish Cult, RestaurantWeek, and Nesnězeno are monitor-only.

## Limitations

- Not an OpenTable, Tock, or SevenRooms bot yet.
- Resy's Tokyo catalogue is TableCheck inventory and returns no first-party slots; use the `tablecheck` provider there.
- Tabelog monitoring merges the English and Japanese date lists, because the English one can mark a date unbookable while the Japanese one still lists seats (2 of 81 dates on one shop; four others matched exactly). Times come from the English vacancy call, which is what anonymous clients are served. With a saved session the watcher also asks the Japanese vacancy call when the English one returns nothing. That path is throttled by IP rather than by login: from a datacenter address it answered 403 every time, while random Japanese residential addresses passed about half the time, with or without the saved cookies. When it did answer, it returned the same times as the English path on the dates compared. Dates beyond the ~82-day window read as unavailable.
- Tabelog and Hot Pepper booking are not automated yet; the alert links to the page and you sign in yourself.
- Dish Cult cannot tell a closed day from a full one: both return no slots. Its `filter.meal` and `filter.maxPrice` are rejected, and its slugs have to come from a Dish Cult URL.
- RestaurantWeek slot availability has only been checked against the closed season: a live sale opens on 3 February 2027, and party sizes, surcharges, and links are confirmed then.
- Nesnězeno reports discounted product stock and continuous pickup windows, not restaurant tables or bookable times. Its displayed prices exclude any provider service fee.
- Hot Pepper inventory is per course and arrival time, so a shop with no published course, or a time you did not list, cannot be watched.
- TableCheck v2 hub monitoring preserves normal and alternate off-grid positives, but the API does not establish exhaustive off-grid coverage. Every hub result is therefore marked partial; an empty hub result is not proof that no seat exists. Meal and course/menu selection, `booking_page_mode: both`, and v2 checkout are unsupported and produce a once-per-shop diagnostic. If legacy is disabled but metadata cannot be fetched or validated, the check fails and retries rather than reporting the shop as disabled or empty.
- Auto-checkout automates the common storefront and required checkbox questions. Shops with a different checkout flow, a non-GMO gateway, or required free-text/radio questions fail with a clear error instead of guessing.
- There is no guarantee a slot is still open when you tap the link.
- Booking and payment are best-effort: card declines, gateway changes, and 3-D Secure can stop them. The script never claims success without a confirmed result page.

## Contributing

A provider is one module under `src/` that exports plain data and functions, listed in `src/providers.mjs` (its header names every export the rest of the code reads), plus a page under `docs/providers/`. Run `bun test` before a PR. The hard rules — no browser for login, checkout off by default, no real cards in tests — are in [AGENTS.md](AGENTS.md); security reports go through [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).