---
layout: docs
kind: provider
label: Dish Cult
checkout: false
summary: "Restaurants on ResDiary's Dish Cult, mostly in Prague. Watched through ResDiary's booking widget."
title: "Dish Cult availability monitor"
description: "Watch Dish Cult restaurants for open tables through ResDiary's anonymous widget API."
permalink: /providers/dishcult/
---

# Dish Cult

## Shop

`shop` is the restaurant URL, or its ResDiary name with `"provider": "dishcult"`:

```json
{
  "shop": "https://dishcult.com/restaurant/Stangl",
  "partySize": 2,
  "targets": [{ "date": "2027-01-15", "after": "18:00" }]
}
```

There is no public directory to search, so the URL has to come from Dish Cult itself.

Times are `Europe/Prague` unless the shop sets `timezone`. Dish Cult also runs in the UK, Ireland, Australia and New Zealand; set `timezone` for a venue there. `filter.meal` and `filter.maxPrice` are not supported: service names are the venue's own text, and promotion prices have no settled meaning.

The alert links to Dish Cult for that date, time and party. It repeats the venue's own fee, promotion price, and "card may be required" notes, without adding them up.

## Limits

One request per date and party size, plus the venue's setup once per run (asked again while it comes back empty). A closed day and a full day look the same: both return no times. A venue with no online service set up is reported as unavailable.

A time with only promotion seats is one slot for its first promotion, and its link selects that promotion. A slot after midnight belongs to the next date and is left out.

## Endpoints

On `https://booking.resdiary.com/api/Restaurant`, anonymous:

```
GET /<name>/Setup?date=YYYY-MM-DD&channelCode=ONLINE
GET /<name>/AvailabilitySearch?date=YYYY-MM-DD&covers=N&channelCode=ONLINE&areaId=0&availabilityType=Reservation
```

`Setup` holds the party limits, service windows and currency. `AvailabilitySearch` answers the whole day in `TimeSlots`, each a local time with no offset, a standard-availability flag and any promotions. An unknown name is a 500; anything unexpected fails the check.

Dish Cult's own site API is behind a Cloudflare challenge that a plain HTTP client does not pass, so SeatGoblin does not use it. The full probe is in the [research notes]({{ '/research/dishcult/' | relative_url }}).
