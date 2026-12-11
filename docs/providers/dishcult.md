---
layout: default
title: "Dish Cult Monitor: ResDiary Availability Alerts"
description: "A Dish Cult monitor over ResDiary's anonymous widget API — restaurant slugs, Setup and AvailabilitySearch, timezones, promotion links, and what the provider cannot tell apart."
permalink: /providers/dishcult-research/
sitemap: false
---

# Dish Cult monitor

> **Monitor-only provider.** `dishcult` is in SeatGoblin’s provider registry.
> The API was probed read-only on 10 December 2026 and the provider was
> exercised live on 11 December 2026. Watching is anonymous; no booking,
> login, or payment flow is attempted.

## Result

**SeatGoblin calls ResDiary’s widget API rather than the Dish Cult
frontend.**

| Surface | Transport result |
|---|---|
| `https://booking.resdiary.com/api/Restaurant/...` | **Plain Node `fetch` works anonymously**. No cookies, CSRF token, special user agent, TLS spoofing, or proxy were needed. |
| `https://dishcult.com/api/dishcult/...` | Curl, Python, and Go with a browser user agent worked; Node fetch/HTTPS/HTTP2 received a Cloudflare 403 challenge. Do not use this path from the watcher. |

The two surfaces returned the same slots in the parity check. The
ResDiary API is therefore both the simpler transport and the more direct
source.

## Restaurant identity

Use the ResDiary microsite name from a Dish Cult restaurant URL:

```
https://dishcult.com/restaurant/LaDegustationBohemeBourgeoise1
https://dishcult.com/restaurant/Stangl
```

API paths accept either case. There is no reliable public Czech venue
directory: the Dish Cult sitemap and geo/search operations did not
enumerate the known inventory. Shop URLs or microsite names therefore
need to be supplied explicitly: paste the `dishcult.com/restaurant/…`
URL, or set `provider` to `dishcult` next to a bare microsite name (a
bare string otherwise defaults to TableCheck).

## Setup and booking rules

```
GET https://booking.resdiary.com/api/Restaurant/{slug}/Setup
    ?date=YYYY-MM-DD
    &channelCode=ONLINE
```

Useful response fields, observed for La Degustation and Štangl:

```json
{
  "Name": "Štangl",
  "MinOnlinePartySize": 1,
  "MaxOnlinePartySize": 6,
  "OnlinePartySizeDefault": 2,
  "AcceptBookingsDaysInAdvance": 300,
  "CurrencyCode": "CZK",
  "CurrencySymbol": "Kč",
  "TimeZoneName": "Central Europe Standard Time",
  "CultureName": "cs-CZ",
  "Iso2CountryCode": "CZ",
  "Services": [
    {
      "Name": "Dinner",
      "TimeFrom": "18:00:00",
      "LastBookingTime": "23:00:00",
      "TimeSlotInterval": 15
    }
  ],
  "Areas": [{ "Id": 311768, "Name": "R 1" }],
  "AcceptStandbyBookings": true,
  "UseTableHold": true
}
```

Party limits and the advance-window value are integers. Service times
are `HH:mm:ss` strings. `Setup` also carries restaurant contact details, terms, and
an optional no-availability message. Cache it per shop rather than
requesting it on every slot poll; an empty `Services` list means online service is not configured, which
plain slot responses cannot distinguish from a full restaurant, so the
provider reports such a venue as disabled.

A read-only probe on 11 December 2026 found `Services` and `CurrencyCode`
unchanged for the requested `date`: Štangl answered the same breakfast and
dinner services and `CZK` for nine dates from the same day to 5 March 2027,
including 25 December, when `AvailabilitySearch` returned no slots, and
La Degustation did the same for four. Two venues over a few dates do not prove
the fields never vary, which is why the per-shop cache above stands.

## Exact slots for one date

```
GET https://booking.resdiary.com/api/Restaurant/{slug}/AvailabilitySearch
    ?date=YYYY-MM-DD
    &covers=N
    &channelCode=ONLINE
    &areaId=0
    &availabilityType=Reservation
```

* `covers` is the party-size parameter;
  `areaId=0` searches all areas.
* `channelCode` and `availabilityType` have working defaults, but sending them
  explicitly documents the intended inventory.
* One call returns the whole service day. `visitTime` and `promotionId` did not
  narrow it.

Observed La Degustation response shape:

```json
{
  "TimeSlots": [
    {
      "TimeSlot": "2026-12-11T11:30:00",
      "IsLeaveTimeRequired": false,
      "LeaveTime": "14:00:00",
      "HasStandardAvailability": true,
      "AvailablePromotions": [],
      "StandardAvailabilityFeeAmount": 0
    }
  ],
  "Promotions": [],
  "StandardAvailabilityMayRequireCreditCard": true
}
```

A promotion-enabled venue additionally returned entries such as `{ "Id":
295008, "BasePrice": 110, "FeeAmount": 220, "LeaveTime": "21:00:00" }` in `AvailablePromotions`.
The top-level `Promotions` list carries matching
metadata including `Name`, `Description`, `MayRequireCreditCard`,
`FullPrice`, validity periods, and nullable menu
fields.

