# SeatGoblin

SeatGoblin watches a [TableCheck](https://www.tablecheck.com) restaurant for open seats and posts new slots to a Discord webhook. Works with the common TableCheck storefront: set the shop slug, dates, party size, and time windows in a config file.

The default mode is read-only. An optional Playwright checkout module can hold a table and pay with a card, but it is **off by default** and documented in [docs/auto-checkout.md](docs/auto-checkout.md).

## What it does

- Polls the same `available/timetable` JSON the booking page uses; no login or browser needed.
- Filters by date, party size, and optional `before` / `after` time windows.
- Burst-polls around the daily release window (default 08:55–09:15) and backs off on errors/429s.
- Deduplicates slots in `state.json`, so a restart does not re-notify.
- Stops itself at a configured timestamp.
- No hardcoded restaurant: copy a config, change `shop`.

## Requirements

- Node.js 18+
- A Discord webhook (Server Settings → Integrations → Webhooks)
- Optional: Playwright + Chromium for the booking module

## Quick start

```bash
git clone https://github.com/rtunazzz/seatgoblin.git && cd seatgoblin
bun install

cp config.example.json config.json
$EDITOR config.json              # shop slug, dates, party size, windows

export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
node src/watch.mjs --config config.json
```

One check without notifying:

```bash
node src/watch.mjs --config config.json --once --dry-run
```

Run the tests:

```bash
node --test
```

Always-on:

```bash
nohup node src/watch.mjs --config config.json >> watcher.out 2>&1 & echo $!
```

## Config

```json
{
  "shop": "your-shop-slug",
  "locale": "en",
  "timezone": "Asia/Tokyo",
  "partySize": 1,
  "targets": [
    { "date": "2026-12-08" },
    { "date": "2026-12-09", "before": "16:00" },
    { "date": "2026-12-10", "after": "11:00", "before": "13:00" }
  ],
  "stopAt": "2026-12-10T12:00:00+09:00",
  "poll": {
    "from": "08:00",
    "to": "22:00",
    "seconds": 120,
    "jitter": 0.1,
    "burst": { "from": "08:55", "to": "09:15", "seconds": 60 }
  },
  "notify": { "discordWebhookEnv": "DISCORD_WEBHOOK_URL" }
}
```

| Field | Meaning |
|---|---|
| `shop` | Slug from `tablecheck.com/<locale>/shops/<slug>/reserve` |
| `locale` | `en`, `ja`, etc. |
| `timezone` | Shop timezone, used for polling windows and labels |
| `partySize` | Number of adults to query |
| `targets[].date` | `YYYY-MM-DD` |
| `targets[].before` / `after` | Local `HH:MM` window; both optional |
| `stopAt` | ISO timestamp with offset; the watcher exits at/after it |
| `poll` | Day window, normal interval, burst interval, jitter fraction |
| `booking` | Optional `{ "enabled": true, "pay": false, "courseId": null }` |

No config? The watcher has no built-in defaults for the shop; it errors clearly.

## Notifications

One Discord embed per new slot, with date, time, party size, and a booking link. Lifecycle embeds are sent at startup, on fatal errors, and at the stop time.

The webhook URL is read only from the environment variable named in `notify.discordWebhookEnv`; it is never logged or written to disk.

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
| `HEADED=1` | Show the booking browser |
| `MOCK_CARD=1` | Use the mock PAN in the booking module |

## How the availability endpoint works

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

`available: true` is bookable; `rr_available` is request-only and ignored. `num_people_adult` is required — without it the endpoint answers `{"status":"disabled"}`. Some shops return dates for a rolling 7-day window; the watcher requests each target date separately so a shifted window cannot hide it.

## Scheduling

- Default: 08:00–22:00 local, every 120 s ±10%.
- Burst: 08:55–09:15 local, every 60 s ±10%.
- Outside the window it sleeps until the next `poll.from`.
- 429 and request errors back off exponentially (max 15 min), honoring `Retry-After`.
- `stopAt` caps every sleep, so the process exits on time.

## Booking (optional)

The repo includes `src/book.mjs`, a Playwright script that creates the real ~5-minute hold and can pay with a card. It is not needed for watching and is off unless `booking.enabled` / `AUTO_BOOK=1` is set. A real booking requires a card and customer details; the review page is session-bound, so a phone link alone does not work. Read [docs/auto-checkout.md](docs/auto-checkout.md) before enabling it.

## Discovering a shop

```bash
bun add -d playwright && bunx playwright install chromium
node tools/discover.mjs --date 2026-12-08
```

It opens the reserve page in Chromium, picks the date/party size, captures the `available/timetable` XHR, and saves the response under `data/`. Use it when a new shop, a different locale, or a TableCheck change makes the default request fail.

## Limitations

- This is unofficial and not affiliated with TableCheck. Automated access/booking may violate a venue's or TableCheck's terms; use it for personal bookings and check the terms first.
- Availability formats differ between TableCheck storefronts. The `available/timetable` client is the common one; some shops use a newer `availability_v5` API. If a shop returns disabled or unexpected JSON, add an adapter in `src/tablecheck.mjs`.
- There is no guarantee a slot is still open when you tap the link.
- Booking/payment is best-effort: 3-D Secure, card declines, and gateway changes can stop it. It never claims success without a confirmed page.

## License

MIT. See [LICENSE](LICENSE).
