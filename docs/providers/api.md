---
layout: default
title: "Provider APIs: endpoints each platform exposes"
description: "The HTTP endpoints SeatGoblin calls per platform — TableCheck timetable and catalogue, Tabelog calendar, Pocket Concierge GraphQL, Hot Pepper stock, Resy find, Dish Cult widget API, the RestaurantWeek GraphQL API, and Nesnězeno offer inventory — with method, auth, and what each returns."
permalink: /providers/api/
---

# Provider APIs

Every provider below is plain HTTP. This page is the reference for what each one exposes — the exact endpoint, the auth it needs, and the shape of the answer. It is the detail behind the per-provider notes, not a second config manual.

## TableCheck

**Availability — anonymous, legacy first.**

```
GET /<locale>/shops/<slug>/available/timetable
    ?reservation[start_date]=YYYY-MM-DD
    &reservation[num_people_adult]=N
```

`data.slots[date][epoch] = { available, seconds, meal }`. `available: true` is bookable; `rr_available` is a request, not a seat. `num_people_adult` is required — without it the endpoint answers `{"status":"disabled"}`. Some storefronts return a rolling 7-day window, so dates are requested one at a time.

**Catalogue — anonymous, read by `tools/ops.mjs`.**

```
GET https://production.tablecheck.com/v2/shop_search?shop_universe_id=…&per_page=…&search_after=…
GET https://production.tablecheck.com/v2/shops/<slug>?locale=<locale>
```

Search covers one public catalogue and pages through an opaque `search_after` cursor; a venue outside the catalogue is absent from search but resolves in the detail. The old cuisine and autocomplete endpoints are gone.

Only that `disabled` answer triggers verified v2 detection:

```
GET  https://production.tablecheck.com/v2/shops/<slug>?locale=<locale>
POST https://production.tablecheck.com/v2/hub/availability_calendar_v2
     {"shop_id":"<stable _id>","locale":"<locale>","start_at":"<UTC>","num_people":N}
```

Metadata must explicitly say `booking_page_mode: "v2"`; `both` is unsupported. Normal positives are `availability_calendar.data[localDate][utcTimestamp].is_available === true`; validated `alternate_timeslots` are also positive evidence. Normal and alternate off-grid timestamps are retained and deduplicated. A response has nine half-hour normal slots around its anchor and fragments for many dates, which are reused only within one sequential, cycle-local queue. Six anchors are used for an ordinary unbounded day, but neither that scan nor alternates prove exhaustive coverage: every hub result is explicitly partial. A continued target-date omission is partial coverage, not empty or unreleased. Malformed and unsuccessful responses are errors. Hub slots are monitoring-only and have no meal or course/menu filtering.

**Legacy checkout — anonymous, then held by session cookies.**

```
GET  /<locale>/shops/<slug>/reserve          → form, courses, questions
GET  /<locale>/shops/<slug>/menu_items       → courses for date + party
POST /<locale>/shops/<slug>/reserve/create   → 302 /reserve/review, ~5 min hold
GET  /<locale>/shops/<slug>/payment_gateways_v2?brand=visa → gmo, public key, is_3ds
PUT  /reserve/review                          → submit tokenized card
POST /<locale>/shops/<slug>/reserve/expire    → release the hold
```

The review URL is session-bound: a clean browser is redirected back to `/reserve`. Card data is tokenized client-side with the gateways' public key (`src/gmo.mjs`); no secret is involved.

## Tabelog

**Availability — anonymous with a Cloudflare session cookie.**

```
GET /en/booking/calendar/initial_vacancy?rst_id=<id>                    → every date, ~82 days
GET /en/booking/calendar/find_vacancy?rst_id=<id>&svd=YYYYMMDD&svps=N   → open times
```

The date list is also served on the bare Japanese path (`/booking/calendar/initial_vacancy`), and the two lists are not identical; the client merges them. Statuses `0`/`3`/`4` mean nothing is bookable online and are reported as no slots, never as "sold out". The client warms a session from the restaurant page, re-warms on `403`, spaces requests 1.5 s apart, and attaches a saved cookie when one exists. The Japanese vacancy call is throttled per IP, not per account, so a saved cookie does not unlock it.

**Booking — email code, no password.** The chain is documented in [Auto-checkout notes](../auto-checkout/) because the last step is unverified.

## Pocket Concierge

**One GraphQL endpoint, `POST /graphql`** (site origin required in `Origin`).

| Operation | Kind | Auth |
|---|---|---|
| `availabilitySearch(venueId, date)` | query | anonymous |
| `secretAvailabilitySearch(venueId)` | query | anonymous |
| `userLogin` | mutation | email + password |
| `creditCardSearch` | query | session |
| `reservationCreate(input)` | mutation | session |

