---
kind: research
title: "OpenTable Czech Republic API probe"
summary: "Not supported: the availability API sits behind Akamai and a per-page CSRF token."
probed: 2026-12-10
description: "Read-only discovery of OpenTable's persisted GraphQL availability API and the Akamai/CSRF boundary that currently blocks a dependency-free watcher."
permalink: /research/opentable/
---

# OpenTable Czech Republic API research

> **Research only, probed 10 December 2026.** OpenTable is not in
> SeatGoblin’s provider registry. No account, booking, payment, CAPTCHA
> solving, or challenge bypass was used.

## Result

**No-go for SeatGoblin’s dependency-free watcher at present.** The
frontend’s availability operation was recovered, but a genuine
end-to-end availability response was not obtained.

OpenTable requires a per-page CSRF token for its persisted GraphQL POST.
The profile page that supplies that token returned Akamai 403 responses
from the datacenter egress, three Czech residential exits, and a US
residential exit. Chrome-shaped Go/tls-client requests, cookie-jar
warmup, and browser navigation headers did not open the page. Plain Node
fetch is therefore not a viable transport, and even a TLS-spoofing
sidecar did not solve the access problem in these probes.

This page separates the **wire-verified boundary** from the
**bundle-derived contract**. The latter is useful for a future recheck,
not evidence that the watcher works today.

## Wire-verified reachability

| Request | Observed result |
|---|---|
| `GET https://www.opentable.com/r/gamberorosso-prague-2` | 403 from every tested egress, including residential CZ and US. |
| `GET /region/cz/prague-restaurants`, `/s?term=...` | Blocked or challenged from datacenter egress. |
| `GET /robots.txt`, `/sitemap.xml` | 200. |
| `GET /static/cfe/14/js/*.js` and `https://cdn.otstatic.com/cfe/14/js/*.js` | 200; current frontend bundles are publicly retrievable. |
| `POST /dapi/fe/gql` without `x-csrf-token` | 403 with an empty body. |
| The same POST with an arbitrary token | 409 with an empty body; not a successful CSRF validation. |
| POST with a raw `query` but no persisted-query extension | 400 HTML error page. |
| `GET /dapi/fe/gql` | 404; no GET transport. |
| `POST /dapi/fe/gql/` with a trailing slash | 404. |

A profile request was also repeated 12 times at 75-second intervals from
the original egress and returned 403 each time. The static asset tier is
accessible, but it does not mint the token or expose availability.

## Required page/session bootstrap

The intended anonymous browser flow starts with:

```
GET https://www.opentable.com/r/{restaurantSlug}
```

A real profile response is expected to contain:

* `window.__CSRF_TOKEN__`, copied to the
  `x-csrf-token` request header.
* `window.__PAGE_INFO__`, supplying
  `ot-page-type: restprofilepage` and
  `ot-page-group: rest-profile`.
* SSR state containing the numeric restaurant ID, timezone,
  advance-booking limit, and experience metadata.
* Cookies that may need to accompany the GraphQL request. Whether the
  token is independently sufficient or cookie-bound remains untested.

No genuine token was obtained in this probe. Do not replace it with a
random value: that only changed the observed status from 403 to 409.

## Persisted GraphQL transport

The current Apollo client uses:

```
POST https://www.opentable.com/dapi/fe/gql
Content-Type: application/json
x-csrf-token: <window.__CSRF_TOKEN__>
ot-page-type: restprofilepage
ot-page-group: rest-profile
Origin: https://www.opentable.com
Cookie: <cookies from the profile response, if required>
```

The request uses Apollo persisted queries. The query text is not sent on
the normal path; the `sha256Hash` is the frontend
document’s `documentId`:

```json
{
  "operationName": "RestaurantMultiDayAvailability",
  "variables": {
    "restaurantIds": [187338],
    "date": "2026-12-12",
    "time": "19:00",
    "partySize": 2,
    "databaseRegion": "NA",
    "forwardDays": 58,
    "noForwardDays": 0,
    "requireTimes": true,
    "notRequireTimes": true,
    "requireTypes": ["Standard", "Experience"],
    "blockDayMessageRestaurantId": 187338,
    "privilegedAccess": []
  },
  "extensions": {
    "persistedQuery": {
      "version": 1,
      "sha256Hash": "e205414868b1d28d99f1f6a97693423f478dc95f5b8d6cdebb185fc0ec4ad0f6"
    }
  }
}
```

This example is **bundle-derived and has not returned live
availability**. A second bundled copy of the operation used document ID
`55541233824fb78fb92da21120d9b15ecf993ea90fe00cd4fe57dae5eb9ce94c`; select the ID belonging to the exact recovered
document rather than assuming hashes are interchangeable.

