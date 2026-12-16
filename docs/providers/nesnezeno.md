---
layout: docs
kind: provider
label: Nesnězeno
checkout: false
summary: "Discounted surplus food in Czechia (Munch). Alerts on new and restocked offers near a point, not tables."
title: "Nesnězeno discounted-offer monitor"
description: "Get alerts for new and restocked Nesnězeno (Munch) offers around a location."
permalink: /providers/nesnezeno/
---

# Nesnězeno

Nesnězeno sells surplus food at a discount for pickup in a time window. SeatGoblin watches an area for offers, not a restaurant for tables.

## Shop

`shop` is `latitude,longitude` with `"provider": "nesnezeno"`, or a `shop.nesnezeno.eco` URL with `latitude` and `longitude` in its query. There are no dates:

```json
{
  "provider": "nesnezeno",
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

The first complete scan of an area is a silent baseline. After that, a new offer, the same offer on a new pickup day or window, or a stock increase alerts. A stock decrease or sellout stays quiet. A dry run never saves a baseline. Removing an area from the config forgets it, so adding it back starts a new silent baseline. Changing an area's distance does the same: the offers on sale at the first scan after the change are taken quietly, later ones alert, and the channels it remembered at the old distance are forgotten.

A scan whose listing changed between its pages may have missed an offer that shifted across a page boundary. Its new offers and restocks still alert, but it forgets nothing, so a missed offer never alerts again as new.

The alert shows the vendor, stock, price and discount, pickup window, and a link. You buy the offer yourself; SeatGoblin never claims or reserves one. Prices exclude the service fee added at checkout.

A config has no vendor or category filter, so a few small areas beat one large one. A [hosted]({{ '/hosting/#when-alerts-come' | relative_url }}) friend can hide shops.

## Limits

`poll.seconds` must be at least 60, and faster bursts are held at 60.

## Endpoints

On `https://api.service.munch.eco/v1`, anonymous:

```
GET /products/discover?latitude=N&longitude=N&radius=N&page=N&per_page=1000
GET /products?channelId=<id>&page=N&per_page=1000
```

Discovery returns `Product` rows and `Channel` rows. Each channel an area's discovery lists is remembered by that area and read on every scan, so shops that only sell through their channel are covered. Only CZK rows count. Prices are in haléř (divided by 100). An offer is identified by its id, pickup date and pickup window, because ids are reused across days. The public link is `https://shop.nesnezeno.eco/product/<slug>`. A 429 or 503 honours `Retry-After`. The full probe is in the [research notes]({{ '/research/nesnezeno/' | relative_url }}).

### Areas checked together

Areas checked in the same round, from one config or from several in one process, share reads; each area's alerts are what its own reads would give.

- Areas close together are read as one: largest first, an area joins a group when the circle around the group and it covers no more ground than their distinct circles do apart. Were offers spread evenly, that read would hold no more rows, and so no more pages, than their own reads; offers cluster, so this is a rule of thumb rather than a guarantee. An area inside another always shares its read. The read reaches 10 m past that circle and stays within the API's 300 km.
- Each area keeps only the rows within its own distance, measured from each row's coordinates as the API measures (a 6371 km sphere). When any row of a shared read has no readable coordinates, the areas of that group read their own circles instead; identical areas still share one read.
- Each circle and each channel is read at most once per round, whichever areas need it.
- A failed shared read fails every area in its group, the smallest too, even if its own read might have worked: no area asks a failing site again in that round. A failed channel read fails only the areas that read that channel.
