---
kind: research
title: "TasteTown public web API probe"
summary: "Not supported: deal rules are public, but no remaining capacity or slots."
probed: 2026-12-10
description: "Read-only probe of TasteTown's anonymous venue and deal-rule surfaces, and the boundary before credentialed app inventory."
permalink: /research/tastetown/
---

# TasteTown public web research

> **Research only, probed 10 December 2026.** TasteTown is not in
> SeatGoblin’s provider registry. No account, app login, subscription,
> deal activation, or redemption was used.

## Result

TasteTown can support a **deal-rule change watcher**, not a
table-availability watcher.

The public website exposes venue identities, deal titles, estimated
savings, reuse/cooldown periods, weekly time windows, and per-window
guest caps. No public anonymous operation was found for remaining deal
capacity, sold-out state, claimable dates, reservation slots, or
per-user cooldown state. Credentialed app and private API operations
were not probed.

The public activation flow is an app handoff, not a restaurant-table
reservation.

## City and venue listings

```
GET https://www.tastetown.app/en/restaurants/praha
GET https://www.tastetown.app/en/restaurants/praha?page=2
GET https://www.tastetown.app/en/restaurants/praha?q=pizza
GET https://www.tastetown.app/en/restaurants/praha/coffee
RSC: 1
```

The `RSC: 1` request header selects Next.js’s
`text/x-component` flight response. Plain HTML
contains the same information and is the safer complete source for deal
details. A random `?_rsc=` query parameter
without the header does not select this representation.

Listings have 24 venue cards per page. An out-of-range page returned HTTP
404 in the final live check. Useful card fields are:

```json
{
  "branchId": 2036,
  "href": {
    "pathname": "/restaurants/[city]/[slug]",
    "params": {
      "city": "praha",
      "slug": "burger-king-i-p-pavlova-2036"
    }
  },
  "children": "Burger King - I.P. Pavlova",
  "pills": ["Menu -50%", "Menu 1+1"]
}
```

`pills` contains deal titles only—not deal IDs,
amounts, or availability. Walking all 16 Prague pages produced 384 venue
cards and 772 title pills, matching the site’s own published totals.
Deduplicate by `branchId`: one duplicated listing
entry was observed.

Other verified Czech city counts included Brno 136, Ostrava 75, Plzeň
49, Olomouc 42, České Budějovice 41, Liberec 38, Hradec Králové 32, and
Pardubice 30. These are current directory counts, not historical totals.

## Venue and deal detail

```
GET https://www.tastetown.app/en/restaurants/praha/wild-cafe-61
RSC: 1
```

Each deal is an article on its venue page. The unlock component inside
the article carries the stable identifiers:

```json
{ "surface": "deal_unlock", "branchId": 61, "dealId": 121 }
```

For Wild Cafe, deal 121 is “Prosecco 1+1” and deal 122 is “Coffee +
Dessert”. IDs are global and stable across locales; they are not
contiguous within a venue.

A normalized deal record looks like:

```json
{
  "branchId": 61,
  "dealId": 121,
  "title": "Prosecco 1+1",
  "save": { "amount": 95, "currency": "CZK" },
  "reuse": "reusable",
  "reuseDays": 30,
  "eatingType": "inside",
  "windows": [
    {
      "from": "17:00",
      "to": "21:00",
      "days": ["Mon", "Tue", "Wed", "Thu", "Fri"],
      "peopleCap": 10
    }
  ]
}
```

Important parsing rules:

* Percentage discounts have no fixed `save.amount`; do not convert that absence to zero.
* `peopleCap` belongs to each window and can
  differ between windows of the same deal.
* `reuseDays` is absent for a one-time deal.
* Savings can be decimal amounts and use market-dependent currencies.
* Normalize the rendered Unicode minus sign (`U+2212`) before comparing titles.
* The HTML rendering is complete. The flight payload deduplicates
  repeated values through path references, so a simple text-only RSC
  parser can lose descriptions or window caps.

The weekly window is a recurring rule, not a per-date availability
calendar. Deal cards render identically inside and outside their
windows.

## Unlock link

The per-deal CTA is an app-install/handoff link, not an HTTP booking
URL:

```
https://tastetown.chottu.link/web-go-to-map
    ?utm_source=web
    &utm_medium=deal_unlock
    &utm_campaign=61
    &utm_content=121
```

`utm_campaign` is the branch ID and
`utm_content` is the deal ID. There is no public
deal-detail route or availability request in this flow.

## Other public routes and the auth boundary

* `GET /sitemap.xml` provides another
  venue-discovery source. Listing and sitemap membership differed in the
  probe, so discovery should take their union and deduplicate by branch
  ID.
* `GET /api/store/catalog` returns voucher-store
  products, not restaurant deals.
* `GET /api/health` returned 401. Credentialed
  `/api/*` and mobile-app operations were
  deliberately left untouched.
* No browser cookie, CSRF token, TLS fingerprint, or residential proxy
  was needed for the public pages.

Venue pages use ISR and were observed serving cached content several
minutes old. City listings were dynamic. A visible deal change can
therefore lag the underlying data by roughly 5–10 minutes.

## Watcher implications

A useful watcher can detect:

* A venue appearing or disappearing.
* A deal being added, removed, or retitled.
* Changes to savings, cooldown, dining mode, weekly windows, or guest
  caps.

It cannot truthfully report that a table opened, a deal has remaining
stock, or a particular date can still be claimed.

For a city watcher, poll listing pages for venue and title-pill changes
and fetch the affected venue detail immediately. Also refresh every
watched venue's detail page on a slower periodic schedule: savings,
cooldowns, dining modes, windows, and guest caps can change while the
title pills remain identical. Listing-only polling cannot detect those
rule changes.

Use `(branchId, dealId)` as deal identity and hash the normalized rule
fields for changes. Prerendered venue HTML accepted `If-None-Match` and
returned 304 for an unchanged page, so periodic detail checks can use
conditional GETs with cached ETags. Dynamic listings and the `RSC: 1`
variant returned full 200 responses instead; do not assume conditional
requests work there.
