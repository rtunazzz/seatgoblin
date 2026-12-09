---
layout: default
title: "Pocket Concierge provider"
description: "How SeatGoblin watches and books Pocket Concierge restaurants: the anonymous GraphQL availability query, instant versus waitlist sessions, and the reservation mutation."
permalink: /providers/pocketconcierge/
---

# Pocket Concierge

Pocket Concierge serves its inventory over one anonymous GraphQL endpoint, `POST https://www.pocket-concierge.jp/graphql`. The watcher asks `availabilitySearch(venueId, date)` for a date and keeps the sessions this shop accepts for your party size.

Two kinds of session appear, and the alert says which: `ReservableAvailability` is instant confirmation, `WaitlistableAvailability` is a waitlist. They are separate alerts for the same time, because they are different actions. An optional `course` id narrows the shop to one course.

## Booking

`prepare` re-reads `availabilitySearch`, matches the seat by start time and course, and falls back to `secretAvailabilitySearch` when the public list no longer has it. It uses the default card on file — it never adds or changes a card — and the alert shows the course price and the restaurant's cancellation policy before `--pay`.

`confirm` sends `reservationCreate`. Waitlist seats are refused, not joined. Login is HTTP: `PC_EMAIL` / `PC_PASSWORD` with `tools/login.mjs`, or `--signup` then `--confirm <token>` from the emailed confirmation link. Akamai occasionally challenges rapid account creation from one IP; normal login is unaffected.

## Config

```json
{ "provider": "pocketconcierge", "shop": "https://www.pocket-concierge.jp/restaurants/245550", "course": "12345", "partySize": 2 }
```