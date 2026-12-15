---
layout: docs
title: CLI
description: "Every SeatGoblin command: the watcher, URL-first setup, book, login, discover, the read-only JSON ops interface, and the environment variables they read."
permalink: /cli/
---

# CLI

| Installed | From a clone | Does |
|---|---|---|
| `seatgoblin` | `bun src/watch.mjs` | Watch, alert, and check out when enabled. |
| `seatgoblin-cli book` | `bun src/book.mjs` | One checkout for one slot. |
| `seatgoblin-cli login` | `bun tools/login.mjs` | Save or remove a provider sign-in. |
| `seatgoblin-cli discover` | `bun tools/discover.mjs` | Probe a TableCheck shop. |
| `seatgoblin-cli dashboard` | `bun tools/cli.mjs dashboard` | Serve the read-only local dashboard. |
| `seatgoblin-cli setup` | `bun tools/setup.mjs` | Turn a provider URL into a validated draft shop. |
| `seatgoblin-cli host` | `bun tools/cli.mjs host` | Serve friends' own alert-only watch lists: [Hosting friends]({{ '/hosting/' | relative_url }}). |
| `seatgoblin-cli ops` | `bun tools/ops.mjs` | Read-only provider queries as JSON. |

Every command takes `--help`. Those that read a config default to `config.json` in the current directory and keep their files next to it.

## seatgoblin

| Flag | Meaning |
|---|---|
| `--config <file>` | The config. Default `config.json`. |
| `--once` | Check once and exit. Posts "No matching slots right now" (or "No new offers", "No new slots or offers" with offer areas) when nothing is new, so it doubles as a notification test; it exits 1 when any target fails. Never posts "Watcher started". |
| `--dry-run` | Log what would alert. Never posts, books, or writes state. |
| `--no-test` | Skip the "Watcher started" post. |
| `--log <file>` | Log file name in the config directory. Default `watcher.log`. |

A long-running watcher without a [notification target]({{ '/configuration/#notifications' | relative_url }}) exits at start, unless `--dry-run` is set.

## dashboard

Serves the [dashboard]({{ '/dashboard/' | relative_url }}).

| Flag | Meaning |
|---|---|
| `--config <file>` | The config. Default `config.json`. |
| `--log <file>` | The watcher's log file name in the config directory. Default `watcher.log`. |
| `--port <n>` | Port, 0–65535. Default `8787`; `0` picks a free port. |

## book

One checkout attempt for one slot of a configured shop. See [Auto-checkout]({{ '/auto-checkout/#book-by-hand' | relative_url }}) for when to use it.

| Flag | Meaning |
|---|---|
| `--shop <id>` | The configured shop. Default: the first. |
| `--provider <name>` | Needed when two providers share the shop id. |
| `--date <YYYY-MM-DD>`, `--epoch <unix>` | The slot. Required. `discover` prints epochs. |
| `--party <n>` | Default: the shop's first party size. |
| `--mode <instant\|waitlist>` | Waitlist seats are refused. |
| `--course <id>` | The course to book. Default: `booking.courseId`, then the shop's `course`. |
| `--pay` | Confirm and pay. Without it the checkout stops before confirming, whatever `booking.pay` or `AUTO_PAY` say. |
| `--mock` | TableCheck, with `--pay`: a test card and customer. The hold is real; payment fails and nothing is charged. |
| `--no-notify` | Post nothing to any notification target. |

| Exit | Meaning |
|---|---|
| 0 | Booked, or (without `--pay`) the hold or preview succeeded. |
| 1 | Failed, and it may have gone through. Check your reservations. |
| 2 | Not confirmed: 3-D Secure was not finished, or the provider did not confirm. |
| 3 | Sign-in missing or expired. Nothing was sent. |
| 4 | Failed with nothing paid: the slot was gone, a card or detail was missing, the provider refused outright, or (with `--pay`) another checkout holds the [checkout claim]({{ '/auto-checkout/#one-checkout-per-config' | relative_url }}). |

## login

```bash
PC_EMAIL=you@example.com PC_PASSWORD=... bun tools/login.mjs --provider pocketconcierge
RESY_EMAIL=you@example.com RESY_PASSWORD=... bun tools/login.mjs --provider resy
bun tools/login.mjs --provider tabelog --cookies "name=value; name2=value2"
```

Saves `<provider>.session.json` ([what it holds]({{ '/running/#files-next-to-the-config' | relative_url }})) in the directory of `--config`, or the current directory without it. Providers that take a password sign in over HTTP. Cookie providers take the `Cookie` request header copied from a signed-in browser tab (`--cookies` or `--cookie-file`). No browser is opened. `--logout` deletes the session.

Each provider page says whether it has a sign-in and what it is for. `--signup` and `--confirm <token>` create an account where the provider page says so.

## discover

