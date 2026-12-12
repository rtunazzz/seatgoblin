---
layout: default
title: "TableCheck Watcher: Timetables, v2 Hub, and Holds"
description: "How SeatGoblin reads legacy and verified v2 TableCheck availability, reports partial hub coverage, links reservations, and limits checkout to the legacy storefront."
permalink: /providers/tablecheck/
faq:
  - q: "Does watching a TableCheck shop need an account?"
    a: "No. Legacy and v2 hub availability are public JSON, so SeatGoblin reads them anonymously. An account and a card are only needed if you enable legacy checkout."
  - q: "Why did a slot disappear while I was looking at it?"
    a: "Someone else created a hold. TableCheck reserves the table for about five minutes while that person pays, which is why a seat can exist in one poll and be gone in the next."
  - q: "Can SeatGoblin book a v2 hub slot?"
    a: "No. V2 hub slots are monitoring-only. Alerts open the v2 reservation page; only legacy timetable slots can enter the existing checkout flow."
---

# TableCheck watcher

TableCheck is the platform behind a large share of Tokyo's bookable restaurants, and the default provider in SeatGoblin. A shop is identified by the slug in its URL and watching it needs nothing but that slug.

## Legacy timetable

The common booking page serves a plain JSON timetable:

```
GET https://www.tablecheck.com/<locale>/shops/<slug>/available/timetable
    ?reservation[start_date]=YYYY-MM-DD
    &reservation[num_people_adult]=N
```

The response maps dates to slots by epoch second, each with `available`, `seconds`, and `meal`. `available: true` is bookable; `rr_available` is a request, not a seat, and is ignored. Every entry must carry a boolean `available`, and a bookable one a positive, future epoch whose local date and seconds past midnight exactly match the requested wall time in the shop timezone; both instants of a DST fold are valid. Malformed, past, or mismatched positives fail the check rather than being filtered into an authoritative empty day. `num_people_adult` is required — without it the endpoint answers `{"status":"disabled"}`, which reads like a broken shop rather than a missing parameter.

Some storefronts return a rolling window of a few days rather than the whole calendar, so SeatGoblin requests each target date separately instead of trusting one response. This legacy reader always runs first. A working timetable remains authoritative even when shop metadata says `booking_page_mode: v2`.

## Verified v2 hub fallback

Only a legacy `disabled` response triggers a public metadata inspection:

```
GET https://production.tablecheck.com/v2/shops/<slug>?locale=<locale>
```

The matching shop must explicitly have `booking_page_mode: "v2"`, a stable `_id`, and `time_zone`. Other metadata leaves the shop disabled; `booking_page_mode: "both"` is explicitly unsupported. When legacy is disabled, a metadata network error, HTTP error, or malformed payload fails that check and remains retryable: it is not reported as disabled or empty. Positive capability inspections are cached per process; negative and failed inspections are discarded after the polling cycle.

A positively identified v2 shop is read through:

```
POST https://production.tablecheck.com/v2/hub/availability_calendar_v2
{"shop_id":"<stable _id>","locale":"<locale>","start_at":"<UTC timestamp>","num_people":N}
```

`availability_calendar` must have `type: "success"` and the same timezone as the metadata. Normal slots live at `data[localDate][utcTimestamp]`; every `is_available: true` timestamp inside the requested window is positive evidence, including quarter-hour and other off-grid times. Validated `alternate_timeslots` are also positive, monitor-only evidence. Duplicates are collapsed, while invalid timestamps, local-date mismatches, unavailable/alternate contradictions, and available slots on closed dates are rejected.

One observed hub response has nine 30-minute normal slots from two hours before through two hours after `start_at`, plus fragments for many local dates. SeatGoblin chooses anchors from actual instants in the shop timezone without rounding an off-grid `after` onto a half-hour phase, retains both sides of a DST fold, and shares validated fragments and exact in-flight requests through one sequential queue per polling cycle. A short window between grid points still makes a request. An unbounded normal day currently uses six anchors, but that is a request schedule, **not a full-day availability guarantee**.

