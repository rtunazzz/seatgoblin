---
layout: default
title: "Hot Pepper Monitor & Bot: Gourmet Seat Availability"
description: "A Hot Pepper Gourmet monitor and bot that checks course seats per date, time, and party size, then sends Discord alerts — course ids, arrival times, cancellation cutoffs, and why booking stays manual."
permalink: /providers/hotpepper/
faq:
  - q: "Can SeatGoblin book on Hot Pepper automatically?"
    a: "Not yet. The reserve link needs a signed-in Recruit ID session, and the booking form is behind that login. SeatGoblin watches seats and links you to the page; the signup itself should be done in a browser."
  - q: "Why does a Hot Pepper shop need a course id?"
    a: "Hot Pepper checks seats per course, not per restaurant. A shop can have several courses with separate calendars, so the watcher needs to know which one you would book."
  - q: "Do I have to list arrival times?"
    a: "No. SeatGoblin reads the times the shop accepts from its booking page. Listing them yourself is still worth doing on a busy shop, because each time is one request per cycle on a date that is open."
---

# Hot Pepper Gourmet monitor

Hot Pepper Gourmet is Recruit's restaurant booking arm and the largest in Japan by venue count. Its seat calendar is per course rather than per restaurant, which is the one thing that trips people up: a shop can have a 2,000-yen lunch course and a 12,000-yen kaiseki course with completely separate availability.

## How the inventory works

A shop's course page loads availability one date, one time, and one party size at a time:

```
GET /CSP/imrCourseCalendar/ajaxCourseFullDateStock
    ?SP=<shop>&RDT=YYYYMMDD&CN=<course>&CB=&RTM=HHMM&RPN=<party>
```

The answer is an HTML fragment: a card per seat type with a reserve link, or `seatListNotFoundTitle` for "no seats". Seat types matter — counter, table, private room, and terrace are booked separately and priced differently.

Before any of that, the booking page's day calendar says what each date is:

```
GET /CSP/psi060/ajaxCalendar?CDT=YYYYMM&RPN=<party>&RTM=&SP=<shop>
```

Each day carries one mark: ◎ instant booking, □ request booking (the restaurant confirms), TEL phone-only, × not bookable, 休 day off. It does not carry times, so it only says whether a date is worth checking.

Arrival times are read from the shop's own booking page (`<select id="RTM">`).

## Why seats reappear

Hot Pepper shows cancellations live, and most restaurants accept bookings from roughly two months out. Cancellation fees usually start a few days before arrival — commonly 30–50% from two to seven days, then 100% on the day — so the free-seat cluster sits just before that cutoff.

Because availability is per course and per time, a sold-out restaurant can still have seats on a course you did not ask about, and a full 19:00 can be open at 19:30.

## What SeatGoblin does

The day calendar is read first: one request per shop, party size, and month in each cycle. A date it marks 休 or TEL is skipped and reported as disabled, because no seat can be booked online on it at any time. Every other date, including ◎ and □, costs one request per arrival time, with 1.5-second pacing and a `Retry-After` backoff on `429`.

Arrival times are read from the shop page once and reused, and the target's `after`/`before` window limits which times are requested at all — a shop with 25 arrival times costs 25 requests on an open date unless you narrow it. If the calendar cannot be read, the date fails like any other failed request rather than being treated as closed or checked time by time.

Seats come through with their type in the alert, so a counter seat and a private room are distinguishable before you click. Because every answer covers one course at the selected arrival times, it is filtered coverage: its seats alert, but its silence never marks an earlier slot gone.

## Status

**Monitoring is automatic. Booking is manual.** The reserve link redirects to a Recruit ID login, and the signed-in form is not mapped. Do the account signup in a browser: registration is scored by IP, phone number, and email domain, and a scripted new account from a cloud IP gets blocked from booking even after it exists.

## Config

```json
{
  "provider": "hotpepper",
  "shop": "https://www.hotpepper.jp/strJ001266228/",
  "course": "d04",
  "partySize": 2,
  "targets": [{ "date": "2026-12-26", "after": "18:00", "before": "21:00" }]
}
```

`course` is the only required extra: it is the id from the shop's course page (`/str<shop>/course_cnod04/`).
