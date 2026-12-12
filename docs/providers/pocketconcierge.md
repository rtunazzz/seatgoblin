---
layout: default
title: "Pocket Concierge Monitor & Booking: Instant Seats"
description: "A Pocket Concierge monitor over its GraphQL availability query, with optional booking on the default card — instant versus waitlist sessions, secret seats, and cancellation terms."
permalink: /providers/pocketconcierge/
faq:
  - q: "What is a secret seat on Pocket Concierge?"
    a: "A seat that is not on the public availability list yet, usually released close to the date. SeatGoblin checks the secret list too when a prepared booking no longer finds the seat publicly, rather than assuming it vanished."
  - q: "Can it join a waitlist?"
    a: "It alerts you, but it will not book a waitlist seat. Instant confirmation and waitlist are different actions, and the checkout path refuses the waitlist one."
  - q: "Does booking add a card?"
    a: "No. It uses the default card already on the account and never adds, changes, or promotes one. If the account has no card, the booking stops before it starts."
---

# Pocket Concierge monitor

Pocket Concierge is a curated booking service for high-end restaurants, mostly in Tokyo and Kyoto, where the booking usually carries a course, a price, and a cancellation policy rather than a simple table. Its inventory is served by one anonymous GraphQL endpoint, which makes it the most complete integration in SeatGoblin: it can monitor and book.

## How the inventory works

`availabilitySearch(venueId, date)` returns two different things under one time:

- **`ReservableAvailability`** — instant confirmation. Book it and the seat is yours.
- **`WaitlistableAvailability`** — a request. The restaurant may or may not accept it.

SeatGoblin reports them as separate alerts because they are separate actions, not two views of the same seat. An optional course filter narrows a restaurant to one menu; its answer is then filtered coverage, so its seats alert but its silence never marks a seat on another course gone.

There is also `secretAvailabilitySearch(venueId)`: seats held back from the public list, typically released close to the date. That is where a restaurant that has looked full for weeks suddenly has a 19:30.

## Why seats reappear

Cancellation terms are explicit here — commonly 50% from three business days out and 100% from one — so the useful cancellations cluster just before the first cutoff. Because a booking is usually a course rather than a table, a cancellation frees an exact seat at an exact time, which is what makes the alert actionable rather than aspirational.

## The anonymous catalogue

The same GraphQL endpoint answers three catalogue queries with guest headers only (`x-auth-origin: GUEST_ORIGIN`; no cookie, CSRF token, or credential):

- `SearchProperties` returns `areas` and `cuisines`, each `{id, name}`. Their ids are the same in every locale; only the names are translated.
- `venuesSearch` takes `paginationInput {page, limit}`, `areaIds`, `cuisines`, and `keyword`, and returns `collection` plus `metadata {totalCount, totalPages}`.
- `venue(id:)` returns one venue with its `courses` when asked for `PartialVenueWithCourses`.

What was verified on 2026-12-10:

- **Pagination follows the requested page.** One request returns one page. Continuation uses the page that was asked for and `metadata.totalPages`; `metadata.currentPage` is neither requested nor trusted. A page past the end returns an empty collection with the totals intact.
- **An unknown venue is an error, not a null.** `venue(id:)` answers a GraphQL error with code `NOT_FOUND_ERROR`. Any other GraphQL error, a block, or a non-JSON body is a failure; none of them is read as an empty result.
- **Course ids depend on the locale.** The same course has different ids under `accept-language: ja` and `en`, and the watcher and the booking flow request Japanese. Catalogue reads therefore keep the Japanese locale, so a course id from `venues get` is one the watcher's availability can show. Venue names come back in Japanese for the same reason.
- **An unpublished venue has no public page.** `isPublished: false` venues are addressed by `limitedScopeUrlHash`, a 64-character hex value that `venue(id:)` also accepts as `id`. `/restaurants/<hash>` returns 404, so SeatGoblin reports these venues with a `null` URL. The watcher parses no hash, so it can select such a venue only by its numeric id; whether an unpublished venue has public availability was not verified, and SeatGoblin does not check `isPublished` when it reads availability.
- Not verified, so not used: `orderBy`, `venueTypes`, `ids`, `seatingTypes`, `serviceTypes`, and how `keyword` matches (substring or token).