```bash
bun tools/discover.mjs --url "https://www.tablecheck.com/ja/shops/your-shop-slug/reserve" \
  --date 2027-01-15 --party 2 --json
bun tools/discover.mjs --shop your-shop-slug --date 2027-01-15 --party 2
```

Probes a TableCheck shop over HTTP: open times with their epochs, courses, and required checkout questions. A shop on TableCheck's newer booking page gets its availability read instead. Discovery is anonymous: it never signs in, holds or books a table, and writes no config, state, claim or session file.

`--url` needs no config and keeps the URL's locale and canonical shop slug. It requires `--date` and `--party`, accepts only TableCheck shop URLs, and cannot be combined with `--config`, `--shop` or another provider. A v2 shop supplies its own timezone from metadata; `--timezone <iana>` instead requires an explicit matching zone. URL discovery writes nothing by default. `--save` saves the complete raw report to `data/discover-<shop>-<date>.json` under the current directory.

Configured discovery accepts `--config`, `--shop` and `--provider tablecheck`; date and party default to the shop's first watched date and party size. It always saves the full report beside the config, in `data/discover-<shop>-<date>.json`.

Without `--json`, the command prints its human-readable summary. With `--json`, stdout is exactly one JSON object and a newline, using the same envelope and exit codes as [ops output]({{ '/cli/#ops' | relative_url }}). `data` contains the complete report, including parsed `slots` and `courses` alongside the raw timetable and menu-item responses, plus `saved` when a file was requested. Validation and provider failures use the matching JSON error envelope; diagnostics stay on stderr.

## setup

```bash
bun tools/setup.mjs "https://www.tablecheck.com/en/shops/your-shop-slug/reserve" \
  --date 2027-01-15 --party 2 --after 18:00 --before 21:00 --timezone Asia/Tokyo
bun tools/setup.mjs "https://resy.com/cities/new-york-ny/venues/demo" \
  --from 2027-01-10 --to 2027-01-20 --party 2 --timezone America/New_York
bun tools/setup.mjs "https://www.tablecheck.com/en/shops/your-shop-slug/reserve" \
  --days 30 --probe
```

Turns a booking-page URL into one draft `shops[]` entry and validates it as a standalone shop: settings from the rest of your config, such as a global `partySize`, are not checked. Select exactly one target shape: `--date`, `--from` with `--to`, or `--days`. `--after` and `--before` narrow any shape. Nesnězeno takes no target flags. `--party`, `--name` and `--timezone` set those shop fields. Provider-required opaque values have matching options such as `--course`, repeatable `--times`, `--access-key`, and `--venue-id`; the [provider pages]({{ '/providers/' | relative_url }}) explain where to find them and which are required.

Setup is offline by default: it reads no config and makes no request. It never invents a venue timezone from a URL. A provider without a home timezone gets a `needs` entry when neither the command nor a probe supplied one; set the shop or global timezone before relying on local dates. An explicit `--probe` uses the provider's anonymous `venues get` operation to enrich only the canonical name, URL and timezone. Unsupported probes fail cleanly, and `probe.enriched`, `probe.missing` and `limitations` describe a partial answer.

Stdout is one JSON object and a newline, with diagnostics on stderr. A success carries the entry in `data.draft`, plus `data.needs` and `data.limitations`; this one is from `--days 30 --party 2 --timezone Asia/Tokyo`. The draft holds only the fields the command or the probe supplied, so a config's global `partySize`, `locale` and `timezone` still apply to it:

```json
{"version":1,"ok":true,"operation":"setup","data":{"draft":{"provider":"tablecheck","shop":"https://www.tablecheck.com/en/shops/your-shop-slug/reserve","timezone":"Asia/Tokyo","partySize":2,"targets":[{"days":30}]},"needs":[],"limitations":[]}}
```

Copy `data.draft` into `shops` yourself. Setup has no write option, changes no config, state or session, and never signs in or books. Validation and option errors use the same JSON envelope and exit codes as [ops output]({{ '/cli/#ops' | relative_url }}); unknown URL hosts are errors rather than TableCheck shops.

## ops

A read-only JSON interface for scripts and agents. It reads no config, writes nothing, sends no cookie, and never books.

```bash
bun tools/ops.mjs providers list
bun tools/ops.mjs venues search --provider tablecheck --lat 35.68 --lon 139.76 --radius 3000 --cuisine sushi
bun tools/ops.mjs venues get --url "https://resy.com/cities/new-york-ny/venues/demo"
bun tools/ops.mjs availability search --url "https://www.pocket-concierge.jp/restaurants/245375" \
  --date 2027-01-15 --party 2 --after 17:00 --before 21:00
bun tools/ops.mjs venues get --provider hotpepper --id J001266228
bun tools/ops.mjs availability search --url "https://www.hotpepper.jp/strJ001266228/" \
  --course d04 --date 2027-01-15 --party 2 --after 18:00 --before 21:00
```