Although Czech venues use `www.opentable.com`,
the frontend’s TLD mapping selects `databaseRegion: "NA"`, not `EU`, for `.com`. The mapping should be reconfirmed against the
current bundle during any future implementation.

Other recovered read operations include:

| Operation | Purpose |
|---|---|
| `RestaurantsAvailability` | Single-day availability for one or more restaurant IDs. Two bundled variants exist. |
| `RestaurantMultiDayAvailability` | Multi-day slots plus a `noAvailability` alias and diagnostic messages; the best prospective watcher operation. |
| `PrivateDiningMultiDayAvailability` | Private-dining inventory. |
| `BookingValidateSlotStatus` | Pre-booking validation of one slot; not needed for passive polling. |

The frontend advertises a sequential request budget in its page metadata
(`concurrentRequests: 1`, `rateLimit: 6` on the archived profile). No successful live rate
test was performed.

## Bundle-derived response contract

The multi-day operation selects this general shape:

```text
availability[]
  restaurantId
  restaurantAvailabilityToken
  availabilityDays[]
    dayOffset
    noTimesReasons[]
    slots[]
      isAvailable
      timeOffsetMinutes
      slotHash
      pointsType / pointsValue
      experienceIds[]
      slotAvailabilityToken
      attributes[]
      type
      seating/experience/access-rule metadata
noAvailability[]
  availabilityDays[]
    noTimesReasons[]
    earlyCutoff
    sameDayCutoff
restaurantsStandardMessages[]
restaurantBlockedDayMessages[]
```

The client treats slots as usable only when `noTimesReasons` is empty. Recovered reason values are
`BlockedDay`, `SameDayCutoff`, `AboveMaxPartySize`,
`BelowMinPartySize`, and `BlockedAvailability`. Human-readable explanations come from the
companion message fields. These parsing rules come from shipped frontend
code, not a successful Czech response.

### Slot-time arithmetic

`date` and `time` are
restaurant-local wall-clock values. `timeOffsetMinutes` is relative to the requested **date-and-time
anchor**, not midnight, and can be negative for slots earlier than the
requested time:

```text
slot local time = requested date/time + dayOffset days + timeOffsetMinutes minutes
```

The restaurant timezone offset in SSR state is display metadata; the
frontend performs local wall-clock arithmetic rather than converting the
slot through UTC. Scalar nullability and several field types still need
confirmation from a real response.

## Restaurant discovery and experiences

An archived Prague SSR page supplied 13 usable slug-to-restaurant-ID
pairs, including GamberoRosso (`187338`, slug
`gamberorosso-prague-2`). That capture
represented only one 14-restaurant module from a metro then reporting 75
restaurants; it is not a complete or current Czech catalog.

No anonymous restaurant-search/list GraphQL operation was found.
Additional listing modules are server-side aggregated, while arbitrary
slug-to-ID resolution depends on the same protected profile/landing
pages. This is a second blocker after CSRF.

Experience descriptions and price bands were found in profile SSR state,
not a standalone JSON operation. Experience reservation availability
opens an HTML iframe at `/booking/experiences-availability`; no anonymous JSON pricing feed was established.

## Bundle-derived slot deep link

The current frontend builds validation links in this form:

```
https://www.opentable.com/book/validate
    ?rid=187338
    &d=2026-12-12T19%3A00%3A00
    &sd=2026-12-12T19%3A00%3A00
    &p=2
    &hash=<slotHash>
    &avt=<slotAvailabilityToken>
    &st=Standard
```

Depending on the slot, it also adds points, experience IDs, correlation
ID, table-category parameters, and mandatory-seating flags. A separate
link is produced for each table category. This builder was recovered
from the bundle but could not be exercised against a live slot.

## Revalidation checklist

Do not implement this provider on the strength of the recovered schema
alone. A future attempt first needs one successful, ordinary
profile-page response from the deployment environment. Only then should
it verify:

1.  Extract a genuine CSRF token and restaurant ID from that response.
2.  Replay the exact persisted operation in the same cookie session.
3.  Record real slot JSON, scalar nullability, empty-day behavior, and
    advance-window limits.
4.  Determine whether the CSRF token is cookie-bound and how long the
    session remains usable.
5.  Recheck the persisted document ID, `databaseRegion`, deep link, and Prague venue discovery.
6.  Measure a conservative serial polling rate without triggering
    Akamai.

Until those checks pass, OpenTable should remain unregistered and
undocumented as a supported SeatGoblin provider. Adding a runtime TLS
dependency alone would not address the observed 403 wall.
