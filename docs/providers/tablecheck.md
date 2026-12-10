---
layout: default
title: "TableCheck Watcher: Shop Slugs, Timetable, and Holds"
description: "How SeatGoblin reads TableCheck availability, why a shop's window shifts, what a hold actually reserves, and the storefront variants that need an adapter."
permalink: /providers/tablecheck/
faq:
  - q: "Does watching a TableCheck shop need an account?"
    a: "No. Availability is public JSON served to the booking page, so SeatGoblin reads it anonymously. An account and a card are only needed if you enable checkout."
  - q: "Why did a slot disappear while I was looking at it?"
    a: "Someone else created a hold. TableCheck reserves the table for about five minutes while that person pays, which is why a seat can exist in one poll and be gone in the next."
  - q: "What is availability_v5?"
    a: "A newer storefront API used by some shops. It answers different JSON, so a shop on it needs an adapter rather than a config change."
---

# TableCheck watcher

TableCheck is the platform behind a large share of Tokyo's bookable restaurants, and the default provider in SeatGoblin. A shop is identified by the slug in its URL — `https://www.tablecheck.com/en/shops/<slug>/reserve` — and watching it needs nothing but that slug.

## How availability is served

The booking page is a JavaScript application, but the timetable underneath is plain JSON:

```
GET /<locale>/shops/<slug>/available/timetable
    ?reservation[start_date]=YYYY-MM-DD
    &reservation[num_people_adult]=N
```

The response maps dates to slots by epoch second, each with `available`, `seconds`, and `meal`. `available: true` is bookable; `rr_available` is a request, not a seat, and is ignored. `num_people_adult` is required — without it the endpoint answers `{"status":"disabled"}`, which reads like a broken shop rather than a missing parameter.

Two traps live here. Some storefronts return a rolling window of a few days rather than the whole calendar, so SeatGoblin requests each target date separately instead of trusting one response. And a newer `availability_v5` API is used by some shops, which returns different JSON and needs an adapter.

## Why seats disappear

A TableCheck hold is real: `POST /reserve/create` reserves the table for about five minutes while the guest pays, and the slot vanishes from the timetable for everyone else until the hold expires or the payment completes. That is why a seat can appear in one poll and be gone in the next, and why the alert links straight to the reservation page rather than to the restaurant.

Cancellations return to the timetable immediately. For shops that take a deposit, they cluster just before the cancellation fee starts.

## What SeatGoblin does

One timetable request per shop per target date per party size. That is the whole watch loop — no browser, no account, no API key. Slots are deduped across restarts, so a restart does not re-ping everything you have already seen.

With checkout enabled, the flow follows the storefront: `GET /reserve` for the form and course list, `GET /menu_items` for the courses available on that date, `POST /reserve/create` for the hold, then a card tokenized client-side against the gateway's public key and a `PUT` to the review page. The review URL is session-bound, so a link alone cannot finish payment.

## Status

**Monitoring and booking are both live**, with one honest limit: 3-D Secure opens a visible browser and waits for a human. Everything before that is HTTP.

## Config

```json
{
  "provider": "tablecheck",
  "shop": "https://www.tablecheck.com/en/shops/your-shop/reserve",
  "partySize": 2,
  "targets": [{ "date": "2026-12-20", "after": "18:00" }]
}
```

The URL and the bare slug both work; the locale comes from the URL when present. The endpoint is documented in [TableCheck availability API](../tablecheck-availability-api/), and the re-opening behaviour in [TableCheck cancellations](../tablecheck-cancellations/).