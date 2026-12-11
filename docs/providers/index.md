---
layout: default
title: "Providers: TableCheck, Tabelog, Pocket Concierge, Hot Pepper, Resy, Dish Cult, RestaurantWeek, Nesnězeno"
description: "Endpoint and behaviour notes for every platform SeatGoblin watches: reservation slots and Nesnězeno offers."
permalink: /providers/
---

# Providers

SeatGoblin watches one platform per shop entry. Each page covers the endpoint, the quirks that change how you configure it, and what checkout can do there.

| Provider | `shops[].shop` (a pasted URL picks the provider) | Booking |
|---|---|---|
| [TableCheck]({{ site.baseurl }}/providers/tablecheck/) | shop slug | yes, optional |
| [Tabelog]({{ site.baseurl }}/providers/tabelog/) | restaurant URL | monitor only |
| [Pocket Concierge]({{ site.baseurl }}/providers/pocketconcierge/) | restaurant URL or venue id | yes, optional |
| [Hot Pepper]({{ site.baseurl }}/providers/hotpepper/) | shop id | monitor only |
| [Resy]({{ site.baseurl }}/providers/resy/) | venue URL or id | yes, optional |
| [Dish Cult]({{ site.baseurl }}/providers/dishcult-research/) | restaurant URL or microsite name | monitor only |
| [RestaurantWeek]({{ site.baseurl }}/providers/restaurantweek-research/) | restaurant slug or page URL | monitor only |
| [Nesnězeno]({{ site.baseurl }}/providers/nesnezeno-research/) | `latitude,longitude` or storefront URL with coordinates | monitor only |

Every request each platform exposes — method, auth, response shape — is in [Provider APIs]({{ site.baseurl }}/providers/api/).

Setup, the config reference, and the CLI live in the [README](https://github.com/rtunazzz/seatgoblin#readme). Checkout mechanics and exit codes are in [Auto-checkout notes]({{ site.baseurl }}/auto-checkout/).