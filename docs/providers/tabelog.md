---
layout: default
title: "Tabelog Monitor, Bot & Sniper: Availability Alerts"
description: "A Tabelog monitor that watches the English booking calendar for open seats and sends Discord alerts — release windows, cancellation cutoffs, request pacing, and the 82-day limit."
permalink: /providers/tabelog/
faq:
  - q: "Can SeatGoblin book on Tabelog automatically?"
    a: "Not yet. It watches and alerts, and the alert opens the booking page for that exact date and time. The booking form itself is mapped — email code, guest details, card — but the last submit is still unverified, so it stays manual."
  - q: "Why does a Tabelog date show as unavailable when the restaurant is open?"
    a: "Tabelog only shows dates a restaurant has released, and the calendar covers roughly 82 days. Beyond that window the date reads as unavailable rather than sold out."
  - q: "How often does it check?"
    a: "Once per shop per cycle, with at least 120 seconds between cycles. Tabelog rate limits hard and expects a Cloudflare session, so faster polling gets blocked rather than rewarded."
---

# Tabelog monitor

Tabelog is Japan's restaurant directory, and its ネット予約 (online reservation) program covers a subset of restaurants with a real-time seat calendar. SeatGoblin reads that calendar and posts a Discord alert the moment a date and time become bookable — including the cancellations that reappear without warning.

## How the inventory works

Tabelog's booking page is driven by one calendar endpoint rather than a list of slots:

```
GET /en/booking/calendar/initial_vacancy?rst_id=<id>                     # every date, ~82 days
GET /en/booking/calendar/find_vacancy?rst_id=<id>&svd=YYYYMMDD&svps=N    # open times
```

The first call marks each date bookable or not; the second returns the times for one date and party size. The vacancy call is requested under `/en/`, which is what anonymous clients are served.

The date lists differ between locales. On one shop, 2 of 81 dates were bookable on the Japanese path while the English path reported none; four other shops matched exactly. SeatGoblin reads both date lists and treats a date as worth checking when either one has seats, then asks for times on the English path.

Statuses `0`, `3`, and `4` mean nothing is bookable online — closed, phone-only, or not offered — and SeatGoblin reports those as no slots, never as "sold out". That is a complete answer, so a seat seen on the date earlier counts as gone; only a date outside the calendar is reported disabled.

The window is the thing to understand: Tabelog publishes dates about 82 days ahead, so a date that looks empty may simply not exist yet. It opens at a fixed time per restaurant, and a released table can be taken within seconds by someone refreshing the page.

## Why seats reappear

Most Tabelog restaurants release their tables at a fixed time each day — often midnight or mid-morning — and cancellations return to the calendar the moment someone releases them. There is no notification, no queue, and no grace period: the seat exists in one poll and is gone in the next.

The cancellation policy matters more than it looks. A restaurant that charges 50% from seven days out will see most cancellations happen *just before* that line, so the free-seat window tends to cluster a week ahead of the date rather than the night before.

## What SeatGoblin does

One calendar request per shop per cycle, then the vacancy call only for the dates you configured. It keeps a Cloudflare session warm, re-warms it on a `403`, spaces requests 1.5 seconds apart, and forces a 120-second poll floor.

The alert links straight to the booking page for that date and time, with a note that signing in is required.

## Sessions

Watching needs no account. Tabelog serves the date lists anonymously on both paths and the vacancy list on `/en/`. The lists are not identical — the English one can be the stricter of the two on individual dates — so SeatGoblin merges them before deciding which dates to check.

The bare Japanese path answers the vacancy call with Cloudflare's "access concentrated" page, not a login prompt; the restriction is anti-bot throttling, not membership.

A saved session is optional and rides along when present:

```bash
bun tools/login.mjs --provider tabelog --cookies "name=value; name2=value2"
```

The watcher sends those cookies on its requests and drops them for the rest of the run if Tabelog rejects them, so a stale session cannot hide seats that anonymous access shows. When the English vacancy call returns no times for a date the Japanese calendar keeps open, a saved session also triggers one Japanese vacancy call. The block on that path is per IP, not per account: from a datacenter address it answered Cloudflare's throttle page on every attempt, while ten random Japanese residential addresses passed six times anonymously and five times with the saved cookies. When it did answer, the times matched the English vacancy call exactly — 11 of 11 on one date, and both empty on another date where the two calendars disagreed. So a session is not what exposes the Japanese list; the extra call is a bonus. When it fails with an HTTP error, when there is no session to make it, or when either calendar request failed, the answer is partial coverage: its times still alert, but an empty one is not proof of no seats.

Use a throwaway account: polling with a real account ties the traffic to it. Booking still needs a signed-in browser session and stays manual.

## Status

**Monitoring is automatic. Booking is manual.** SeatGoblin maps Tabelog's booking form — passwordless email code, guest details, card tokenization — but the final submit has not been verified against a live card, so it is not shipped. Until then the alert is the product.

## Config

```json
{
  "provider": "tabelog",
  "shop": "https://tabelog.com/en/tokyo/A1301/A130101/13277198/",
  "partySize": [1, 2],
  "targets": [{ "date": "2026-12-20", "after": "18:00" }]
}
```

The restaurant URL is enough; the numeric id is derived from it. A Tabelog shop in the config holds every poll interval at 120 seconds or more: the default 60-second burst polls at 120 seconds, downward jitter and the sleep before the window opens are held there too. A process start polls at once, so each restart costs one request.
