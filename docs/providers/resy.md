---
layout: docs
kind: provider
label: Resy
checkout: true
summary: "The large US platform, also in London and other cities. Checkout books with your Resy sign-in."
title: "Resy availability monitor and booking"
description: "Watch Resy venues for open tables and book them with your Resy session and saved card."
permalink: /providers/resy/
---

# Resy

## Shop

`shop` is the venue URL, or its numeric id with `"provider": "resy"`:

```json
{
  "shop": "https://resy.com/cities/new-york-ny/venues/your-venue",
  "partySize": 2,
  "timezone": "America/New_York",
  "targets": [{ "days": 14, "after": "18:00" }]
}
```

Resy has no home timezone. Set the top-level `timezone` to the venue's: a shop's own `timezone` does not move the [poll window]({{ '/configuration/#polling' | relative_url }}). No filter beyond `minNoticeHours` applies; every Resy seat is instant.

**Tokyo venues on Resy are TableCheck inventory and never return a table.** Watch them with the [TableCheck provider]({{ '/providers/tablecheck/' | relative_url }}).

## Checkout

Needs a saved sign-in:

```bash
RESY_EMAIL=you@example.com RESY_PASSWORD=... bun tools/login.mjs --provider resy
```

1. Get a short-lived book token and the cancellation policy for the slot. Without `pay`, post them and stop.
2. Book with the token. A venue that charges a deposit or fee needs `RESY_PAYMENT_METHOD_ID`, the id of a card already saved on your Resy account; without it, nothing is sent and the checkout exits 4.
3. Only an answer with a reservation id counts as booked.

Booking has not been tested end to end with a real account. Run it once by hand before you rely on it.

## Endpoints

All on `https://api.resy.com`, with `Authorization: ResyAPI api_key="<key>"`. The key is the public one Resy's own site sends; `RESY_API_KEY` replaces it if it rotates.

```
GET  /4/find?lat=0&long=0&day=YYYY-MM-DD&party_size=N&venue_id=<id>   tables for one day
POST /3/venuesearch/search                                           slug to venue id
GET  /3/venue?id=<id>                                                venue detail
POST /4/auth/password                                                sign-in
GET  /3/details?config_id=<token>&day=…&party_size=N                 book token, policy, payment
POST /3/book                                                         book_token, struct_payment_method
```

Booking calls add `x-resy-auth-token` from the saved session. Search returns its first 20 hits with no cursor, and `/3/venue?slug=` is refused, so `ops venues get --slug` reports `VENUE_LOOKUP_LIMITED` when a full first page has no exact match. A 429 pauses Resy for at least five minutes. Each cycle asks `/4/find` once per venue, date and party size, however each shop's link names the venue or whatever time zone it sets.
