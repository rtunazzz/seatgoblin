---
layout: docs
kind: provider
label: Hot Pepper
checkout: false
summary: "Recruit's Hot Pepper Gourmet, Japan's largest booking site. Seats are watched per course and arrival time."
title: "Hot Pepper Gourmet availability monitor"
description: "Watch a Hot Pepper Gourmet course for open seats by date, arrival time and party size."
permalink: /providers/hotpepper/
---

# Hot Pepper

## Shop

`shop` is the shop page URL, or its id (`J` and nine digits) with `"provider": "hotpepper"`. `course` is required:

```json
{
  "shop": "https://www.hotpepper.jp/strJ001266228/",
  "course": "d04",
  "partySize": 2,
  "targets": [{ "date": "2027-01-15", "after": "18:00", "before": "21:00" }]
}
```

| Field | Meaning |
|---|---|
| `course` | Required. The id in the course page URL, e.g. `d04` from `/strJ001266228/course_cnod04/`. |
| `times` | Optional arrival times, e.g. `["18:00", "18:30"]`. Default: every time on the shop's booking page; a time there that is not a clock fails the check. Late shops write arrivals after midnight as 24:00–29:59, on the date they belong to; `before` before midnight leaves them out. |

Hot Pepper sells seats per course and arrival time, not per restaurant. A full 19:00 can be open at 19:30, and a full course says nothing about the others. That is why its answers never mark a seen seat gone. A date the day calendar has no mark for (past, beyond the booking window, or a month it did not title) is still checked, but counts as incomplete.

Just after local midnight, the previous business date stays watched while one of its selected late arrivals is still ahead. With pinned `times`, the latest late arrival in the target window sets that cutoff; with dynamic times, the watcher conservatively keeps the date through 29:59. Once those arrivals have passed, only the ordinary current targets remain.

Times are `Asia/Tokyo` unless the shop sets `timezone`. `filter.meal` and `filter.maxPrice` are not supported. The alert names the seat type (counter, table, private room).

The alert links to the reservation page. Booking needs a Recruit ID; create it in a browser, not a script, because new accounts made from a server get blocked from booking.

## Limits

Each cycle reads the shop's day calendar once per party size and month. A date marked day off or phone-only costs nothing more. Every other date costs one request per arrival time inside the target's `after`/`before` window that has not passed yet, so a shop with 25 times costs 25 requests per open date unless you narrow the window or set `times`; targets whose windows overlap ask each time once per cycle. Requests are 1.5 seconds apart, and a 429 pauses Hot Pepper for at least ten minutes. After midnight a shop keeps yesterday's date while one of its late arrivals is still ahead, so its targets count one date more toward the [366-check limit]({{ '/configuration/#date-targets' | relative_url }}).

## Endpoints

```
GET /str<shop>/yoyaku/                                         the arrival times (<select id="RTM">)
GET /CSP/psi060/ajaxCalendar?CDT=YYYYMM&RPN=<party>&RTM=&SP=<shop>
GET /CSP/imrCourseCalendar/ajaxCourseFullDateStock
    ?SP=<shop>&RDT=YYYYMMDD&CN=<course>&CB=&RTM=HHMM&RPN=<party>
```

The calendar is an HTML fragment of two months. Each day has one mark: ◎ instant, □ request, TEL phone-only, × not bookable, 休 day off. A month outside the booking window is answered with the current one, so days are keyed by each table's own title. It has no times.

The seat check answers an HTML fragment with one card per seat type and its reserve link, or `seatListNotFoundTitle` when there are none. Anything else fails the check rather than reading as "no seats".

## Read-only operations

The [operations CLI]({{ '/cli/#ops' | relative_url }}) exposes `venues get` and `availability search` over the same anonymous reads. `venues get` accepts the `J` plus nine-digit id or canonical shop URL and returns only that id, canonical URL, timezone and arrival times; name, address, cuisine, courses and prices are not inferred from unverified markup. Venue search is unsupported because the official search API needs a developer key that is not implemented.

`availability search` requires `--course`, the opaque id from the course URL, in addition to the date, party and optional time window. Courses cannot be enumerated. The CLI uses the calendar prefilter, request cost, ordering and 1.5-second pacing above. Slots carry the opaque `courseId`, seat names and public reserve links. Only the captured initial-page shape `/yoyaku/reserve/YYYYMMDD_HHMM_rpnN_cnoCOURSE_rsiN/` is emitted. Action paths, path tokens, credentials, queries, fragments and other hosts become `null`, never leaked; the watcher's alert then links to the shop page instead.

A 休 or TEL date is `AVAILABILITY_DISABLED` without an arrival-time or seat request. A date with any other mark has `filtered` coverage, and succeeds with `slots: []` when every per-time answer reports no seats. A date the calendar has no mark for has `partial` coverage: its seats are real, but an empty result is `AVAILABILITY_INCOMPLETE`. Malformed, failed and rate-limited answers stay errors; HTTP 404 is `PROVIDER_REQUEST_FAILED`, not an unverified unknown-shop claim.
