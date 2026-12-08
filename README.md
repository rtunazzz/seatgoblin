<p align="center">
  <img width="140" src="assets/icon.svg" alt="SeatGoblin icon">
</p>

<h1 align="center">SeatGoblin</h1>

<p align="center">
  SeatGoblin is a <strong>TableCheck monitor, bot, and sniper</strong>: watch any <a href="https://www.tablecheck.com">TableCheck</a> restaurant for open seats, cancellations, and availability, and get a Discord alert the moment a reservation appears.
  <br>
  Multiple shops, date and time windows, party size, burst polling, dedupe, and an optional HTTP checkout with a 3-D Secure browser fallback.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2ea44f"></a>
  <img alt="Node.js 18+" src="https://img.shields.io/badge/node-18%2B-339933?logo=node.js&logoColor=white">
  <img alt="No login required" src="https://img.shields.io/badge/login-not%20required-5865f2">
  <img alt="Notifications: Discord" src="https://img.shields.io/badge/notifications-Discord-5865f2?logo=discord&logoColor=white">
</p>

<p align="center">
  <img width="100%" src="assets/social.png" alt="SeatGoblin — TableCheck availability, watched">
</p>

## What it does

- **Watch many restaurants at once.** Each shop in `config.shops` has its own party size, timezone, locale, and date targets, all polled in parallel.
- **Filter hard.** Match a date, an optional `after` / `before` time window, and a party size.
- **Burst on release.** Poll slowly all day, then every 60 s around the usual daily release window (08:55–09:15 by default).
- **Notify once.** New slots go to a Discord webhook as embeds; `state.json` stops restarts from re-pinging.
- **Be polite.** Jittered intervals, exponential backoff, and `Retry-After` support for 429s.
- **Stop itself.** `stopAt` ends the process at a timestamp; outside `poll.from`–`poll.to` it sleeps instead of polling overnight.
- **Stay read-only by default.** The optional checkout can hold and pay, but it is off until you explicitly enable it.

## Use cases

- **Catch a cancellation** at a restaurant that is otherwise fully booked.
- **Watch a hard-to-get seat** across several dates and time windows for a trip.
- **Snipe a release window** when a restaurant opens next month's tables at a fixed time.
- **Monitor multiple shops** from one process and get one Discord channel of alerts.
- **Book automatically** when a matching slot appears, with a human only for 3-D Secure.

## TableCheck monitor, bot, or sniper?

- A **TableCheck monitor** watches availability and tells you when something opens.
- A **TableCheck bot** can also act on the slot.
- A **TableCheck sniper** needs to act fast, usually around a daily or monthly release window.

SeatGoblin does all three. It is notify-only by default, burst-polls the release window, and can create a hold and pay when you enable checkout. If you only need a **TableCheck availability watcher**, leave booking off. It also works as a TableCheck availability checker, cancellation alert, reservation watcher, or auto-booking bot.

## Requirements

- Node.js 18+
- A Discord webhook (Server Settings → Integrations → Webhooks)
- Optional: Playwright + Chromium for 3-D Secure

No account, login, API key, or npm install is needed for watching — it runs on Node built-ins and calls the same public timetable JSON the booking page uses. Playwright is only needed when a card triggers 3-D Secure.

## Quick start

```bash
git clone https://github.com/rtunazzz/seatgoblin.git && cd seatgoblin
cp config.example.json config.json
$EDITOR config.json         # shop slugs, dates, party size, windows
export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
node src/watch.mjs --config config.json
```

Run one check without notifying or booking:

```bash
node src/watch.mjs --config config.json --once --dry-run
```

Run the tests:

```bash
node --test
```

Keep it running:

```bash
nohup node src/watch.mjs --config config.json >> watcher.out 2>&1 & echo $!
```

## Config

