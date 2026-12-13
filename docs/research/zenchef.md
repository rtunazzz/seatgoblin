---
kind: research
title: "Zenchef booking-page probe"
summary: "The server-rendered booking page: slot grid, table vs waitlist party sizes, pax, calendar horizon, the /unavailable page."
probed: 2026-12-13
description: "Read-only probe of Zenchef's public booking page: the Next.js slot grid, party sizes, the calendar horizon and what the page cannot tell apart."
permalink: /research/zenchef/
---

# Zenchef booking-page probe

A read-only probe of `bookings.zenchef.com`, 13 December 2026. The [Zenchef provider]({{ '/providers/zenchef/' | relative_url }}) is built on it.

## Result

**SeatGoblin reads Zenchef's public booking page, not a private API.**
`bookings.zenchef.com/results` server-renders the whole date's slot grid into
its Next.js state, so one plain `GET` per date is the entire transport. No
cookies, CSRF token, user agent, or TLS shaping were needed; 30 back-to-back
requests all answered 200.

Zenchef is the largest booking platform in the Netherlands and Belgium: it
merged with Formitable (Amsterdam) in January 2023, bought Resengo in September
2023, and merged with CoverManager in July 2025. The Formitable and Resengo
widgets are the same platform.

## Venue identity

The `rid` in the page URL is the venue id:

```
https://bookings.zenchef.com/results?rid=366142
```

It is what every restaurant site's own booking button carries, so a venue id is
read off the page a restaurant links to. 
## The availability payload

```
GET https://bookings.zenchef.com/results?rid=<id>&day=YYYY-MM-DD&pax=N
```

Observed shape, abbreviated:

```json
{
  "page": "/results",
  "props": {
    "initialState": {
      "appStoreState": {
        "name": "Gastrobar Bij Vrienden",
        "restaurantId": "366142",
        "restaurantTimezone": "Europe/Amsterdam",
        "restaurantCountry": "nl",
        "rooms": [{ "id": 62683, "name": "Bij Vrienden" }],
        "offers": [{ "id": 34186, "name": "4-gangen menu for friends", "charge_per_guests": 5500 }],
        "dailyAvailabilities": {
          "2026-12-20": {
            "date": "2026-12-20",
            "shifts": [
              {
                "id": 174730,
                "name": "Lunch",
                "closed": false,
                "open": "12:30",
                "close": "15:00",
                "capacity": { "min": 1, "max": 8, "total_per_slot": 20 },
                "shift_slots": [
                  { "slot_name": "12:30", "closed": false, "marked_as_full": false,
                    "possible_guests": [1, 2, 3], "waitlist_possible_guests": [] }
                ]
              }
            ]
          }
        }
      }
    }
  }
}
```

Field notes:

* `slot_name` is the slot's local wall time (`HH:MM`). `interval_in_minutes` is
  minutes from local midnight and is redundant with it.
* `possible_guests` lists the party sizes that can book that slot as a table.
  `waitlist_possible_guests` lists the sizes that can only join the waitlist.
  The two are disjoint: a slot with `possible_guests: []` and
  `waitlist_possible_guests: [2, 3, 4]` has no table for anyone and a waitlist
  for three sizes.
* `capacity` carries the shift's party bounds and a `turn_times` map per party;
  these are configuration, not remaining inventory, so they are not read.
* `marked_as_full` was `true` on shifts that also listed no possible guests and
  `false` on every shift that listed some. It adds nothing, so the provider
  ignores it rather than risk hiding a table behind a stale flag.
* `restaurantTimezone` is the venue's own IANA zone, which is a good
  cross-check on a configured `timezone`.

### `pax` does not filter

The grid is **byte-identical** for `pax=2`, `pax=6`, `pax=7`, `pax=20`, and
`pax=99`: the parameter preselects a party in the UI only. Party matching is done
against `possible_guests`, which is why a shop's party size costs no extra
request and one date is one request for every party size.

### Horizons and dead ends

* The venue's own calendar limit bounds the answer. One venue answered dates
  into December 2028 and returned `page: "/unavailable"` from 14 December 2028.
  Nothing in the payload states the limit, so a date past it is not
  distinguishable from a date the venue has not opened.
* A date the venue simply does not trade on (`2026-12-14`, a Monday) renders
  `page: "/results"` with that date present and `shifts: []`. An empty `shifts`
  is therefore "open calendar, nothing scheduled", not a bug.
* Dates outside the calendar and unknown venues are the same `/unavailable`
  page with `name: ""` and an empty `dailyAvailabilities`. This is why the
  provider probes the venue with a dateless request first: an unknown `rid`
  fails loudly instead of looking like a venue that never has a table.
* The date echoed in `wish.day` and the `dailyAvailabilities` key is the date
  as the server resolved it; a malformed `day` falls back to today, so the
  provider checks that the key it asked for is the key it got.

## Diner deep links

```
https://bookings.zenchef.com/results?rid=366142&day=2026-12-20&pax=2
```

The date and party are preselected; the diner still picks the time. There is no
verified link that preselects a slot time, so every slot of one date and party
shares a link.
