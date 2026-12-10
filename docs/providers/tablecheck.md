---
layout: default
title: "TableCheck Watcher: Shop Slugs, Timetable, and Caveats"
description: "How SeatGoblin reads TableCheck availability: shop slugs, the public timetable JSON, and the storefront variants that need an adapter."
permalink: /providers/tablecheck/
---

# TableCheck

TableCheck is the default provider: `provider` may be omitted, and `shop` is the slug from the restaurant URL (`https://www.tablecheck.com/en/shops/<slug>/reserve`).

The watcher reads the public timetable JSON the booking page itself uses; no login, API key, or browser is needed to watch. The endpoint, parameters, response shape, party-size requirement, and the rolling-window trap are documented once in [TableCheck availability API]({{ site.baseurl }}/tablecheck-availability-api/).

## Caveats

- Some storefronts answer from a newer `availability_v5` API instead of `available/timetable`. Those return disabled or unexpected JSON and need an adapter in `src/tablecheck.mjs`.
- A shop's window is not always the same length. SeatGoblin requests each target date separately, so a shifted window cannot hide a date.
- `available: true` is bookable. `rr_available` is a request, not a seat, and is ignored.
- Checkout is optional and uses the common storefront's reserve form; see [Auto-checkout notes]({{ site.baseurl }}/auto-checkout/).

## Config

```json
{ "provider": "tablecheck", "shop": "your-shop-slug", "partySize": 2, "targets": [{ "date": "2026-12-20" }] }
```

Every request this provider exposes is listed in [Provider APIs]({{ site.baseurl }}/providers/api/). Set it up with the [README](https://github.com/rtunazzz/seatgoblin#readme); see the [other platforms]({{ site.baseurl }}/providers/) or the [monitor overview]({{ site.baseurl }}/) for the alert flow.
