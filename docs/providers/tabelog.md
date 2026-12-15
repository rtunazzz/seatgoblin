---
layout: docs
kind: provider
label: Tabelog
checkout: false
summary: "Japan's restaurant guide, for restaurants that take online bookings on it. Polls slowly by design."
title: "Tabelog availability monitor"
description: "Watch Tabelog's booking calendar for open tables, with the pacing Tabelog needs and an optional saved session."
permalink: /providers/tabelog/
---

# Tabelog

## Shop

`shop` is the restaurant page URL, in any language Tabelog serves:

```json
{
  "shop": "https://tabelog.com/en/tokyo/A1301/A130101/13277198/",
  "partySize": [1, 2],
  "targets": [{ "date": "2027-01-15", "after": "18:00" }]
}
```

Times are `Asia/Tokyo` unless the shop sets `timezone`. `filter.meal` and `filter.maxPrice` are not supported.

The alert links to Tabelog's booking form for that date and time. You sign in and book there.

## Limits

Tabelog blocks fast clients. With a Tabelog shop in the config, every wait is at least 120 seconds: `poll.seconds` below 120 is a startup error, and the burst and jitter are held at 120 too. Every start checks at once, so frequent restarts cost requests.

Each cycle makes two calendar requests per shop, then one request per bookable target date and party size. Requests are 1.5 seconds apart.

The calendar covers about 82 days. A date beyond it is reported as unknown, not full. A date Tabelog marks closed, phone-only, or not online is a real "no tables".

## Saved session

Optional. Sign in on tabelog.com in a browser and copy the `Cookie` request header of any page. Use a throwaway account; the traffic is tied to it.

```bash
bun tools/login.mjs --provider tabelog --cookies "name=value; name2=value2"
```

The watcher sends the cookies with its requests and drops them for the rest of the run if Tabelog rejects them. They also enable one extra request: when the English times for a date come back empty but the Japanese calendar lists the date, the watcher asks the Japanese times too. Without a session, or when that request is refused, the answer is partial: it never marks a seen table gone. That request is throttled by IP, not by account; see the [research notes]({{ '/research/tabelog/' | relative_url }}).

An unreadable or malformed session file fails every Tabelog check on that config until it is repaired or deleted.

## Endpoints

```
GET /en/booking/calendar/initial_vacancy?rst_id=<id>                    every date and its status
GET /booking/calendar/initial_vacancy?rst_id=<id>                       the same, Japanese path
GET /en/booking/calendar/find_vacancy?rst_id=<id>&svd=YYYYMMDD&svps=N   open times for one date
```

The two date lists can disagree, so SeatGoblin merges them: a date is worth asking about when either lists it as bookable (status `1` few left, `2` available). Statuses `0`, `3` and `4` mean nothing can be booked online. The client warms a Cloudflare session from the restaurant page first and again after a `403`.

`ops` reads the public catalogue pages, without a session:

```
GET /en/suggest/keyword_suggest?keyword=<text>                       keyword suggestions
GET /en/<pref>/<area>/<subarea>/rstLst/?SrtT=rt&sw=<text>            an area listing, by keyword
GET /en/<pref>/<area>/<subarea>/rstLst/<cuisine>/                    an area listing, by cuisine
GET /en/<pref>/<area>/<subarea>/<id>/                                the restaurant page
```

Suggestions are a short list with no paging; listings page 20 restaurants at a time. A listing page is accepted only when its result count and next-page link match the page asked for.
