---
layout: docs
kind: provider
label: TableCheck
checkout: true
summary: "The booking system behind much of Tokyo. Checkout pays by card on the classic booking page."
title: "TableCheck availability monitor and checkout"
description: "Watch TableCheck restaurants for open tables, read the timetable API, and book with a card on the classic storefront."
permalink: /providers/tablecheck/
---

# TableCheck

## Shop

`shop` is the slug from the booking URL, or the URL itself:

```json
{
  "shop": "https://www.tablecheck.com/en/shops/your-shop-slug/reserve",
  "partySize": 2,
  "targets": [{ "date": "2027-01-15", "after": "18:00", "before": "21:00" }],
  "filter": { "meal": "dinner" }
}
```

A bare slug works when `provider` is `tablecheck`, or with no `provider` at all. The newer `/<locale>/<slug>/reserve/landing` URL works too. The locale comes from the URL when it has one.

TableCheck has no home timezone. Outside Japan, set the top-level `timezone` to the restaurant's: a shop's own `timezone` does not move the [poll window]({{ '/configuration/#polling' | relative_url }}).

`filter.meal` works on the classic booking page. `filter.maxPrice` does not.

## Two kinds of booking page

Most shops use the classic page with a public timetable. One request per date and party size answers the whole day, and an empty answer is a real empty day.

Some shops moved to TableCheck's newer page, and their timetable answers `disabled`. SeatGoblin then reads the newer page's availability instead. That source has limits:

- It is never complete. Its tables alert, but an empty answer is not proof the day is full, so a table seen there is never marked gone.
- It has no meal or course. A shop with `filter.meal`, a course, or a `timezone` that differs from the shop's own watches nothing and says why in the log.
- It cannot book. Alerts link to the restaurant's booking page.
- Several requests per date, in one queue per cycle. A 429 pauses every TableCheck shop for its `Retry-After`.

A shop set to offer both pages at once is not supported and says so in the log.

## Why seats flicker

Starting a checkout holds the table for about five minutes. During that time it is gone for everyone else; if the payment fails, it comes back. A table can appear in one check and vanish in the next without anyone booking it.

## Checkout

Checkout works on the classic page only. It needs a card and guest details in the environment (`CUSTOMER_*`, `CARD_*`; see [Environment]({{ '/cli/#environment' | relative_url }})). There is no account or sign-in.

1. Read the booking page: courses and required questions.
2. Pick the course. Without `--course` or `booking.courseId`, it takes the prepaid course on offer for that time, preferring one named regular, standard or normal.
3. Create the hold.
4. Encrypt the card the same way TableCheck's own page does, for the GMO gateway, and pay.
5. If the card issuer asks for 3-D Secure, open a browser for you ([details]({{ '/auto-checkout/#3-d-secure' | relative_url }})).

It succeeds only when the result page clearly says the booking is confirmed. Anything unclear is reported as an unknown outcome, not a success.

It stops with a clear error instead of guessing when the shop uses another payment gateway, or asks a required question that is not a checkbox. Without `--pay` it makes the hold and stops; the hold's payment page only works in the session that made it, so it cannot be finished from a link.

The research behind the checkout is in [TableCheck checkout]({{ '/research/tablecheck-checkout/' | relative_url }}).

## Endpoints

### Timetable

```
GET https://www.tablecheck.com/<locale>/shops/<slug>/available/timetable
    ?reservation[start_date]=YYYY-MM-DD
    &reservation[num_people_adult]=N
```

No login and no key. The browser also sends `X-Requested-With: XMLHttpRequest` and a `Referer` of the booking page.

```json
{
  "data": {
    "slots": {
      "2027-01-15": {
        "1799982000": { "available": true, "seconds": 39600, "meal": "lunch" }
      }
    }
  }
}
```

- The inner key is the slot's Unix time; `seconds` is the shop-local time of day (`39600` is 11:00).
- `available: true` is a bookable table. `rr_available` is a request, not a table, and is ignored.
- `num_people_adult` is required. Without it the answer is `{"status":"disabled"}`, which also means online booking is off.
- The answer may cover a few days around `start_date` rather than the date asked, so SeatGoblin asks for each date separately. A date missing from the answer is unknown: its tables are never marked gone.
- A malformed entry fails the check rather than reading as an empty day.

### Newer booking page

Only a `disabled` timetable leads here.

```
GET  https://production.tablecheck.com/v2/shops/<slug>?locale=<locale>
POST https://production.tablecheck.com/v2/hub/availability_calendar_v2
     {"shop_id":"<_id>","locale":"<locale>","start_at":"<UTC time>","num_people":N}
```

The shop must say `booking_page_mode: "v2"`, with an `_id` and a `time_zone` matching the config; metadata missing either fails the check. One calendar answer holds nine half-hour slots around `start_at`; SeatGoblin asks at several anchors per date. `is_available: true` entries and validated `alternate_timeslots` count as tables.

### Checkout

```
GET  /<locale>/shops/<slug>/reserve                    form, courses, questions
GET  /<locale>/shops/<slug>/menu_items                 courses for the date and party
POST /<locale>/shops/<slug>/reserve/create             302 to /reserve/review; the hold starts
GET  /<locale>/shops/<slug>/payment_gateways_v2?brand= gateway and its public key
PUT  /reserve/review                                   the encrypted card
GET  /<locale>/shops/<slug>/reserve/expire             release the hold
```

### Catalogue

`ops` reads two public endpoints for `venues search` and `venues get`:

```
GET https://production.tablecheck.com/v2/shop_search?shop_universe_id=…&per_page=100&search_after=…
GET https://production.tablecheck.com/v2/shops/<slug>?locale=<locale>
```

Search covers one public catalogue, filtered by cuisine key and by a point and radius in metres. A venue missing from search can still exist; `venues get` by slug finds it and marks it `inCatalogue: false`. TableCheck ignores area filters and no longer lists its cuisine keys.
