---
layout: docs
title: Configuration
description: "The shared config.json fields: shops, date targets, filters, polling, notifications, and the stop time."
permalink: /configuration/
---

# Configuration

`config.json` is a few global settings and a `shops` array. Each provider page lists the fields only that provider reads. An invalid value stops the watcher at startup with a message naming the field.

```json
{
  "timezone": "Asia/Tokyo",
  "partySize": 2,
  "poll": { "from": "08:00", "to": "22:00", "seconds": 120 },
  "notify": { "discordWebhookEnv": "DISCORD_WEBHOOK_URL" },
  "shops": [
    {
      "shop": "https://www.tablecheck.com/en/shops/your-shop-slug/reserve",
      "name": "Your Restaurant",
      "targets": [{ "days": 30, "after": "18:00" }]
    }
  ]
}
```

## Shops

| Field | Meaning |
|---|---|
| `shop` | The restaurant: a booking-page URL, or the id its [provider page]({{ '/providers/' | relative_url }}) describes. |
| `provider` | Needed only when `shop` is a bare id; a bare id without one is read as TableCheck. A URL picks its own provider, and a URL of an unknown site is an error. |
| `name` | The name in alerts. Defaults to the shop id. |
| `partySize` | `2`, a list `[1, 2]`, or a range `{ "min": 1, "max": 3 }`, from 1 to 20. Each size is checked on its own. Default `1`. |
| `targets` | The dates to watch. See below. |
| `timezone` | The restaurant's IANA timezone, for dates and alert times. A provider tied to one country uses that country's zone; others use the global `timezone`, else `Asia/Tokyo`. |
| `locale` | Language of the provider's pages and links. Default `en`. |
| `filter` | What to drop before alerting. See below. |
| `booking` | Turns on [auto-checkout]({{ '/auto-checkout/' | relative_url }}) for this shop. |

`partySize`, `timezone`, `locale`, `filter` and `booking` can also be set at the top level; a shop's own value wins. `poll`, `notify` and `stopAt` are global only.

The same restaurant on two platforms is two shops and alerts twice.

## Date targets

Each `targets` entry is one of three shapes:

| Shape | Watches |
|---|---|
| `{ "date": "2027-01-15" }` | One day. |
| `{ "from": "2027-01-10", "to": "2027-01-20" }` | Every day in the range, both ends included. |
| `{ "days": 14 }` | Today and the next 13 days, in the restaurant's timezone. It moves forward every midnight. |

Any entry can add `"after": "18:00"` and `"before": "21:00"`, in the restaurant's local time. `after` is inclusive and `before` is not. A range or rolling window can add `"weekdays": ["fri", "sat"]`.

When entries overlap, a date takes the window of the first entry that names it. Put the exception first:

```json
"targets": [
  { "date": "2026-12-24", "before": "16:00" },
  { "days": 30, "after": "17:00" }
]
```

Past dates are skipped. Once every date of every shop has passed, the watcher stops. A rolling window never runs out, and neither does a shop with no dates.

One check is one date for one party size. A shop may make at most 366 checks per cycle, so a year-long window with two party sizes is refused at startup. At most four checks run at once across all shops; a big config just takes a longer cycle.

## Filters

```json
"filter": { "meal": "dinner", "maxPrice": 15000, "minNoticeHours": 24, "waitlist": false }
```

| Key | Drops |
|---|---|
| `meal` | Services not listed, e.g. `"dinner"` or `["lunch", "dinner"]`. |
| `maxPrice` | Slots or offers that cost more, in the provider's currency. A slot with no price is kept. |
| `minNoticeHours` | Slots that start sooner than this many hours from now. |
| `waitlist` | `false` drops waitlist seats. |

`meal` and `maxPrice` work only where the provider page says so. Anywhere else they stop the watcher at startup rather than doing nothing.

## Polling

```json
"poll": {
  "from": "08:00",
  "to": "22:00",
  "seconds": 120,
  "jitter": 0.1,
  "burst": { "from": "08:55", "to": "09:15", "seconds": 60 }
}
```

