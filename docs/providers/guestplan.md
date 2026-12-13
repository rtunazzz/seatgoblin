---
layout: docs
kind: provider
label: Guestplan
checkout: false
summary: "Guestplan venues in the Netherlands and Belgium. Watched through the venue's booking-widget API."
title: "Guestplan availability monitor"
description: "Watch Guestplan restaurants for open tables and waitlist seats through the widget API behind the venue's booking button."
permalink: /providers/guestplan/
---

# Guestplan

## Shop

`shop` is the numeric venue id, with `"provider": "guestplan"` and the account's `accessKey`:

```json
{
  "provider": "guestplan",
  "shop": "50315",
  "accessKey": "1258f20c257ee97052075e628dc46b843c272410",
  "partySize": 2,
  "targets": [{ "date": "2027-01-15", "after": "18:00" }]
}
```

The key is in the venue's own page source, as `_gstpln.accessKey` in the widget script. It is a public widget identifier, not a login, and it only sees its own account's venues, so both values are required. One key can own several venues; list them with:

```
curl -H "Authorization: AccessKey <key>" https://etender-connect.com/v1/restaurants
```

Times are `Europe/Amsterdam` unless the shop sets `timezone`. `filter.meal` and `filter.maxPrice` are not supported: the API carries neither a service name nor a price. A slot only the waitlist takes is a waitlist seat; `filter.waitlist: false` drops it.

The alert links to the account's booking widget, where the diner picks the venue, date and time.

## Limits

One request per date and party size, spaced 250 ms apart: the host refuses bursts with a 429 that carries no `Retry-After`, so the watcher defers a minute. A closed day and a date past the venue's calendar answer the same all-closed grid, so both are an empty day.

## Endpoints

On `https://etender-connect.com/v1`, with `Authorization: AccessKey <key>`:

```
GET /restaurants                                          every venue on the key
GET /restaurants/<id>                                     name, city, timeZone, party range
GET /restaurants/<id>/availability/YYYY/MM/DD?partysize=N
```

Availability is 96 quarter-hour rows, each a local `localTime` with `isOpen`, `isAvailable` (a table) and `isAvailableWithWaitlist`. Anything unexpected fails the check. The full probe is in the [research notes]({{ '/research/guestplan/' | relative_url }}).
