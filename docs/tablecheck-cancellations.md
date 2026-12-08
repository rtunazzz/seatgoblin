---
layout: default
title: "TableCheck cancellations: how a booked-out slot reopens"
description: "Why TableCheck cancellations appear as available slots, why refreshing a page is the wrong way to catch them, and how to watch for them without getting rate limited."
permalink: /tablecheck-cancellations/
---

# TableCheck cancellations

A fully booked restaurant is rarely fully booked every minute. Tables reopen when someone cancels, when a shop releases a new block of seats, and when a hold expires without payment. Nothing notifies you — the page simply changes.

## What a cancellation looks like in the data

The timetable endpoint returns one entry per slot, and the slot's `available` flag flips from `false` to `true`:

```json
"1796695200": { "available": false, "seconds": 39600, "meal": "lunch" }
```

That is the entire signal. There is no "cancelled" event and no webhook. The only way to know is to ask again.

## Why refreshing is the wrong tool

Reloading the booking page is expensive and slow: it loads the app, the assets, and the timetable, and it tells you nothing while you are not looking. A page refresh also stops different kinds of slots — you see whatever the app decides to render, for one date, at one party size.

Polling the JSON directly is cheaper and more precise. One request covers a date, a party size, and the shop's full slot list, so you can watch several dates and several shops from a single process.

## The three timings that matter

- **Release windows.** Many shops publish new availability at a fixed time, often in the morning. Polling harder for ~20 minutes around that window beats hammering the endpoint all day.
- **Cancellation drift.** Individual cancellations arrive randomly. A two-minute interval catches most of them while staying polite.
- **Holds.** A checkout creates a real hold that lasts a few minutes. If the payment never finishes, that slot returns to the pool — sometimes minutes later, sometimes after the hold expires.

## The race you cannot win

A slot can be taken between the alert and your click. The endpoint tells you what is open now, not what will still be open when you arrive. That is why the alert should carry a direct link, and why checkout — if you enable it — should run immediately rather than after a human reads the message.

## What a watcher needs

- **Dedupe.** Remember which slots have been reported, or a restart re-sends everything. `state.json` does this.
- **Backoff.** A `429` with `Retry-After` means stop, not retry harder.
- **Windows.** Watch only the dates and times you would actually book; an alert for a slot you would decline is noise.
- **One process per config.** A second watcher doubles the request rate for no extra coverage.

SeatGoblin does all four and posts the matching slots to Discord. Setup is in [the README](https://github.com/rtunazzz/seatgoblin#quick-start); the polling defaults are on [the home page]({{ site.baseurl }}/).

## Frequently asked

**Does TableCheck offer cancellation alerts?**
Some shops have a "notify me" button, but it is per shop, per date, and it notifies over the shop's own channel. A watcher polls the public availability JSON instead, so it can cover several shops and time windows at once.

**Can I watch several restaurants?**
Yes — one entry per shop in the config. Each shop keeps its own party size, timezone, and date targets.

**Is polling this endpoint allowed?**
It is the same public request the booking page makes, with no authentication. Keep the defaults polite: 120 seconds, 60 in a release window, with jitter and backoff on errors.