These are the defaults. The watcher checks every `seconds` between `from` and `to`, and every `burst.seconds` inside the burst window, which is when many restaurants release tables. Set `"burst": null` to turn the burst off. `jitter` moves each wait by up to that fraction either way.

Outside the window the watcher sleeps until the next `from`. It always checks once at start, whatever the time.

The window follows the global `timezone`. If that is unset and every shop's provider has the same home zone, it follows that zone; otherwise `Asia/Tokyo`.

Some providers need a slower pace. Their page gives the minimum, which also holds the burst and jitter.

When every check in a cycle fails, the watcher posts "Check failed" and backs off: one minute, doubling up to 15 minutes, or what the provider's `Retry-After` asks, up to 15 minutes. When only one provider is rate-limited, only that provider waits. A restaurant or area that times out three times in a row is asked nothing more that cycle, or after one timeout while another on the same provider is timing out too (`provider-skipped` in the log), so a hanging site doesn't hold the cycle up for every request it has left. One that hasn't timed out is always asked. What it wasn't asked fails as timed out, as if it had been asked: a cycle where nothing answered posts "Check failed" and backs off as usual, and a failed check never marks a table gone.

## Notifications

Alerts and notices go to every target that is set. Targets come from the environment only; no secret or URL goes in the config.

| Target | Variables |
|---|---|
| Discord | The webhook URL, in the variable `notify.discordWebhookEnv` names (default `DISCORD_WEBHOOK_URL`). |
| Telegram | `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, both or neither. |
| ntfy | `NTFY_URL`: the full publish URL, topic included, such as `https://ntfy.sh/my-secret-topic`. |

A malformed Telegram pair or `NTFY_URL` stops the command at start, naming the variable. A long-running watcher needs at least one target.

Targets are sent to in parallel, and an alert counts as delivered as soon as one target accepts it, so a slow target never delays a checkout. The others finish in the background; one that fails is logged as `notify-target-failed` and does not get that alert again. Only when every target fails does the alert stay pending for the next try. That try skips, on each target, the alerts of the batch it already took, so none arrives twice; other posts such as "Check failed" leave that memory alone, and it ends once the alert is delivered or what it names is missing from a complete answer (a failed or partial one says nothing about it). It is kept in memory, so after a restart a retried alert may arrive once more where it had already gone. See [`--once`]({{ '/cli/#seatgoblin' | relative_url }}) for how a failed target ends a test run. Each post is tried up to three times; a "too many requests" answer is retried after the wait it asks for, at most 30 seconds.

Discord gets several alerts per message. Telegram and ntfy get one message per alert: the title links to the alert's page (ntfy opens it on tap), the book link becomes a button, `<t:…>` times read as "in 3 days", and bold, strikethrough and code keep their style on Telegram and are plain text on ntfy. A message over 4096 characters (Telegram) or bytes (ntfy) loses its last fields first, then the end of its description. ntfy's priority follows the colour: urgent for orange, high for green alerts and red, default for yellow and bright green, low for blue.

New tables at one restaurant in one check become one alert, listing the times per date. Each alert has a link to book. Times are the restaurant's local time.

Colours: green for a new table or offer, bright green for a confirmed booking, yellow for something uncertain (a waitlist seat, a failed check), orange for something that needs you now (3-D Secure, a sign-in, an unknown payment), red for a failure, blue for watcher status.

A slot alerts once. It alerts again only after it was gone and came back: two complete answers at least a minute apart must lack it, and then it returns as **Available again**. A failed check, a filtered slot, or a provider answer that is only partial never counts as gone.

The watcher also posts when it starts (naming any shop with auto-checkout on, and the stop time), when checks fail, when a shop keeps failing or recovers, when it crashes, and when it finishes.

## Stop time

```json
"stopAt": "2027-01-15T12:00:00+09:00"
```

An ISO timestamp with an offset. The watcher exits cleanly at or after it, never sleeping past it. A check or checkout already running finishes first.
