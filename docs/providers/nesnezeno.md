---
layout: default
title: "Nesnězeno / Munch Discounted-Offer Monitor"
description: "Nesnězeno discounted-offer alerts over the anonymous Munch REST API, including stock, prices, pickup windows, geography, discovery, and pagination."
permalink: /providers/nesnezeno-research/
sitemap: false
---

# Nesnězeno / Munch offer monitor

> **Implemented.** SeatGoblin watches live discounted offers with anonymous
> reads. No account, reservation, activation, payment, or package purchase is
> used. Protocol details were probed on 10 December 2026.

## Config

Use explicit WGS84 coordinates; SeatGoblin does not maintain a city-coordinate
catalog. `radius` is kilometres (default 10, maximum 300). `targets` must be
empty or omitted because offers carry their own pickup dates.

```json
{
  "provider": "nesnezeno",
  "shop": "50.0755,14.4378",
  "name": "Prague centre",
  "radius": 10,
  "targets": [],
  "filter": { "maxPrice": 100 }
}
```

A `https://shop.nesnezeno.eco/?latitude=50.0755&longitude=14.4378` URL can
replace the coordinate string. `maxPrice` is in CZK major units, not haléř.
`poll.seconds` must be at least 60, and a faster burst polls at 60 seconds. Pickup
times are Czech: a shop without a `timezone` uses `Europe/Prague` whatever
the global `timezone` says.

The first complete scan establishes a silent baseline. Later positive-stock
new offer/day/window identities and stock increases alert; decreases, equal
stock, and sellouts only update state. The scan includes discovery and all
known channel-only shops. These are offers, not tables, and a pickup interval
is not a set of bookable slots.

## Result

**A live discounted-offer watcher is feasible with plain Node HTTP.**
The storefront publishes its API base in
`window.env.API_BASE_URL_CLIENT`:

```
https://api.service.munch.eco/v1
```

No authentication, cookies, token minting, special user agent, TLS
fingerprinting, or proxy are required. The API returns live stock
quantities, prices, vendors, and pickup windows. During the probe,
offers showed stock decrements, restocks, daily ID rollover, and
sellouts.

This is offer inventory, not restaurant-table inventory. A pickup window
is one continuous interval, not a set of bookable times.

## Offer list

```
GET https://api.service.munch.eco/v1/products
    ?latitude=50.0755
    &longitude=14.4378
    &radius=300
    &page=1
    &per_page=1000
    &orderby=distance
    &order=asc
    &stock_status=instock
language-code: cs
Accept-Encoding: br
```

Useful query parameters:

| Parameter | Meaning |
|---|---|
| `latitude`, `longitude` | WGS84 search origin. Omitting them returns an arbitrary multi-country catalog, so supply them explicitly. |
| `radius` | Kilometers. Values through 300 were accepted; larger tested values returned 422. |
| `page` | One-based page number. |
| `per_page` | Maximum verified value is 1000; larger values return 422. |
| `orderby`, `order` | `distance`, `rating`, `price`, or `relevance`; `asc` or `desc`. |
| `stock_status=instock` | Restricts results to positive-stock offers. `outofstock` was ignored, not a working inverse filter. |
| `pickup_start`, `pickup_end` | `HH:MM` pickup-window overlap filters. |
| `term` | Free-text search. |
| `product_cat`, `pa_diet`, `pa_uzlet`, `pa_csomagolas` | Comma-separated facet codes from `/v1/facets`. |
| `channelId` | Offers for one channel/vendor, including out-of-stock rows; does not require geo parameters. |

`language-code: cs` localizes names,
descriptions, and badges. It does not change prices or IDs. Other
application headers observed in the client were not required.

Response envelope:

```json
{
  "meta": { "page": 1, "per_page": 1000, "total_found": 1003 },
  "data": [{ "__typename": "Product" }]
}
```

Continue fetching pages until all `total_found`
rows have been returned. A Czech-centered 300 km query also returns
Slovak offers, so filter client-side. `vendor.address.country` had several spellings; `currency == "CZK"` was the clean Czech discriminator in the sampled
data.

## Offer fields and types

A live Prague row looked like:

```json
{
  "id": "278679-eu1",
  "variantId": "278552-eu1",
  "slug": "matoka-namesti-miru---mix-balicek-eu1",
  "name": "Matoka Náměstí Míru - mix balíček",
  "stock_quantity": 3,
  "stock_status": "in stock",
  "purchasable": true,
  "currency": "CZK",
  "price_formatted": "9900",
  "regular_price_formatted": 19800,
  "pickup_date": "2026-12-10",
  "pickup_intervals": "17:00 - 19:45",
  "pickupMode": "takeaway",
  "permalink": "/products/matoka-namesti-miru---mix-balicek-eu1",
  "vendor": {
    "id": "8572",
    "name": "MATOKA Georgian, Bakery & Coffee Náměstí Míru "
  },
  "latitude": "50.07605",
  "longitude": "14.4378918",
  "distance": 0.061503089217114865
}
```

Despite their names, the price fields are numeric values in **minor
units**: divide by 100 for CZK. `price_formatted`
is a string; `regular_price_formatted` is a
number. Product coordinates and `vendor.id` are
strings too. A service fee, commonly 2% in the sample, is added at
checkout and is not included in these prices.

Use `stock_quantity`, not `stock_status` or `purchasable`, as the
stock signal: sold-out rows can still say `purchasable: true`.

The response also includes descriptions/HTML, thumbnails, vendor
address, ratings, facets, allergens, badges, order limits, and fee
metadata. No expiry timestamp is supplied; use `pickup_date` plus `pickup_intervals` and
suppress windows that have already ended.

## Live identity and changes

Offer IDs are recycled across pickup days. The same ID was observed
moving to the next `pickup_date` with reset
stock. Use this identity key:

```
(product.id, pickup_date, pickup_intervals)
```

Recommended change semantics:

* New key: a new offer/day/window.
* Existing key with higher `stock_quantity`:
  restock.
* Existing key with lower quantity: sales activity, not a new alert.
* Key missing from the in-stock list: sold out or expired; an unfiltered
  query or detail call can distinguish zero stock where needed.

Observed live evidence included one offer moving from 8 to 7 units,
several restocks, Prague in-stock totals changing within minutes, and
vanished offers subsequently returning `stock_quantity: 0` from their detail endpoint.

## Offer detail and link

```
GET https://api.service.munch.eco/v1/product/{slug}
```

The detail response contains the same useful fields as the list row, so
normal polling does not need it.

The returned `permalink` uses
`/products/{slug}` and was observed to 404. Use
the singular route instead:

```
https://shop.nesnezeno.eco/product/{slug}
```

The equivalent `https://shop.munch.eco/product/{slug}` route also works.

## Channel-only shops

Some shops appear only as `Channel` rows in the
discovery response, and their offers are absent from the ordinary
product list:

```
GET https://api.service.munch.eco/v1/products/discover
    # same geo/pagination parameters as /products
```

`data` can contain both `Product` and `Channel` rows. A
channel row includes its ID, shop identity/location, pickup windows, and
available-product count, but no offer prices.

For each relevant channel ID, fetch:

```
GET https://api.service.munch.eco/v1/products?channelId={id}&per_page=1000
```

This additional path was verified with a shop whose 22 offers were
entirely absent from the normal Prague product listing. A nationwide
watcher that skips discovery/channel queries can therefore silently miss
inventory. Cache the channel IDs and refresh that list periodically
rather than discovering channels more often than necessary.

## Other read endpoints

```
GET /v1/channel                 # lightweight shop list; no prices or offer windows
GET /v1/vendors/{vendorId}      # shop metadata, including Europe/Prague timezone
GET /v1/facets                  # facet codes, labels, and icons
GET /v1/market-categories       # category metadata and stock counts
```

`POST /v1/products/homescreen` returned 422 for
every tested request shape and is not needed by the storefront flow or a
watcher.

## Transport and polling notes

* Plain curl and Node-style anonymous HTTP work; no Cloudflare challenge
  was encountered on `api.service.munch.eco`.
* Conditional requests did not help: `If-None-Match` returned a full 200 response despite an ETag.
  Brotli substantially reduced the multi-megabyte JSON payload.
* No 429 was observed, but the API advertises `Retry-After`. Poll conservatively (for example, at most once
  per minute per broad area), serialize requests, and honor that header.
* Ignore malformed inactive rows such as `pickup_date: "Invalid date"` or `pickup_intervals: "-"`; they were seen only in unfiltered results.

## Watcher implications

A practical Czech watcher fetches one or two broad product pages,
filters `currency == "CZK"`, adds the
channel-only inventory, and diffs the composite offer keys. Alerts can
contain the vendor, live quantity, current/original CZK price, pickup
window, and working singular offer URL.

No checkout operation was probed. This API is sufficient for
notifications only; payment and reservation behavior remain out of
scope.
