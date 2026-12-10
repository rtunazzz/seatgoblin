---
layout: default
title: "Tabelog Monitor: Availability Alerts for Tabelog Restaurants"
description: "A Tabelog monitor that watches the English booking calendar for open seats and sends Discord alerts — session cookies, request pacing, and the 82-day window."
permalink: /providers/tabelog/
---

# Tabelog monitor

Tabelog's booking page reads its availability from the same JSON under `/en/booking/calendar/` that SeatGoblin does:

```
GET /en/booking/calendar/initial_vacancy?rst_id=<id>                     # every date, ~82 days
GET /en/booking/calendar/find_vacancy?rst_id=<id>&svd=YYYYMMDD&svps=N    # open times
```

The watcher reads one calendar per shop per cycle, then the times only for target dates Tabelog marks bookable. Statuses `0`/`3`/`4` mean nothing is bookable online (closed, phone-only, or not offered) and are reported as no slots — never as "sold out".

## Session and pacing

Cloudflare expects a session, so the client opens the restaurant page once, keeps the cookies in memory, and re-warms on a `403`. Requests are serialized 1.5 s apart, and a Tabelog shop forces `poll.seconds` to at least 120.

## Coverage

The English channel and the ~82-day booking window only. Dates beyond it read as unavailable, and Japanese-only courses are not covered.

## Booking

Monitor-only for now: the alert links to the checkout page for that date and time, and you finish it. Configure the shop with its restaurant URL; the numeric id is derived from it.

## Config

```json
{ "provider": "tabelog", "shop": "https://tabelog.com/en/tokyo/A1301/A130101/13277198/", "partySize": 2 }
```

Every request this provider exposes is listed in [Provider APIs]({{ site.baseurl }}/providers/api/). Set it up with the [README](https://github.com/rtunazzz/seatgoblin#readme); see the [other platforms]({{ site.baseurl }}/providers/) or the [monitor overview]({{ site.baseurl }}/) for the alert flow.
