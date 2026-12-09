<p align="center">
  <img width="140" src="assets/icon.svg" alt="SeatGoblin icon">
</p>

<h1 align="center">SeatGoblin</h1>

<p align="center">
  SeatGoblin is a <strong>TableCheck, Tabelog, Pocket Concierge, Hot Pepper, and Resy monitor and sniper</strong>: watch restaurants for open seats, cancellations, and availability, and get a Discord alert the moment a reservation appears.
  <br>
  Multiple shops, date and time windows, party size, burst polling, dedupe, and optional HTTP checkout for TableCheck, Pocket Concierge, and Resy.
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

- **Watches many shops from one process.** TableCheck or Tabelog, each shop with its own party size, timezone, and date targets.
- **Filters by date, time window, and party size.** Targets take an optional `after` / `before` in local time.
- **Burst-polls the release window.** Every 120 s by default, every 60 s from 08:55 to 09:15, with jitter, exponential backoff (max 15 min), and `Retry-After` support on 429s.
- **Notifies once per slot.** Discord embeds with a booking link; `state.json` stops restarts from re-pinging.
- **Runs on a schedule.** Sleeps outside `poll.from`–`poll.to`, exits at `stopAt`, and a pid file blocks a second run against the same config.
- **Read-only by default.** The optional checkout can hold and pay, but stays off until you enable it.

## TableCheck monitor, bot, or sniper?

A **TableCheck monitor** watches availability and tells you when something opens. A **TableCheck bot** can act on it. A **TableCheck sniper** acts within seconds of a release.

SeatGoblin does all three: notify-only by default, burst polling around the release window, and an optional hold-and-pay step. It also works as a plain **TableCheck watcher** or availability checker for cancellations if you leave checkout off.

On **Tabelog** it is a monitor and watcher: same alerts, same burst polling, but the booking is yours to finish on Tabelog.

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
| `shops[].provider` | `tablecheck` (default), `tabelog`, `pocketconcierge`, `hotpepper`, or `resy` |
| `shops[].shop` | TableCheck slug, Tabelog restaurant URL, Pocket Concierge URL/id, Hot Pepper shop id, or Resy venue URL/id |
| `shops[].course` | Pocket Concierge course id (optional filter); Hot Pepper course id (required) |
| `shops[].times` | Hot Pepper arrival times to watch, e.g. `["18:00", "18:30"]` (required) |
| `shops[].name` | Display name in Discord; defaults to the slug |
| `shops[].locale` | `en`, `ja`, etc. |
| `shops[].timezone` | Shop timezone, used for date rollover and slot labels |
| `shops[].partySize` | Number of adults to query, 1–20 |
| `shops[].targets[].date` | `YYYY-MM-DD` |
| `shops[].targets[].before` / `after` | Local `HH:MM` window; both optional |
| `stopAt` | ISO timestamp with offset; the watcher exits at or after it |
| `poll` | Day window, normal interval, burst interval, jitter fraction |
| `booking` | Optional `{ "enabled": true, "pay": false, "courseId": null }`, global or per shop |

Defaults are `timezone` `Asia/Tokyo`, a 08:00–22:00 window every 120 s ±10%, and a 08:55–09:15 burst every 60 s. Poll windows follow the global `timezone`, not per-shop ones. Outside the window the watcher sleeps until the next `poll.from`; `stopAt` caps every sleep. A single top-level `shop` / `targets` config is still accepted and normalized to one shop.

## Notifications

One Discord embed per new slot: shop name, date, time, party size, service, the matched window, and a link. On Tabelog the link goes straight to the checkout page for that date and time, with a note that signing in is required. Lifecycle embeds cover startup, fatal errors, and the stop time.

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
| `MOCK_CARD=1` | Use the mock PAN in the TableCheck booking module |
| `PC_EMAIL` / `PC_PASSWORD` | Pocket Concierge login for `tools/login.mjs` |
| `RESY_EMAIL` / `RESY_PASSWORD` | Resy login for `tools/login.mjs` |
| `RESY_API_KEY` | Override Resy's public client key if it rotates |
| `RESY_PAYMENT_METHOD_ID` | Saved Resy card id for bookings that carry a fee |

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

## Tabelog

Tabelog's booking page reads its availability from the same JSON under `/en/booking/calendar/` that SeatGoblin does:

```
GET /en/booking/calendar/initial_vacancy?rst_id=<id>          # every date, ~82 days
GET /en/booking/calendar/find_vacancy?rst_id=<id>&svd=YYYYMMDD&svps=N   # open times
```

The watcher reads one calendar per shop per cycle, then the times only for target dates Tabelog marks bookable. Statuses `0`/`3`/`4` mean nothing is bookable online (closed, phone-only, or not offered), and are reported as no slots — never as "sold out".

Cloudflare expects a session, so the client opens the restaurant page once, keeps the cookies in memory, and re-warms on a `403`. Requests are serialized 1.5 s apart, and a Tabelog shop forces `poll.seconds` to at least 120.

Booking on Tabelog needs a signed-in account and a captcha, so SeatGoblin is **monitor-only** there: the alert links to the checkout page and you finish it. Configure the shop with its restaurant URL; the numeric id is derived from it.

## Pocket Concierge

Pocket Concierge serves its inventory over one anonymous GraphQL endpoint, `POST https://www.pocket-concierge.jp/graphql`. The watcher asks `availabilitySearch(venueId, date)` for a date and keeps the sessions this shop accepts for your party size.

Two kinds of session appear, and the alert says which: `ReservableAvailability` is instant confirmation, `WaitlistableAvailability` is a waitlist. They are separate alerts for the same time, because they are different actions. An optional `course` id narrows the shop to one course.

## Hot Pepper Gourmet