`config.json` is one global block plus a `shops` array. Values in a shop override the global ones; `targets` is required per shop, because every shop watches different dates.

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
        { "date": "2026-12-10", "after": "11:00", "before": "13:00" }
      ]
    },
    {
      "shop": "your-second-shop-slug",
      "name": "Second Shop",
      "partySize": 1,
      "targets": [{ "date": "2026-12-09" }]
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `shops[].shop` | Slug from `tablecheck.com/<locale>/shops/<slug>/reserve` |
| `shops[].name` | Display name in Discord; defaults to the slug |
| `shops[].locale` | `en`, `ja`, etc. |
| `shops[].timezone` | Shop timezone, used for date rollover and slot labels |
| `shops[].partySize` | Number of adults to query, 1–20 |
| `shops[].targets[].date` | `YYYY-MM-DD` |
| `shops[].targets[].before` / `after` | Local `HH:MM` window; both optional |
| `stopAt` | ISO timestamp with offset; the watcher exits at or after it |
| `poll` | Day window, normal interval, burst interval, jitter fraction |
| `booking` | Optional `{ "enabled": true, "pay": false, "courseId": null }`, global or per shop |

A single top-level `shop` / `targets` config is still accepted and normalized to one shop.

## Notifications

One Discord embed per new slot: shop name, date, time, party size, service, the matched window, and a booking link. Lifecycle embeds cover startup, fatal errors, and the stop time.

The webhook URL is read only from the environment variable named by `notify.discordWebhookEnv`. It is never logged or written to disk.

## CLI and environment

| Flag / env | Meaning |
|---|---|
| `--config <file>` | Config JSON (default `config.json`) |
| `--once` | One check, then exit (no startup test) |
| `--dry-run` | Print slots, never notify or book |
| `--no-test` | Skip the startup lifecycle post |
| `--log <file>` | Log file name inside the config directory |
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error` |
| `DISCORD_WEBHOOK_URL` | Webhook URL; env name is configurable |
| `AUTO_BOOK=1` / `AUTO_PAY=1` | Enable the optional checkout module |
| `MOCK_CARD=1` | Use the mock PAN in the booking module |

## TableCheck availability API

```
GET /<locale>/shops/<shop>/available/timetable
    ?reservation[start_date]=YYYY-MM-DD
    &reservation[num_people_adult]=N
```

Returns a window of dates:

```json
{ "data": { "slots": { "2026-12-08": {
  "1796695200": { "available": true, "seconds": 39600, "meal": "lunch" }
} } } }
```

`available: true` is bookable; `rr_available` is request-only and ignored. `num_people_adult` is required — without it the endpoint answers `{"status":"disabled"}`. Some shops return a rolling 7-day window; the watcher requests each target date separately so a shifted window cannot hide it.

## Scheduling

- Poll windows are in the global `timezone` (default `Asia/Tokyo`), not per shop.
- Default: 08:00–22:00, every 120 s ±10%.
- Burst: 08:55–09:15, every 60 s ±10%.
- Outside the window it sleeps until the next `poll.from`.
- 429 and request errors back off exponentially (max 15 min), honoring `Retry-After`.
- `stopAt` caps every sleep, so the process exits on time.
- One process handles all shops; a single-shop lock file prevents double runs.

## Auto-checkout (optional)

`src/book.mjs` creates a real ~5-minute hold and can pay with a card. It is off unless `booking.enabled` / `AUTO_BOOK=1` is set.

Checkout is HTTP first: it reads the reserve form, asks `/menu_items` which course matches the slot, creates the hold, tokenizes the card with the GMO flow reimplemented in `src/gmo.mjs`, and submits the review form. A browser is opened **only** when the gateway returns a 3-D Secure challenge; it uses the same session cookies and waits for a human. The review page is session-bound, so a Discord link alone cannot finish payment.

Read [docs/auto-checkout.md](docs/auto-checkout.md) before enabling it. The watcher spawns it with `--shop <slug>` and tries at most one booking per process, so one bad card cannot create a string of holds.

## Discovering a shop

```bash
node tools/discover.mjs --shop your-shop-slug --date 2026-12-08 --party 2
```

It probes the common storefront over HTTP: the reserve form and course list, the `available/timetable` JSON, the `menu_items` courses for that date, and the script bundle names. It prints a summary and saves the full report under `data/`. Use it for a new shop, another locale, or when a TableCheck change makes the default request fail. No browser is required.

## FAQ

**Is SeatGoblin a TableCheck bot?**
Yes. It watches TableCheck availability and posts to Discord; with checkout enabled it can also book.

**Can it snipe a TableCheck reservation?**
It can snipe released or cancelled slots by polling fast around the release window and, optionally, creating the hold and paying. 3-D Secure may require a human.

**Does it work with any TableCheck restaurant?**
It supports the common TableCheck storefront. Shops on a different availability or checkout API need an adapter; see [Limitations](#limitations).

**Do I need a TableCheck account?**
No for watching. Auto-checkout needs customer details and a card.

**Is this a replacement for TableCheck's notify-me feature?**
No. It polls public availability, supports multiple shops and time windows, and sends Discord alerts.

**How fast is it?**
Default is 120 s, with 60 s burst polling around 08:55–09:15 in the config timezone. Both are configurable.

## Write-up

- [How I built a TableCheck monitor and got a seat at a booked-out restaurant](https://rtunazzz.github.io/seatgoblin/blog/how-i-built-a-tablecheck-monitor/) — the story, the API, and the checkout wall.

## Limitations

- TableCheck only. It is not a Resy, OpenTable, Tock, or SevenRooms bot.
- Availability formats differ between TableCheck storefronts. The `available/timetable` client is the common one; some shops use a newer `availability_v5` API. If a shop returns disabled or unexpected JSON, add an adapter in `src/tablecheck.mjs`.
- Auto-checkout automates the common storefront and required checkbox questions. Shops with a different checkout flow, a non-GMO gateway, or required free-text/radio questions fail with a clear error instead of guessing.
- There is no guarantee a slot is still open when you tap the link.
- Booking and payment are best-effort: card declines, gateway changes, and 3-D Secure can stop them. The script never claims success without a confirmed result page.

## License

MIT. See [LICENSE](LICENSE).

If SeatGoblin saves you a refresh loop, star the repo — it helps other people find it.