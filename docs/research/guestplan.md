---
kind: research
title: "Guestplan widget API probe"
summary: "The etender-connect widget API: access keys, the quarter-hour grid, partysize, empty answers, burst rate limits."
probed: 2026-12-13
description: "Read-only probe of the Guestplan widget API: venue ids and access keys, the availability grid, party sizes, empty answers and rate limits."
permalink: /research/guestplan/
---

# Guestplan widget API probe

A read-only probe of the widget API behind `cdn.guestplan.com/widget.js`, 13 December 2026. The [Guestplan provider]({{ '/providers/guestplan/' | relative_url }}) is built on it.

## Result

**SeatGoblin calls Guestplan's widget API directly.** Venues embed the widget
from `cdn.guestplan.com/widget.js`, which carries the account's access key and
points at `etender-connect.com/v1`. That host answers a plain `fetch` with the
key and nothing else: no cookies, CSRF token, or special user agent.

Guestplan is a Dutch platform (Keizersgracht 188, Amsterdam) used heavily in the
Netherlands and Belgium, including chains such as Bregje and The Seafood Bar.
A single `accessKey` can own many venues.

## Venue identity and the access key

Both are needed:

| Value | Where it comes from |
|---|---|
| venue id | `GET /v1/restaurants` lists every venue the key owns, with id, name, city, timezone, and party range |
| `accessKey` | the venue's own page source: `_gstpln.accessKey = "…"` in the widget script |

The key is a public widget identifier, not a login: it is in the HTML of every
venue using Guestplan. **A key only sees its own account's venues** — another
account's key answers `{"code":4001,"description":"Restaurant 50315 not found."}`.
There is no directory that maps a venue to its key, so both must be supplied.

A city-qualified id is not supported: guestplan also runs `Bregje Alkmaar`
(49815) and `Bregje Almere` (54326) under one key, so the numeric id is the only
stable identity.

## Availability for one date

```
GET https://etender-connect.com/v1/restaurants/<id>/availability/YYYY/MM/DD?partysize=N
    Authorization: AccessKey <key>
```

* The path is `YYYY/MM/DD` with zero-padded month and day; `DD` is optional.
* `partysize` is optional. Without it the answer covers every size the venue
  takes; with it the two party-size arrays are narrowed to that one value.
  **The availability verdicts do not change** — see below.
* A malformed date answers `404` with
  `{"code":6001,"description":"Invalid date: … Dates should be formatted as yyyy/MM/(dd)."}`.

Observed shape, one row per 15 minutes, 96 rows for a full day:

```json
[
  {
    "localTime": "12:00",
    "isOpen": true,
    "isAvailable": true,
    "isAvailableWithWaitlist": false,
    "minPartySize": 1,
    "maxPartySize": 14,
    "availablePartySizes": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
    "unavailablePartySizes": []
  },
  {
    "localTime": "19:00",
    "isOpen": true,
    "isAvailable": false,
    "isAvailableWithWaitlist": true,
    "minPartySize": 1,
    "maxPartySize": 14,
    "availablePartySizes": [],
    "unavailablePartySizes": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]
  }
]
```

Field notes:

* `localTime` is the venue's local wall time with no offset.
* `isOpen` is whether the venue trades that slot at all. A closed slot carries
  empty party arrays.
* `isAvailable` is a table; `isAvailableWithWaitlist` is inventory the venue will
  only take through its waitlist. Both can be `true` on one slot when *some*
  party sizes have a table and others can only waitlist — in that case
  `availablePartySizes` is non-empty and `unavailablePartySizes` holds the rest.
* `minPartySize`/`maxPartySize` are echoed from the venue and are **absent** on
  a closed slot.
* Rows are quarter-hour, including slots the venue does not use; filter on
  `isOpen`, not on the presence of a time.

### `partysize` narrows the arrays, never the verdict

With `partysize` omitted, a slot lists every size in `availablePartySizes` or
`unavailablePartySizes`. With `partysize=N`, both arrays are reduced to `[N]`
and `isAvailable` / `isAvailableWithWaitlist` are re-evaluated for that size. The
two are consistent:

| Request | `availablePartySizes` | `isAvailable` |
|---|---|---|
| omitted | `[1, 2, 3, …14]` | `true` |
| `partysize=2` | `[2]` | `true` |
| `partysize=6` | `[6]` | `true` |
| `partysize=15` | `[]` | `false` |

Checked against 1 344 (venue × party × slot) combinations at one venue and 576
at another, the per-size answer was derivable from the size-independent one with
no mismatches. The provider still asks per party size: it is the authoritative
answer and the cost is one request either way.

### Empty answers

A day the venue is closed and a date past the venue's calendar return the
**same** 96-row grid with `isOpen: false` everywhere. They cannot be told apart,
and neither can be told apart from a date the venue has not opened yet, so an
all-closed answer is reported as an empty day, never as an error. This is the
one behaviour worth knowing before configuring a far-future target: it will
simply stay quiet until the venue's calendar holds the date.

## Venue record

```
GET https://etender-connect.com/v1/restaurants/<id>
    Authorization: AccessKey <key>
```

Returns the venue's name, address, `timeZone`, `minPartySize`/`maxPartySize`,
website, logo, and widget settings. `timeZone` is the IANA name, so it is the
right default for a shop's `timezone` rather than an assumption.

## Rate limiting

nginx answers `429` with `text/html` and **no** `Retry-After` header once a burst
gets fast enough — 40 back-to-back requests produced 11 refusals. Spaced at
100 ms or slower, 40 consecutive requests all answered 200, so the limit is
burst-shaped rather than a sustained rate. The provider spaces its requests and
turns a 429 into the watcher's usual deferral (a minute, since the response
carries no `Retry-After`).

## Diner deep links

```
https://widget.guestplan.com/?ak=<access key>
```

The widget's hosted page is keyed on the account, not the venue: a key owning
several venues opens a chooser. The provider links there and leaves the diner to
pick the venue, date, and time. `?i=<key>` is the older spelling of the same
parameter and still works.
