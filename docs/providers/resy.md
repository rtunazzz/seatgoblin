---
layout: default
title: "Resy provider"
description: "How SeatGoblin watches Resy availability over HTTP, resolves venue slugs, and books with a saved payment method — and why Tokyo venues belong on TableCheck."
permalink: /providers/resy/
---

# Resy

Resy answers availability from `GET api.resy.com/4/find` with a public client key, so a venue is a normal HTTP shop:

```json
{ "provider": "resy", "shop": "https://resy.com/cities/tokyo-japan/venues/example", "partySize": 2 }
```

A numeric venue id works too. URL slugs resolve through `venuesearch/search`.

## Tokyo is TableCheck

In Tokyo, Resy is a TableCheck distribution channel: its 286 Tokyo venues all report `source: TableCheck` and return no first-party slots from `/4/find`. Use the `tablecheck` provider with the same restaurant's TableCheck slug instead. Resy's own inventory (New York, London, and others) works normally.

## Booking

`prepare` calls `/3/details` for a short-lived `book_token` and the cancellation policy; `confirm` posts it to `/3/book`. If the booking requires a payment method, `RESY_PAYMENT_METHOD_ID` must name an existing saved card.

Set `RESY_API_KEY` if Resy rotates the public client key; it is an app identifier, not a account secret.

## Signing in

`RESY_EMAIL` / `RESY_PASSWORD` with `tools/login.mjs --provider resy`. Signup itself needs a phone number and a captcha, so an existing account is the practical path.