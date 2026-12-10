---
layout: default
title: "Resy Monitor & Auto-Booking: Availability Alerts"
description: "A Resy monitor over the /4/find API with optional booking from a saved payment method — venue slug resolution, book tokens, and why Tokyo venues are TableCheck inventory."
permalink: /providers/resy/
faq:
  - q: "Why does a Tokyo venue show no availability on Resy?"
    a: "Because Resy is a distribution channel for TableCheck there, not an independent system. All 286 Tokyo venues report TableCheck as the source and return no first-party slots. Use the TableCheck provider with the same restaurant instead."
  - q: "Does booking need a card in SeatGoblin?"
    a: "No card is entered. If the venue charges a deposit or cancellation fee, booking needs RESY_PAYMENT_METHOD_ID naming a card already saved on the Resy account."
  - q: "Is the Resy integration verified?"
    a: "Availability is verified live. Booking calls the right endpoints with a session token, but the login path could not be tested end to end without a real account, so treat it as best-effort until you run it once."
---

# Resy monitor

Resy is the large US booking platform (New York, Los Angeles, London, and others) with a public availability API behind a client key. It answers over plain HTTP, which makes it a normal shop in SeatGoblin — availability, booking, and alerts all work without a browser.

## How the inventory works

```
GET /4/find?day=YYYY-MM-DD&party_size=N&venue_id=<id>
    Authorization: ResyAPI api_key="<public client key>"
```

The response groups slots by venue, each with a time, a party range, and a configuration token that identifies the seating. Venue slugs resolve through `POST /3/venuesearch/search`, so a pasted `resy.com` URL works. Search returns at most the first 20 hits; the operations CLI exposes that limit explicitly and does not invent a pagination cursor. `GET /3/venue?slug=<slug>` was anonymously probed on 2026-12-10 and rejected with HTTP 400 (`id: missing`), so a full search page without an exact slug is an inconclusive lookup, not proof of a missing venue.

Numeric venue details use anonymous `GET /3/venue?id=<id>`. Its detail shape differs from search: timezone, price range, and cuisine come from `locale.time_zone`, `price_range_id`, and `type`, respectively.

The key is an application identifier, not a user secret: it is sent by the public site. It can still rotate, so it is overridable with `RESY_API_KEY`.

The read-only operations CLI uses only venue search, numeric venue details, and `/4/find`. It requires an exact slug match, rejects duplicate exact matches, projects unknown venue fields as `null`, and strips configuration and booking tokens from slot output. It never calls `/3/details` or `/3/book`.

## Tokyo is not Resy inventory

This is the one thing worth knowing before configuring a Japanese restaurant. Resy's Tokyo catalogue is TableCheck inventory exposed through Resy: 286 venues, every one reporting `source: TableCheck`, and `/4/find` returns zero slots for all of them. Watching Tokyo on Resy silently watches nothing. Use the `tablecheck` provider with the restaurant's TableCheck slug.

Resy's own markets — New York, London, and the rest — behave normally and return real first-party availability.

## Why seats reappear

Resy shows cancellations instantly, and venues with a deposit or a cancellation fee typically see releases just before that fee starts. The slot's configuration token is short-lived: it identifies a specific seating and is only good for a few minutes, which is why the checkout takes the token from `/3/details` and confirms immediately.

## What SeatGoblin does

It polls `/4/find` per venue and date, filters by party size, and alerts on new times. With checkout enabled it calls `/3/details` for a `book_token` and the cancellation policy, then `/3/book` with the session's auth token. When the venue charges a fee, `RESY_PAYMENT_METHOD_ID` must name a saved card. Only a response carrying a reservation id counts as booked.

## Status

**Availability is verified live. Booking is implemented but unverified end to end** — the login endpoints need a real account, and a bogus one returns `500`, so there is no way to tell "wrong password" from "wrong request" without one.

## Config

```json
{
  "provider": "resy",
  "shop": "https://resy.com/venues/87134",
  "partySize": 2,
  "targets": [{ "date": "2026-12-12" }]
}
```

A numeric venue id works as well as the URL.