`providers list` prints, offline, which commands and options each provider supports and their limits. Start there.

| Command | Takes |
|---|---|
| `venues search` | `--provider`, plus that provider's filters. |
| `venues get` | A venue `--url`, or `--provider` with `--id` or `--slug`. |
| `availability search` | A venue selector as for `venues get`, `--date`, `--party`, and optional `--after`/`--before` (`after` inclusive, `before` not). Hot Pepper also requires `--course`. |

Options are `--name value` or `--name=value`. Anything unknown, repeated, or unsupported by that provider is rejected before a request is made. Only `--area` and `--cuisine` may repeat, where the provider takes several.

A search returns one page. Where there are more, the result has `hasMore` and a `nextCursor`; pass it back with `--cursor` and the same filters. Pocket Concierge pages with `--page N` instead. Resy returns its first 20 hits and has no cursor.

### Output

Stdout is always one JSON object and a newline:

```json
{"version":1,"ok":true,"operation":"venues.get","data":{"provider":"resy","venue":{"id":"101","slug":"demo","name":"Demo","url":"https://resy.com/venues/demo","timezone":"America/New_York"}}}
{"version":1,"ok":false,"operation":"venues.get","error":{"code":"NOT_FOUND","message":"venue not found"}}
```

A field the provider does not give is `null`, never guessed. A slot has `date`, `time`, `timezone`, `epoch`, `course`, `mode`, `price`, `cancellationFee` and `url`. Tokens, session data and raw responses are never included. An availability answer that may be incomplete says `coverage: "partial"`: its slots are real, but an empty list proves nothing. One limited to a filter the provider requires, such as a single course, says `coverage: "filtered"`: its list is complete for that filter, and says nothing about seats outside it.

| Exit | Meaning | Codes |
|---:|---|---|
| 0 | Success, including an empty result | |
| 1 | Internal error | `INTERNAL_ERROR` |
| 2 | Bad command, option, value or cursor | `INVALID_ARGUMENT`, `AMBIGUOUS_VENUE` |
| 3 | Not supported, or a lookup that could not be completed | `UNSUPPORTED_CAPABILITY`, `UNSUPPORTED_OPTION`, `MISSING_REQUIREMENT`, `VENUE_LOOKUP_LIMITED` |
| 4 | Venue not found | `NOT_FOUND` |
| 5 | The provider failed, blocked, rate-limited, or answered something unexpected | `PROVIDER_REQUEST_FAILED`, `PROVIDER_RESPONSE_INVALID`, `AVAILABILITY_DISABLED`, `AVAILABILITY_INCOMPLETE` |

A malformed or truncated provider answer is always an error, never an empty result. Error messages are fixed and never echo provider bodies or headers. Each provider page notes how its catalogue answers.

## Environment

| Variable | Read by | Meaning |
|---|---|---|
| `DISCORD_WEBHOOK_URL` | all | The Discord webhook; the name is set by `notify.discordWebhookEnv`. See [Notifications]({{ '/configuration/#notifications' | relative_url }}). |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | all | The Telegram target; set both. See [Notifications]({{ '/configuration/#notifications' | relative_url }}). |
| `NTFY_URL` | all | The ntfy publish URL, topic included. See [Notifications]({{ '/configuration/#notifications' | relative_url }}). |
| `LOG_LEVEL` | all | `debug`, `info` (default), `warn` or `error`. The watcher's `start`, `check`, `check-failed`, `sleep` and `stop` events are written at every level. |
| `AUTO_BOOK=1` | watcher | `booking.enabled` for every shop. |
| `AUTO_PAY=1` | watcher | `booking.pay` for every shop: the watcher runs its checkout with `--pay`. |
| `MOCK_CARD=1`, `NO_NOTIFY=1` | book | Same as `--mock` and `--no-notify`. |
| `COURSE_ID` | book | Course to book when neither `--course` nor the config names one. |
| `CUSTOMER_FIRST`, `CUSTOMER_LAST`, `CUSTOMER_PHONE`, `CUSTOMER_EMAIL` | book | TableCheck guest details. |
| `CARD_NUMBER`, `CARD_EXP_MONTH`, `CARD_EXP_YEAR`, `CARD_CVC`, `CARD_NAME` | book | TableCheck card. Only the last four digits are ever logged. |
| `CARD_COUNTRY`, `CARD_POSTAL_CODE` | book | TableCheck billing fields, when the form asks. Also `booking.country` and `booking.postalCode`. |
| `PC_EMAIL`, `PC_PASSWORD` | login | Pocket Concierge sign-in. |
| `RESY_EMAIL`, `RESY_PASSWORD` | login | Resy sign-in. |
| `RESY_API_KEY` | all | Resy's client key; see [Resy]({{ '/providers/resy/#endpoints' | relative_url }}). |
| `RESY_PAYMENT_METHOD_ID` | book | Saved Resy card id, for venues that charge. |
