---
layout: default
title: "RestaurantWeek Czech Republic GraphQL API research"
description: "Read-only probe of RestaurantWeek's anonymous GraphQL API for editions, restaurant catalogs, discounted menus, availability, and slots."
permalink: /providers/restaurantweek-research/
sitemap: false
---

# RestaurantWeek Czech Republic API research

> **Research only, probed 10 December 2026.** RestaurantWeek is not in
> SeatGoblin’s provider registry. No account, voucher purchase,
> reservation, or payment flow was used.

## Result

**A dependency-free seasonal watcher is feasible.** RestaurantWeek has
an anonymous GraphQL API covering edition state, restaurant catalogs,
menus, availability labels, and slot grids. No browser, cookies, login,
special origin, TLS fingerprint, or proxy are needed.

The current caveat is timing: the Spring 2027 catalog is not populated
yet. Catalog and historical response shapes are verified, but live
per-slot `sizes`, nonzero prime-time fees, and
status transitions need one final validation when reservations open on
**3 February 2027**.

## Transport

```
POST https://api.restaurant-week.cz/graphql
Content-Type: application/json

{"query":"query { ... }","variables":{}}
```

* `GET /graphql` returns 404; use POST.
* No authentication was required for the operations below. A foreign or
  absent `Origin` worked.
* GraphQL introspection is enabled.
* Most GraphQL failures arrive as HTTP 200 with an `errors[]` array, so checking only HTTP status is
  insufficient.

The frontend publishes the API base in its Next.js runtime config; the
endpoint is not guessed.

## Identifier model

`ferId` in a URL is **not** a restaurant ID:

```
Festival                  id=1, code=rw, slug=restaurant-week
└── FestivalEdition       id=17, code=RWC27S
    └── FestivalEditionRestaurant (FER)   id=<ferId>
        └── Restaurant    id=<restaurantId>, slug=<restaurantSlug>
```

A restaurant gets a different FER for each edition. For example,
`ferId=669` is Le Petit Beefbar in **edition
15**, while its underlying restaurant ID is 240. A watcher’s restaurant
identity must therefore include `(festivalEditionId, ferId)`.

Observed Czech region IDs are `1` Praha, `2` Brno, `4` Ostrava, and `5` Plzeň. Resolve them through `regions(visible:
true)` rather than treating them as portable
across tenants.

## Edition and sale phase

```graphql
query {
  currentFestivalEdition(code: rw) {
    id
    code
    state
    startsAt
    endsAt
    presaleStartsAt
    reservationStartsAt
    price
    voucherPrice
    reservationFeeUnitPrice
    minPeopleCount
    maxPeopleCount
    slotDuration
    availablePrices
    features
  }
}
```

Observed current response, abbreviated:

```json
{
  "id": "17",
  "code": "RWC27S",
  "state": "VOUCHER",
  "startsAt": "2027-03-09T00:00:00+01:00",
  "endsAt": "2027-04-18T00:00:00+02:00",
  "presaleStartsAt": "2027-02-02T00:00:00+01:00",
  "reservationStartsAt": "2027-02-03T00:00:00+01:00",
  "price": 790,
  "voucherPrice": 790,
  "reservationFeeUnitPrice": 89,
  "minPeopleCount": 2,
  "maxPeopleCount": 8,
  "slotDuration": 90
}
```

Edition states are `VOUCHER`, `PRESALE`, `SALE`, `UNAVAILABLE`, and `INCOMING`. Edition 24
is the incoming Autumn 2027 edition. At probe time, editions 17 and 24
both had zero catalog rows.

Useful related operations are `festivalEdition(id: ...)`, `ongoingFestivalEditions`,
and `globalFutureFestivalEditions`. The plural
`festivalEditions` operation is owner-only.

## Restaurant catalog and availability labels

```graphql
query FERList(
  $festival_edition_id: ID!
  $region_id: ID!
  $first: Int!
  $reservation_filters: ReservationFilter
  $with_availability: Boolean
) {
  festivalEditionRestaurants(
    festival_edition_id: $festival_edition_id
    region_id: $region_id
    first: $first
    reservation_filters: $reservation_filters
    with_availability: $with_availability
  ) {
    totalCount
    totalCountAvailable
    pageInfo { endCursor hasNextPage }
    nodes {
      id
      price
      reservationFeeUnitPrice
      availabilityStatus
      availabilityFlags
      availableDates
      availableSlots { hour hourAsSlot available }
      hasMoreSlots
      menusPerPerson
      minMenusAmount
      maxMenusAmount
      menuShortDescription
      externalSaleUrl
      primeTimeSurcharge { price slotFrom slotTo upchargeType }
      restaurant {
        id
        name
        slug
        region { id name }
        zone { id name }
      }
    }
  }
}
```

The frontend uses `first: 150`. Pagination
cursors are integer offsets encoded as strings.

A reservation filter has this shape:

```json
{
  "peopleCount": 2,
  "startsOn": "2027-03-09",
  "endsOn": "2027-04-18",
  "hours": [],
  "reservableType": "FestivalEditionRestaurant"
}
```

`hours` is misleadingly named: it contains
**minutes from local midnight**, so 19:00 is `1140`; an empty list means any time. This mapping is
confirmed by the frontend and slot definitions, but its live filtering
effect still needs an on-sale check.

Important behavior:

* Omitting the `region_id` argument searches all
  regions. Explicitly passing `region_id: null`
  returned zero rows.
* `reservation_filters` by itself hard-filters
  nonmatching restaurants out of the result.
* Adding `with_availability: true` keeps
  nonmatching restaurants and labels them instead.
