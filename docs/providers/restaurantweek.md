---
layout: docs
kind: provider
label: RestaurantWeek
checkout: false
summary: "The Czech Restaurant Week festival. Watched only while an edition is on sale."
title: "RestaurantWeek availability monitor"
description: "Watch a Czech Restaurant Week restaurant for open slots in the current festival edition."
permalink: /providers/restaurantweek/
---

# RestaurantWeek

## Shop

`shop` is the restaurant's `restaurant-week.cz/<slug>` page URL, or its slug with `"provider": "restaurantweek"`:

```json
{
  "shop": "https://restaurant-week.cz/le-petit-beefbar-au-grand-cafe",
  "partySize": 2,
  "targets": [{ "date": "2027-03-12", "after": "18:00" }]
}
```

The festival runs in editions. SeatGoblin always watches the current one; a restaurant not yet in it reports partial coverage on each check rather than an error, and is looked up again next cycle.

Times are `Europe/Prague` unless the shop sets `timezone`. `filter.meal` and `filter.maxPrice` are not supported. The alert shows the per-guest menu price, any prime-time surcharge, the reservation fee, and whether a voucher is needed.

A slot alerts only for a party size the festival lists for it. A voucher or account does not reserve a table: you still pick the table when bookings open. The alert links to the restaurant's page for that date, time and party.

Slot sizes, surcharges and links have only been checked against a closed season.

## Limits

One request per date answers every party size, so narrowing the time window saves nothing. The catalogue lookup is cached for a minute once found. Poll no faster than every 60 seconds during a sale.

## Endpoints

One GraphQL endpoint, `POST https://api.restaurant-week.cz/graphql`, anonymous:

| Operation | Used for |
|---|---|
| `currentFestivalEdition(code: rw)` | The edition on sale. |
| `festivalEditionRestaurants(festival_edition_id, first, after)` | The edition's catalogue, paged over every region until the slug's row. |
| `slots(reservables, dates)` | The day's slot grid. `sizes` lists the party sizes each slot still holds. |

Most errors arrive as HTTP 200 with an `errors` array; that fails the check. SeatGoblin never asks for `menusCount` (it answers 500) or the capacity counters. The schema, identifiers and sale phases are in the [research notes]({{ '/research/restaurantweek/' | relative_url }}).
