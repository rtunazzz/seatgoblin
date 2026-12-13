---
layout: docs
kind: provider
label: Nesnězeno
checkout: false
summary: "Discounted surplus food in Czechia (Munch). Alerts on new and restocked offers near a point, not tables."
title: "Nesnězeno discounted-offer monitor"
description: "Get Discord alerts for new and restocked Nesnězeno (Munch) offers around a location."
permalink: /providers/nesnezeno/
---

# Nesnězeno

Nesnězeno sells surplus food at a discount for pickup in a time window. SeatGoblin watches an area for offers, not a restaurant for tables.

## Shop

`shop` is `latitude,longitude`, or a `shop.nesnezeno.eco` URL with `latitude` and `longitude` in its query. There are no dates:

```json
{
  "shop": "50.0755,14.4378",
  "name": "Near home",
  "radius": 3,
  "targets": [],
  "filter": { "maxPrice": 100 }
}
```

| Field | Meaning |
|---|---|
| `radius` | Kilometres around the point. Default 10, at most 300. |

`targets` must be empty or left out; `partySize` is ignored. `filter.maxPrice` is in CZK. No other filter applies. Pickup times are `Europe/Prague` unless the shop sets `timezone`.

## Alerts

The first complete scan of an area is a silent baseline. After that, a new offer, the same offer on a new pickup day or window, or a stock increase alerts. A stock decrease or sellout stays quiet. A dry run never saves a baseline. Removing an area from the config forgets it, so adding it back starts a new silent baseline.

The alert shows the vendor, stock, price and discount, pickup window, and a link. You buy the offer yourself; SeatGoblin never claims or reserves one. Prices exclude the service fee added at checkout.

There is no vendor or category filter yet, so a few small areas beat one large one.

## Limits

`poll.seconds` must be at least 60, and faster bursts are held at 60. One scan reads the area's offers, then every shop that only lists its offers in its own channel.

## Endpoints

On `https://api.service.munch.eco/v1`, anonymous:

```
GET /products/discover?latitude=N&longitude=N&radius=N&page=N&per_page=1000
GET /products?channelId=<id>&page=N&per_page=1000
```

Discovery returns `Product` rows and `Channel` rows. Each channel seen is remembered and read on every scan, so shops that only sell through their channel are covered. Only CZK rows count. Prices are in haléř (divided by 100). An offer is identified by its id, pickup date and pickup window, because ids are reused across days. The public link is `https://shop.nesnezeno.eco/product/<slug>`. A 429 or 503 honours `Retry-After`. The full probe is in the [research notes]({{ '/research/nesnezeno/' | relative_url }}).
