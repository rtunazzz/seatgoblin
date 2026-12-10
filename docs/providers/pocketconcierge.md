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

SeatGoblin reports them as separate alerts because they are separate actions, not two views of the same seat. An optional course filter narrows a restaurant to one menu.

There is also `secretAvailabilitySearch(venueId)`: seats held back from the public list, typically released close to the date. That is where a restaurant that has looked full for weeks suddenly has a 19:30.

## Why seats reappear

Cancellation terms are explicit here — commonly 50% from three business days out and 100% from one — so the useful cancellations cluster just before the first cutoff. Because a booking is usually a course rather than a table, a cancellation frees an exact seat at an exact time, which is what makes the alert actionable rather than aspirational.

## What SeatGoblin does

It polls `availabilitySearch` per venue and date, keeps the sessions your party size accepts, and alerts on each new one. With checkout enabled, `prepare` re-reads availability, matches the seat by start time and course, falls back to the secret list when the public one no longer has it, pulls the default card and the restaurant's cancellation terms, and shows you the price and policy before anything is charged.

`confirm` sends `reservationCreate`. Waitlist seats are refused. A missing or expired session exits `3` before any write.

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

Pocket Concierge is the only provider whose availability carries a price and a service type, so `filter.maxPrice` and `filter.meal` work here and are rejected elsewhere at startup.