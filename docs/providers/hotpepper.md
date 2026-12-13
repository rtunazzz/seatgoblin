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
| `times` | Optional arrival times, e.g. `["18:00", "18:30"]`. Default: every time on the shop's booking page. |

Hot Pepper sells seats per course and arrival time, not per restaurant. A full 19:00 can be open at 19:30, and a full course says nothing about the others. That is why its answers never mark a seen seat gone.

Times are `Asia/Tokyo` unless the shop sets `timezone`. `filter.meal` and `filter.maxPrice` are not supported. The alert names the seat type (counter, table, private room).

The alert links to the reservation page. Booking needs a Recruit ID; create it in a browser, not a script, because new accounts made from a server get blocked from booking.

## Limits

Each cycle reads the shop's day calendar once per party size and month. A date marked day off or phone-only costs nothing more. Every other date costs one request per arrival time inside the target's `after`/`before` window, so a shop with 25 times costs 25 requests per open date unless you narrow the window or set `times`. Requests are 1.5 seconds apart, and a 429 pauses Hot Pepper for at least ten minutes.

## Endpoints

```
GET /str<shop>/yoyaku/                                         the arrival times (<select id="RTM">)
GET /CSP/psi060/ajaxCalendar?CDT=YYYYMM&RPN=<party>&RTM=&SP=<shop>
GET /CSP/imrCourseCalendar/ajaxCourseFullDateStock
    ?SP=<shop>&RDT=YYYYMMDD&CN=<course>&CB=&RTM=HHMM&RPN=<party>
```

The calendar is an HTML fragment of two months. Each day has one mark: ◎ instant, □ request, TEL phone-only, × not bookable, 休 day off. A month outside the booking window is answered with the current one, so days are keyed by each table's own title. It has no times.

The seat check answers an HTML fragment with one card per seat type and its reserve link, or `seatListNotFoundTitle` when there are none. Anything else fails the check rather than reading as "no seats".
