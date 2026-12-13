---
layout: docs
kind: provider
label: Zenchef
checkout: false
summary: "Zenchef, Formitable and Resengo venues, mostly in the Netherlands and Belgium. Watched through the public booking page."
title: "Zenchef availability monitor"
description: "Watch Zenchef, Formitable and Resengo restaurants for open tables and waitlist seats through the public booking page."
permalink: /providers/zenchef/
---

# Zenchef

## Shop

`shop` is the venue's booking-page URL, or its numeric `rid` with `"provider": "zenchef"`:

```json
{
  "shop": "https://bookings.zenchef.com/results?rid=366142",
  "partySize": 2,
  "targets": [{ "date": "2027-01-15", "after": "18:00" }]
}
```

The `rid` is what the restaurant's own booking button links to. Formitable and Resengo widgets run on the same platform and use the same id.

Times are `Europe/Amsterdam` unless the shop sets `timezone`; Zenchef also runs in France, Spain, Portugal and Italy. `filter.meal` matches the shift name (`Lunch`, `Diner`), which is the venue's own text in its own language. `filter.maxPrice` is not supported: menu prices are venue-wide, not per table. A slot only the waitlist takes is a waitlist seat; `filter.waitlist: false` drops it.

The alert links to the booking page with the date and party preselected; the diner picks the time.

## Limits

One request per date, shared by every party size in a cycle, plus one venue check per run. An unknown `rid`, or a venue that no longer takes bookings, fails the check. A date past the venue's calendar is reported as unavailable. A day the venue does not trade is an empty day. A slot after midnight belongs to the next date and is left out.

## Endpoints

Anonymous, server-rendered HTML:

```
GET https://bookings.zenchef.com/results?rid=<id>[&day=YYYY-MM-DD]
```

The date's slot grid is in the page's `__NEXT_DATA__` state under `dailyAvailabilities[date].shifts[].shift_slots[]`. Each slot lists the party sizes it seats (`possible_guests`) and the ones it only waitlists (`waitlist_possible_guests`); `pax` only preselects a party in the UI, so it is not sent. The dateless request is the venue check. The page echoes the date it resolved, and a mismatch fails the check. The full probe is in the [research notes]({{ '/research/zenchef/' | relative_url }}).