Hot Pepper checks seats for one course, date, **time** and party size at a time, from the course calendar widget (`/CSP/imrCourseCalendar/ajaxCourseFullDateStock`). A shop therefore needs a `course` id and the arrival `times` you would take; the watcher makes one request per time per cycle and reports the seat types that came back.

Pick the course from the shop's course page (`/str<shop>/course/`). Times outside a target's `after`/`before` window are not requested at all.

## Resy

Resy answers availability from `GET api.resy.com/4/find` with a public client key, so a venue is a normal HTTP shop:

```json
{ "provider": "resy", "shop": "https://resy.com/cities/tokyo-japan/venues/example", "partySize": 2 }
```

A numeric venue id works too. In Tokyo, Resy is a TableCheck distribution channel: its 286 Tokyo venues all report `source: TableCheck` and return no first-party slots, so use the `tablecheck` provider with the same restaurant's TableCheck slug. Resy's own inventory (New York, London, and others) works normally. Set `RESY_API_KEY` if Resy rotates the public key; `RESY_PAYMENT_METHOD_ID` selects the saved card used when a booking carries a cancellation or deposit fee.

## Signing in

Watching needs no account. Booking does, and login is HTTP-only:

```bash
PC_EMAIL=you@example.com PC_PASSWORD=... node tools/login.mjs --provider pocketconcierge
RESY_EMAIL=you@example.com RESY_PASSWORD=... node tools/login.mjs --provider resy
node tools/login.mjs --provider tabelog --cookies "name=value; name2=value2"
```

Pocket Concierge and Resy take credentials directly. Tabelog and Hot Pepper are cookie-walled: sign in in your browser, copy the site's `Cookie` request header, and pass it with `--cookies` (or `--cookie-file`). Sessions are written to `<config dir>/<provider>.session.json` with mode `0600` and are gitignored; the file only holds cookies/tokens, never a password. `--logout` removes it. When booking finds a missing or expired session it exits with code 3 and the alert tells you which login command to run.

Pocket Concierge signup is also HTTP: `--signup` creates the account, then `--confirm <token>` consumes the emailed confirmation token. Akamai occasionally challenges rapid account creation from one IP; the normal login flow is unaffected.

## Auto-checkout (optional)

`src/book.mjs` books exactly one slot. It is off unless `booking.enabled` / `AUTO_BOOK=1` is set, and it makes at most one attempt per process so a bad card cannot create a string of holds.

**TableCheck** creates a real ~5-minute hold, tokenizes the card with the GMO flow in `src/gmo.mjs`, and submits the review form. A browser is opened **only** when the gateway returns a 3-D Secure challenge; it uses the same session cookies and waits for a human. The review page is session-bound, so a Discord link alone cannot finish payment.

**Pocket Concierge** re-reads `availabilitySearch`, matches the seat by time and course, and sends `reservationCreate` with the default card on file. It refuses waitlist seats and never adds or changes a card. The confirmation alert includes the course price and the restaurant's cancellation policy.

**Resy** calls `/3/details` for a short-lived `book_token`, then `/3/book`. If the booking requires a payment method, `RESY_PAYMENT_METHOD_ID` must name an existing saved card.

Read [docs/auto-checkout.md](docs/auto-checkout.md) before enabling it. Without `--pay` the script stops after the hold/details step and tells you what it would book.

## Discovering a shop

```bash
node tools/discover.mjs --shop your-shop-slug --date 2026-12-08 --party 2
```

It probes the common storefront over HTTP: the reserve form and course list, the `available/timetable` JSON, the `menu_items` courses for that date, and the script bundle names. It prints a summary and saves the full report under `data/`. Use it for a new shop, another locale, or when a TableCheck change makes the default request fail. No browser is required.

## FAQ

**Is SeatGoblin a TableCheck bot?**
Yes. It watches TableCheck availability and posts to Discord; with checkout enabled it can also book. It also watches Tabelog, monitor-only.

**Can it snipe a TableCheck reservation?**
It can snipe released or cancelled slots by polling fast around the release window and, optionally, creating the hold and paying. 3-D Secure may require a human.

**Does it work with any TableCheck restaurant?**
It supports the common TableCheck storefront. Shops on a different availability or checkout API need an adapter; see [Limitations](#limitations).

**Do I need an account?**
No for watching. Auto-checkout needs a provider session for Pocket Concierge or Resy (see [Signing in](#signing-in)); TableCheck checkout takes customer details and a card directly. Tabelog and Hot Pepper stay monitor-only for now, so you finish those on the provider's site.

## Limitations

- TableCheck, Tabelog, Pocket Concierge, Hot Pepper, and Resy. It is not an OpenTable, Tock, or SevenRooms bot yet.
- Resy's Tokyo catalogue is TableCheck inventory and returns no first-party slots; use the `tablecheck` provider there.
- Tabelog monitoring reads the English channel and the ~82-day booking window. Dates beyond it read as unavailable, and Japanese-only courses are not covered.
- Tabelog and Hot Pepper booking are not automated yet; the alert links to the page and you sign in yourself.
- Hot Pepper inventory is per course and arrival time, so a shop with no published course, or a time you did not list, cannot be watched.
- Availability formats differ between TableCheck storefronts. The `available/timetable` client is the common one; some shops use a newer `availability_v5` API. If a shop returns disabled or unexpected JSON, add an adapter in `src/tablecheck.mjs`.
- Auto-checkout automates the common storefront and required checkbox questions. Shops with a different checkout flow, a non-GMO gateway, or required free-text/radio questions fail with a clear error instead of guessing.
- There is no guarantee a slot is still open when you tap the link.
- Booking and payment are best-effort: card declines, gateway changes, and 3-D Secure can stop them. The script never claims success without a confirmed result page.

## License

MIT. See [LICENSE](LICENSE).