* Availability fields are null when no reservation filter is supplied.
* Do not request `menusCount`: it produced a hard
  HTTP 500.

Availability statuses are:

| Status | Intended meaning |
|---|---|
| `AVAILABLE` | A slot exists in the requested window. |
| `SAME_DATE` | A different time is free on the requested date. |
| `OTHER_DATES` | Other edition dates have availability. |
| `OTHER_PEOPLE_COUNT` | Another party size has availability. |
| `SOLD_OUT` | Nothing matches the requested window. |

`availabilityFlags: [RUNNING_OUT]` denotes scarce
inventory, and `hasMoreSlots: true` means the
returned slot/date summary was truncated. `totalCountAvailable` is the restaurant-level count for the requested
filter. An archived live catalog confirmed `AVAILABLE` nodes; transitions between all statuses remain to
be observed in the next sale.

The last published catalog, edition 15, had 103 FERs: Praha 69, Brno 17,
Ostrava 17, and Plzeň 0. It is useful for schema/behavior research but
is now ended.

## One restaurant and its menus

```graphql
query {
  festivalEditionRestaurant(id: "669") {
    id
    price
    reservationFeeUnitPrice
    availabilityStatus
    availabilityFlags
    availableDates
    hasMoreSlots
    menusPerPerson
    minMenusAmount
    maxMenusAmount
    menuShortDescription
    menus { id label position positions { name content } }
    primeTimeSurcharge { id price slotFrom slotTo upchargeType }
    restaurant {
      id
      name
      slug
      address
      latitude
      longitude
      region { id name }
      zone { id name }
    }
    festivalEdition { id code state startsAt endsAt minPeopleCount maxPeopleCount }
  }
}
```

The operation also accepts `(festivalEditionId, restaurantId)` and returns the corresponding FER. Menu positions
contain course names/content; the menu itself has no separate price.
Price and reservation fee live on the FER.

For a cross-restaurant menu browser, `menuPositions(first,
festivalEditionId, regionId, search, index, ...)`
is available anonymously.

## Slot grid

```graphql
query {
  slots(
    reservables: [{ id: "669", type: FestivalEditionRestaurant }]
    dates: { startsOn: "2026-10-13", endsOn: "2026-10-19" }
  ) {
    date
    slot
    interval
    duration
    price
    primeTimeFee
    discount
    voucherRequired
    runningOut
    sizes
  }
}
```

* `slot` is minutes from local midnight;
  `interval`/`duration`
  are minutes.
* The operation returns the grid for every date in the range, not only
  available slots.
* `sizes` is the intended list of party sizes
  with capacity remaining. The frontend derives the maximum selectable
  party size from it.
* `runningOut` is a separate scarcity indicator.
* `used`, `allocated`,
  `inProgress`, and `paid`
  capacity counters are field-level auth-blocked.

**Live-sale validation still required:** historical/ended edition
responses had empty `sizes` and zero
`primeTimeFee`. Empty `sizes` meaning unbookable, nonzero prime-time pricing, and
exact status transitions are based on the schema and frontend logic, not
a live 2027 availability payload. Use `hourAsSlot`/the numeric `slot` value
rather than depending on an unobserved time-string format.

## Regions, search, and gift inventory

```graphql
query { regions(visible: true) { id name latitude longitude hidden eventsEnabled } }
query { festivalRegions(festivalEditionId: "17") { id name } }
query { festivalEditionZones(festivalEditionId: "15", regionId: 1) { id name } }
query { search(text: "beefbar", regionId: 1) { __typename ... on Restaurant { id name slug } } }
```

`festivalRegions` is empty until the edition has
restaurant rows.

While the catalog is closed, `activeDiscountPacks` and the current edition voucher are the only live
commerce inventory found. At probe time these were the `RR2027` and `2xRR2027` gift packs
plus the edition-17 voucher. No active side events were returned.
Voucher redemption/purchase paths were not tested.

## Units, currency, and deep links

* Dates are `YYYY-MM-DD` in `Europe/Prague`.
* ISO datetimes carry `+01:00`/`+02:00` offsets correctly across DST.
* Money fields are integer-valued floats in CZK. Currency is supplied by
  the frontend runtime config, not repeated in each API payload.
* FER `price` and `reservationFeeUnitPrice` are per guest. Prime-time surcharge is also per
  guest.

Frontend deep-link shapes recovered from the current bundle:

```
https://restaurant-week.cz/restaurants/festival/restaurant-week
    ?ferId=669&modalDate=2027-03-12&modalPeopleCount=2

https://restaurant-week.cz/{restaurantSlug}
    ?date=2027-03-12&slot=1140&peopleCount=2

https://restaurant-week.cz/restaurant-festival-menu/regions/{regionId}/{restaurantSlug}
```

While the edition is in `VOUCHER` state,
restaurant/catalog routes redirect to the voucher page. These links
should be rechecked when the sale opens.

## Watcher implications and cautions

A seasonal implementation can poll `currentFestivalEdition` for phase changes, query the catalog with a
party/date filter and `with_availability: true`,
and call `slots` only for restaurants that need
exact times. Use at least a 60-second interval during a sale and
serialize requests.

Recommended identity is `(festivalEditionId, ferId, date, slot,
partySize)`. Treat `totalCount: 0` before publication as “not published”, not sold
out. Do not use the rolling `reservableFrom`
value as the start of the edition window.

The remaining validation checkpoint is **2–3 February 2027**: confirm
populated FERs, nonempty `sizes` on bookable
slots, `hours` filtering, live prime-time fees,
deep links, and availability transitions. Until then, this is a strong
documented candidate rather than a fully live-verified provider.
