---
layout: docs
kind: provider
label: Pocket Concierge
checkout: true
summary: "Curated high-end restaurants in Japan, sold by course. Checkout uses your account's default card."
title: "Pocket Concierge availability monitor and booking"
description: "Watch Pocket Concierge restaurants for instant and waitlist seats, filter by course, meal and price, and book with the card on your account."
permalink: /providers/pocketconcierge/
---

# Pocket Concierge

## Shop

`shop` is the restaurant URL, or its numeric id with `"provider": "pocketconcierge"`:

```json
{
  "shop": "https://www.pocket-concierge.jp/restaurants/245550",
  "partySize": 2,
  "course": "123456",
  "targets": [{ "date": "2027-01-15" }],
  "filter": { "meal": "dinner", "maxPrice": 30000, "waitlist": false }
}
```

| Field | Meaning |
|---|---|
| `course` | Optional. Watch only this course id; checkout books it too. `seatgoblin-cli ops venues get` lists the ids. |

Times are `Asia/Tokyo` unless the shop sets `timezone`.

`filter.meal` matches the course's service type (`lunch`, `dinner`). `filter.maxPrice` is the course price per guest in yen. `filter.waitlist: false` drops waitlist seats.

## Seats

A time can be offered two ways, and each alerts on its own:

- **Instant.** Book it and the seat is yours.
- **Waitlist.** A request the restaurant may decline. Alerts are yellow.

With `course` set, a silent answer says nothing about the restaurant's other courses, so it never marks a seen seat gone.

One request per restaurant and date in each cycle covers every party size.

## Checkout

Needs a saved sign-in:

```bash
PC_EMAIL=you@example.com PC_PASSWORD=... bun tools/login.mjs --provider pocketconcierge
```

No account yet? `--signup` creates one over HTTP, and `--confirm <token>` finishes it with the token from the confirmation email. Rapid signups from one IP can be challenged by Akamai.

1. Read availability again and find the seat by start time and course. If it is no longer public, look in the restaurant's secret seats, which are often released close to the date.
2. Take the account's default card, skipping expired ones. SeatGoblin never adds or changes a card.
3. Read the course, price and cancellation terms. Without `pay`, post them and stop; the summary says "no default card" if there is none.
4. With `pay` and no default card, stop: exit 4, nothing sent.
5. Create the reservation. Only an answer with a reservation id counts as booked.

## Endpoints

Everything is one GraphQL endpoint, `POST https://www.pocket-concierge.jp/graphql`, with the site as `Origin`.

| Operation | Auth | Used for |
|---|---|---|
| `availabilitySearch(venueId, date)` | none | Watching. Returns `ReservableAvailability` (instant) and `WaitlistableAvailability` entries with course, service type and price. |
| `secretAvailabilitySearch(venueId)` | sent with the session | Checkout's second look. |
| `creditCardSearch` | session | The default card. |
| `reservationCreate(input)` | session | Booking. |
| `SearchProperties`, `venuesSearch`, `venue(id:)` | none | `ops` catalogue: areas and cuisines, search pages of up to 50, venue detail with courses. |

Course ids differ by language, so every read asks in Japanese, as the watcher does; names come back in Japanese. An unpublished venue has no public page and can be watched only by numeric id. What was verified about the catalogue is in [the probe notes]({{ '/research/pocketconcierge-catalogue/' | relative_url }}).
