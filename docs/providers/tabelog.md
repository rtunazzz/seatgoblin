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

## Catalogue

`tools/ops.mjs` also reads four anonymous pages for `venues search`, `venues get` and `availability search`:

```
GET https://tabelog.com/en/suggest/keyword_suggest?keyword=<text>
GET https://tabelog.com/en/<prefecture>/<LstPrf>/<LstAre>/rstLst/?SrtT=rt&sw=<text>   # a listing narrowed by a keyword
GET https://tabelog.com/en/<prefecture>/<LstPrf>/<LstAre>/rstLst/<cuisine>/           # a listing narrowed by a cuisine
GET https://tabelog.com/en/<prefecture>/<LstPrf>/<LstAre>/<id>/                        # the restaurant page
```

The suggestion endpoint answers a JSON array of rows. An `AreaRestaurant` row carries a restaurant's name, numeric id and URL; a `RailroadStation` row carries the prefecture and the two area codes of the listing it belongs to, and a `Prefecture` row the prefecture only; a `Genre2` row carries a cuisine key. A listing is HTML: up to 20 restaurant cards, a result count, one link per filter that leads to the listing without it, and a link to the next page. The restaurant page carries a canonical link, a JSON-LD `Restaurant`, and an information table with the address, hours, access and prices.

These pages are separate from the vacancy path. The operations CLI reads them on the calendar's 1.5-second spacing, without a saved session, and reads a restaurant page without following a redirect.

What was verified on 2026-12-10:

- **Suggestions are a short list.** Each of four keywords answered 10 restaurants, with up to 4 area rows and one cuisine row, and with no cursor and no stated total. The CLI refuses an answer with more than 20 restaurants, areas or cuisines instead of truncating it. A restaurant the keyword does not suggest may still exist.
- **A listing pages by a link.** The keyword listing was captured on its first and second pages: 20 cards each, a count of 1 to 20 and 21 to 40 of 191, and a next-page link that keeps the area path, the sort and the keyword. The cuisine listing was captured on its first page, with a next-page link of the same form. The CLI accepts a page only when its count starts where the requested page starts, at 20 results per page, and its next-page link leads to the next page: one that answers with an earlier page, or that links past the next page, is an error rather than repeated or skipped results.
- **A listing states its filters.** The keyword listing shows the keyword as a link to the same listing without it. The CLI reads a narrowed listing only while that link is present, so a keyword Tabelog dropped is not reported as applied.
- **The restaurant page names its restaurant** in its canonical link and its JSON-LD. The CLI reads it only when both name the URL that was asked for.

Not verified, so not used or not assumed:

- A listing of a whole prefecture, a cuisine combined with a keyword, a station filter, a budget filter, and any sort but the rating sort.
- A listing with neither a cuisine nor a keyword: it is asked for with the sort parameter the keyword listing keeps. Tabelog's zero-result page: a listing page without restaurant cards is an error, never an empty result.
- The second page of a cuisine listing: its link was read on the first page, and the page itself was not requested.
- Tabelog's answer for a restaurant that is not there. The CLI reads a 404 on the restaurant page as `NOT_FOUND`, and any other answer that is not that restaurant's page as an error.

The options and output are described in [the operations CLI]({{ site.baseurl }}/cli/#tabelog).

## Sessions

Watching needs no account. Tabelog serves the date lists anonymously on both paths and the vacancy list on `/en/`. The lists are not identical — the English one can be the stricter of the two on individual dates — so SeatGoblin merges them before deciding which dates to check.

The bare Japanese path answers the vacancy call with Cloudflare's "access concentrated" page, not a login prompt; the restriction is anti-bot throttling, not membership.

The operations CLI reads without a config directory, so it is anonymous throughout: it sends no cookie, keeps none that Tabelog sets, and does not re-warm on a refusal.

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