All v2 results have `coverage: "partial"`: the portal does not establish exhaustive off-grid or alternate coverage, so positive alerts are useful but an empty result is not confirmed empty. If a target date is omitted, SeatGoblin makes at most one target-specific request; continued omission is recorded as partial coverage, not unreleased, empty, or a recurring hard failure. Missing normal coverage is likewise a diagnostic while any positive slots still notify. A hub 429 stops queued hub POSTs for that cycle, and the watcher holds its next poll for the retry delay (15 minutes at most) even when other shops answered; those shops still notify.

The hub's meal and course/menu semantics are not established. Unsupported filters, timezone mismatches, and requested v2 checkout produce one diagnostic per shop rather than one failure per target. The configured timezone must match the shop metadata so target dates and alert times stay aligned.

## Catalogue

`tools/ops.mjs` also reads two anonymous catalogue endpoints, for `venues search` and `venues get`:

```
GET https://production.tablecheck.com/v2/shop_search
    ?shop_universe_id=<public catalogue>&service_mode=dining&venue_type=tc
    &per_page=100&include_ids=true[&cuisines[]=sushi][&geo_latitude=&geo_longitude=&geo_distance=][&search_after=]
GET https://production.tablecheck.com/v2/shops/<slug>?locale=<locale>
```

The search answers `{shops, meta: {record_count, search_after, last_page}}` and covers one public catalogue only: a contracted venue can be absent from search and still resolve by slug, which is why a search miss is not a missing venue. TableCheck ignores its area parameters, and its cuisine endpoint is gone, so the CLI offers only a cuisine key, a caller-supplied latitude, longitude and radius, and the `search_after` cursor. The CLI returns that cursor wrapped with the filters it was issued for and sends the provider's own cursor back, so a cursor is refused when it is used with other filters. Whether TableCheck's cursor depends on the filters was not tested. The detail answers the same envelope with the address, phone, website, stations and service categories. The options and output are described in [the operations CLI]({{ site.baseurl }}/cli/#tablecheck).

## Why seats disappear

A legacy TableCheck hold is real: `POST /reserve/create` reserves the table for about five minutes while the guest pays, and the slot vanishes from the timetable for everyone else until the hold expires or the payment completes. That is why a seat can appear in one poll and be gone in the next, and why the alert links straight to the reservation page rather than to the restaurant.

Cancellations return to availability immediately. For shops that take a deposit, they cluster just before the cancellation fee starts.

## What SeatGoblin does

For a legacy shop, one timetable request per shop per target date per party size is the whole watch loop — no browser, no account, no API key. V2 shops use the bounded set of hub requests described above. Slots are deduped across restarts, so a restart does not re-ping everything you have already seen.

Legacy alerts link to `/<locale>/shops/<slug>/reserve`. V2 alerts instead link to the working `/<locale>/<slug>/reserve/landing` page. V2 slots carry a monitoring-only booking guard and cannot enter legacy checkout.

With legacy checkout enabled, the flow follows the common storefront: `GET /reserve` for the form and course list, `GET /menu_items` for the courses available on that date, `POST /reserve/create` for the hold, then a card tokenized client-side against the gateway's public key and a `PUT` to the review page. The review URL is session-bound, so a link alone cannot finish payment.

## Status

**Legacy monitoring and booking are live**, with one honest limit: 3-D Secure opens a visible browser and waits for a human. **V2 hub monitoring is live; v2 checkout is not supported.**

## Config

```json
{
  "provider": "tablecheck",
  "shop": "your-shop",
  "partySize": 2,
  "targets": [{ "date": "2026-12-20", "after": "18:00", "before": "21:00" }]
}
```

The bare slug, legacy reserve URL, and exact `/<locale>/<slug>/reserve/landing` v2 URL work; slugs are case-normalized and the locale comes from the URL when present. V2 lifecycle links and photo lookups use the landing URL after detection. The endpoints are also indexed in [Provider APIs](../api/), and re-opening behaviour is described in [TableCheck cancellations](../tablecheck-cancellations/).