`availabilitySearch` returns `ReservableAvailability` (instant) and `WaitlistableAvailability` (waitlist) as separate entries. The course node carries `serviceType`, `fixedPrice`/`costPerGuest`, and the course id, supporting `filter.meal` and `filter.maxPrice` for this provider. Session auth is the returned `access-token` / `uid` / `client` / `expiry` tuple plus the browser cookies and `x-csrf-token`.

## Hot Pepper

**Seats — anonymous, XMLHttpRequest shape.**

```
GET /CSP/imrCourseCalendar/ajaxCourseFullDateStock
    ?SP=<shop>&RDT=YYYYMMDD&CN=<course>&CB=&RTM=HHMM&RPN=<party>
```

Returns the seat cards as an HTML fragment; `<li>` with a seat type and a `/yoyaku/reserve/<date>_<time>_rpn<party>_cno<course>_rsi<seat>/` link, or `seatListNotFoundTitle` for "none". One request per time.

**Arrival times — anonymous.**

```
GET /str<shop>/yoyaku/   → <select id="RTM"> options are the bookable times
```

**Calendar — anonymous, date-level only.**

```
GET /CSP/psi060/ajaxCalendar?CDT=YYYYMM&RPN=<party>&RTM=&SP=<shop>
```

An HTML fragment with two month tables, each titled with its own `YYYY年 M月`. Each day is `<p class="cellNumber">D</p><p class="cellMark…">M</p>`: ◎ instant booking, □ request booking, TEL phone-only, × not bookable, 休 day off; a past day carries no mark. An empty `RTM` gives the best mark across arrival times. A month outside the booking window is answered with the current one, so days are keyed by the month in each table's title, never by the month requested. It does not carry times; the watcher reads it once a minute per shop, party size, and month and skips 休 and TEL dates.

## Resy

**Availability — anonymous with the public client key.**

```
GET /4/find?lat=0&long=0&day=YYYY-MM-DD&party_size=N&venue_id=<id>
    Authorization: ResyAPI api_key="<public key>"
```

Slugs resolve through `POST /3/venuesearch/search`. Tokyo venues report `source: TableCheck` and return no slots; use the `tablecheck` provider there.

**Booking — needs a session token.**

```
POST /3/details → short-lived book_token, cancellation policy, payment type
POST /3/book    → x-resy-auth-token and, when the venue charges, struct_payment_method
```

`/3/auth/*` returns 500 to a scripted login from this box, so a real account is still required to verify it end to end.

## Dish Cult

**Availability — anonymous, on ResDiary's widget API.**

```
GET /api/Restaurant/<microsite>/Setup?date=YYYY-MM-DD&channelCode=ONLINE
GET /api/Restaurant/<microsite>/AvailabilitySearch
    ?date=YYYY-MM-DD&covers=N&channelCode=ONLINE&areaId=0&availabilityType=Reservation
```

Host: `booking.resdiary.com`. `Setup` carries the party limits, the service windows, and the currency and is read once per shop; `AvailabilitySearch` answers the whole day in `TimeSlots`, each with a restaurant-local `TimeSlot` time, a standard-availability flag, and any `AvailablePromotions`. An empty `TimeSlots` is an empty day; an unknown slug is a 500. No login and no booking; see [Dish Cult](../dishcult-research/).

## RestaurantWeek

**One GraphQL endpoint, `POST /graphql`** on `api.restaurant-week.cz`, anonymous.

| Operation | Purpose |
|---|---|
| `currentFestivalEdition(code: rw)` | the edition on sale |
| `festivalEditionRestaurants(festival_edition_id, first, after)` | the edition's catalog over every region, read to the restaurant's row; none means not published |
| `slots(reservables, dates)` | the day's slot grid with the party sizes each slot holds |

Most failures arrive as HTTP 200 with an `errors` array, so the provider checks that array before the status. No login, no voucher purchase, no reservation; see [RestaurantWeek](../restaurantweek-research/).

## Nesnězeno

**Offer inventory — anonymous, unfiltered reads.**

```
GET https://api.service.munch.eco/v1/products/discover
    ?latitude=N&longitude=N&radius=N&page=N&per_page=1000
GET https://api.service.munch.eco/v1/products?channelId=<id>&page=N&per_page=1000
```

Discovery returns ordinary `Product` rows plus `Channel` rows. Every discovered
or previously known channel is read so channel-only inventory and zero-stock
baselines are included. Only valid, unended CZK rows are normalized. Prices
arrive in minor units; identity is `(id, pickup_date, pickup_intervals)` and the
public link is `/product/<slug>`. Pagination follows `total_found`; 429/503
responses propagate `Retry-After`. No checkout; see [Nesnězeno](../nesnezeno-research/).