`operations` in `src/pocketconcierge-catalogue.mjs` supplies the read-only handlers for the operations CLI ([operations CLI]({{ site.baseurl }}/cli/)). They use only the three queries above and the public availability query. Flags and output are the CLI's; what follows is specific to this provider:

- Filter names resolve against the English property list, while venue and course reads keep the Japanese locale, so a course id from `venues get` is one the watcher can show.
- An availability `price` is the course's price per guest in yen, and `cancellationFee` is `null`.
- A session `startTime` must be a full timestamp with its offset and real calendar components. They are checked on the instant the epoch is derived from, because `Date` reads `2026-02-30` as March 2. The offset takes the range ISO 8601 gives it, an hour from `00` to `23` and a minute from `00` to `59`; this is the grammar's range and not a provider rule. A fraction of a second is read by its first three digits, as `Date` reads it and as the booking flow's seat match therefore expects; the whole fraction read as a decimal number would round `.9999999999` into the next second or day. Its `epoch` and `time` are both derived from that instant in `Asia/Tokyo`, and a session that starts on another local date than the one requested makes the whole response invalid.
- A session's `course` is nullable: a seat sold without one is a valid slot. A course that is present has a numeric string `id`; its `name`, `serviceType`, `fixedPrice` and `costPerGuest` are nullable. Each one is checked, also a price that is not the one reported, and a value of another type makes the whole response invalid. `venues get` applies the same rule to a venue's courses. No schema document was read for this. The rule follows the venue detail fixture, where `costPerGuest` is `null`, and the watcher, which accepts a session without a course.
- A session has a `__typename` of `ReservableAvailability` or `WaitlistableAvailability` and integer `minPartySize` and `maxPartySize`. Its `seatingType` is a string, or absent or null: the query asks only a reservable seat for one. Anything else makes the whole response invalid, whatever filter would have left the session out. The watcher reads a session through the same parser as the CLI, so it fails a poll on such a session instead of leaving it out, and also on a session that starts on another local date than the one requested, instead of reporting it under the requested date.
- Every venue field that is projected is checked the same way: a present field of another type makes the whole response invalid, and a venue is never returned with such a field as `null` or `[object Object]`. This covers the venue id, name, area, prefecture, town, cuisines and price ranges, and in the detail the blurb, address, coordinates, phone number, business hours, holidays, stations, website and courses.
- A `venuesSearch` collection longer than the 50 records requested makes the response invalid; it is never truncated.

## What SeatGoblin does

It polls `availabilitySearch` once per venue and date in each cycle, keeps the sessions each watched party size accepts, and alerts on each new one. With checkout enabled, `prepare` re-reads availability, matches the seat by start time and course, falls back to the secret list when the public one no longer has it, pulls the default card and the restaurant's cancellation terms, and shows you the price and policy before anything is charged.

`confirm` sends `reservationCreate`. Waitlist seats are refused. A response without a reservation id is not treated as a confirmation.

## Status

**Monitoring and booking are both live.** Booking uses the card already on file; there is no card form and no way to change it from here. Account signup is HTTP too, with an emailed confirmation link.

## Config

```json
{
  "provider": "pocketconcierge",
  "shop": "https://www.pocket-concierge.jp/restaurants/245550",
  "partySize": 2,
  "targets": [{ "date": "2026-12-20" }],
  "filter": { "meal": "dinner", "maxPrice": 15000 }
}
```

Pocket Concierge availability carries both a price and a service type, so this provider supports `filter.maxPrice` and `filter.meal`.