`TimeSlot` is restaurant-local wall time without
an offset. Convert it using the restaurant timezone (`Europe/Prague` for the Czech venues probed);
`Setup.TimeZoneName` is a Windows/.NET timezone
name, not an IANA name. Prices and fees are JSON numbers in **major
currency units**, not minor units.

`HasStandardAvailability: false` with non-empty
`AvailablePromotions` means promotion-only
inventory. Card/deposit signals are venue- or promotion-level; this
research did not enter checkout to resolve the exact per-booking rule.

### Empty and invalid responses

Closed days, past dates, an unknown area, and a party above the online
maximum all returned HTTP 200 with empty `TimeSlots`. They are not distinct machine-readable states. An
unknown slug returned a 500 error envelope; a request without `date`
returned 500 on the first probe and an empty answer on a re-check, so a
missing answer is never treated as a closed day by the provider itself.
An invalid `availabilityType` returned
a 400 validation response. Unexpected payloads should still fail the
watcher rather than silently becoming “sold out”.

## Date-range availability

```
POST https://booking.resdiary.com/api/Restaurant/{slug}/AvailabilityForDateRange
Content-Type: application/json

{"DateFrom":"2026-12-10","DateTo":"2027-01-10","PartySize":2,"ChannelCode":"ONLINE"}
```

Note that this operation uses `PartySize`,
whereas the single-day operation uses `covers`.

```json
{
  "AvailableDates": [
    {
      "Date": "2026-12-10T00:00:00",
      "AvailableTimes": [
        { "TimeSlot": "20:45:00", "AvailableAreaIds": [203727] }
      ],
      "Areas": [
        {
          "Id": 203727,
          "Name": "Restaurace 2",
          "HasAvailability": true,
          "IncludeInAllAreasResult": true
        }
      ]
    }
  ]
}
```

Only dates with availability appear. The range is silently capped at
**120 days**; longer requests return a truncated result without a
warning. `GET` on this path returns 405.
`AvailableDays` was present but returned an empty
list under every tested parameter combination, so it is not a
substitute.

## Restaurant profile

```
GET https://booking.resdiary.com/api/Restaurant/{slug}
```

Returns the restaurant name, address and coordinates, contact details,
description, opening information, menus, facilities, and social links.
It is useful for display metadata, not slot polling.

## Diner deep links

Link to Dish Cult, not the legacy ResDiary widget URL:

```
https://dishcult.com/restaurant/{slug}
    ?covers=2
    &bookingDate=2026-12-11
    &bookingTime=19%3A00
```

`promotionId` can be added when a specific
promotion was returned. The old
`booking.resdiary.com/widget/Standard/...` path
was not a reliable booking page during the probe.

## Dish Cult frontend BFF, for reference only

Dish Cult’s Next.js bundles expose a generated client with this
envelope:

```
POST https://dishcult.com/api/dishcult/{operationName}
Content-Type: application/json
Accept: application/json
x-csrf: 1
```

The body is the operation’s JSON argument object and the reply is
wrapped in `{ "result": ... }`. Read operations
verified included `getRestaurantSetup`,
`getAvailabilityByMultipleChannels`, and
`getRestaurantAvailabilityForDateRange`. The BFF
uses different field types in places—for example, prices as strings—so
its responses must not be mixed with the widget API parser.

No mutation operation was called. Cloudflare behavior on this host also
makes it unsuitable for SeatGoblin’s dependency-free watcher.

## What the SeatGoblin provider does

The `dishcult` provider reads `Setup` once per shop per process and
sends one `AvailabilitySearch` per configured date and party size. It
needs no session file or runtime dependency.

* A time with standard seats is one slot. A time that is promotion-only
  is one slot for its first promotion, and its link carries that
  `promotionId`.
* The alert carries the venue's own facts: a standard fee, a promotion's
  base price and fee, and "card may be required" when the venue or the
  promotion sets that flag. Nothing is totalled or inferred, and no price
  is written to the slot, because the per-person or per-booking meaning
  of a promotion price was not established.
* The service label is the one `Setup.Services` window that contains the
  slot's time. The names are the venue's own text (`Dinner`,
  `Snídaně`), so `filter.meal` and `filter.maxPrice` are rejected for
  this provider.
* Times are restaurant-local with no offset. A shop without a
  `timezone` uses `Europe/Prague`; set `timezone` for a venue elsewhere,
  since Dish Cult also operates in the UK, Ireland, Australia, and New
  Zealand.
* An unexpected payload or a non-2xx answer fails the check. An empty
  `TimeSlots` list stays an empty day, and a slot timed after midnight
  belongs to the next calendar date, so it is left out of this one.

The remaining product limitations are slug discovery, the lack of a
remaining-seat count, and the inability to distinguish
closed/full/out-of-range from the slot response alone. Booking is not
automated: the alert links to Dish Cult for the exact date, time, and
party.

## Config

```json
{
  "provider": "dishcult",
  "shop": "https://dishcult.com/restaurant/Stangl",
  "partySize": 2,
  "targets": [{ "date": "2026-12-12", "after": "18:00" }]
}
```

Booking cannot be enabled for this provider.
