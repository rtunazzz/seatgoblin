---
layout: default
title: "Machine-readable operations CLI"
description: "Versioned JSON provider capabilities, Resy, Pocket Concierge, TableCheck and Tabelog venue discovery, and read-only availability with stable errors and exit codes."
permalink: /cli/
---

# Operations CLI

`tools/ops.mjs` is a dependency-free, read-only interface for scripts and agents. It does not load a SeatGoblin config, write state, send notifications, create holds, or book reservations. From an installed package the command is `seatgoblin-cli ops`; the [README](https://github.com/rtunazzz/seatgoblin#install) lists it with the others.

```sh
bun tools/ops.mjs providers list
bun tools/ops.mjs venues search --provider resy --query "demo"
bun tools/ops.mjs venues get --provider resy --slug demo
bun tools/ops.mjs venues get --url "https://resy.com/cities/new-york-ny/venues/demo"
bun tools/ops.mjs availability search --provider resy --id 101 --date 2026-12-20 --party 2
bun tools/ops.mjs availability search --url "https://resy.com/venues/demo" \
  --date 2026-12-20 --party 2 --after 17:00 --before 21:00
bun tools/ops.mjs venues search --provider pocketconcierge \
  --area "Ginza/Shimbashi/Yurakucho" --area "Shibuya/Ebisu" --cuisine sushi --page 2
bun tools/ops.mjs venues get --provider pocketconcierge --id 245375
bun tools/ops.mjs availability search --url "https://www.pocket-concierge.jp/restaurants/245375" \
  --date 2026-12-20 --party 2
bun tools/ops.mjs venues search --provider tablecheck \
  --lat 35.681236 --lon 139.767125 --radius 3000 --cuisine sushi
bun tools/ops.mjs venues get --provider tablecheck --slug sushi-tokyo81
bun tools/ops.mjs availability search --provider tablecheck --slug sushi-tokyo81 --date 2026-12-20 --party 2
bun tools/ops.mjs venues search --provider tabelog --query "sushi ginza"
bun tools/ops.mjs venues search --provider tabelog --area tokyo/A1301/A130101 --cuisine sushi
bun tools/ops.mjs venues get --url "https://tabelog.com/en/tokyo/A1301/A130101/13300481/"
bun tools/ops.mjs availability search --url "https://tabelog.com/en/tokyo/A1301/A130101/13300481/" \
  --date 2026-12-20 --party 2
```

## Commands

| Command | Required options | Optional options |
|---|---|---|
| `providers list` | none | none |
| `venues search` (Resy) | `--provider resy`, `--query TEXT` | none |
| `venues search` (Pocket Concierge) | `--provider pocketconcierge` | `--query TEXT`, `--area` (repeatable), `--cuisine` (repeatable), `--page N` |
| `venues get` (Resy) | exactly one of `--id ID`, `--slug SLUG`, `--url URL` | `--provider resy` |
| `venues get` (Pocket Concierge) | exactly one of `--id ID`, `--url URL` | `--provider pocketconcierge` |
| `venues search` (TableCheck) | `--provider tablecheck` | `--cuisine` (repeatable), `--lat`, `--lon`, `--radius`, `--cursor CURSOR` |
| `venues get` (TableCheck) | exactly one of `--slug SLUG`, `--url URL` | `--provider tablecheck` |
| `venues search` (Tabelog) | `--provider tabelog`, and either `--query TEXT` or `--area AREA` | with `--area`: `--cuisine KEY` or `--query TEXT`, `--cursor CURSOR` |
| `venues get` (Tabelog) | exactly one of `--url URL` | `--provider tabelog` |
| `availability search` | one venue selector that provider's `venues get` accepts, `--date YYYY-MM-DD`, `--party N` | `--provider NAME`, `--after HH:MM`, `--before HH:MM` |

Search always requires an explicit provider. Get and availability can infer the provider from a recognized venue URL; an explicit provider that conflicts with the URL is invalid. Hot Pepper has no operations yet and returns `UNSUPPORTED_CAPABILITY` rather than pretending to return an empty result.

Options use `--name value` or `--name=value`. Unknown, duplicate, conflicting, and unsupported options are rejected before any provider request. An option that only some providers accept is `UNSUPPORTED_OPTION` for the others. `--area` and `--cuisine` are the only options that may repeat, for Pocket Concierge search, and `--cuisine` for TableCheck search; each value is one filter. Which options repeat is decided by the provider named with `--provider`, wherever it is given on the command line. Dates must be real calendar dates, party sizes are 1–20, and clocks use 24-hour `HH:MM`. `after` is inclusive and `before` is exclusive.

`providers list` prints, offline, which operations each provider supports, the options each one takes, and its limitations.

## JSON contract

Stdout contains exactly one compact JSON object followed by a newline, for both success and failure. Diagnostics, if any, go to stderr. The current contract version is `1`.

```json
{"version":1,"ok":true,"operation":"venues.get","data":{"provider":"resy","venue":{"id":"101","slug":"demo","name":"Demo","url":"https://resy.com/venues/demo","timezone":"America/New_York","city":null,"locality":"New York","region":"NY","country":"US","neighborhood":null,"cuisines":null,"priceRange":null}}}
```

A venue's unavailable fields are `null`; they are not guessed. Search data adds `venues`, `count`, `limit`, and `limitations`. Zero search hits are a successful empty collection. Resy search is bounded to the existing endpoint's first 20 hits and has no cursor.

### Resy

Exact slug lookup still checks every returned hit for exact matches and duplicates. If the first page is full but contains no exact match, `venues get` returns `VENUE_LOOKUP_LIMITED` (exit 3), not `NOT_FOUND`: Resy rejects direct `/3/venue?slug=…` lookup, so absence from a truncated result cannot prove that a venue is missing. Every returned hit must carry a string slug: a page with a malformed hit is `PROVIDER_RESPONSE_INVALID` (exit 5), never `NOT_FOUND` or `VENUE_LOOKUP_LIMITED`, because that hit may be the venue being looked up. Numeric IDs use `/3/venue?id=…` directly.

Availability data contains `provider`, `date`, `party`, and `slots`. Each slot has only:

- `date`, `time`, `timezone`, and Unix `epoch` for the venue-local start time;
- `course`, `mode`, `price`, and `cancellationFee`, with unavailable values set to `null`;
- a canonical venue `url`.

`price` is what the provider's availability exposes, not a guessed course total: for Resy the deposit fee, for Pocket Concierge the course price per guest. Fees are scalar values or allowlisted `{amount,currency,display}` objects; all other nested fee fields are omitted. Configuration IDs/tokens, book tokens, authentication material, and raw provider responses are never included. A complete, enabled response with no matching slots succeeds with `slots: []`; malformed, incomplete, or disabled availability is an error.

Failures use the same envelope:

```json
{"version":1,"ok":false,"operation":"venues.get","error":{"code":"NOT_FOUND","message":"venue not found"}}
```

| Exit | Meaning | Example error codes |
|---:|---|---|
| 0 | Success, including an empty search or availability result | — |
| 1 | Unexpected internal error | `INTERNAL_ERROR` |
| 2 | Invalid command, option, selector, date, party, time, or ambiguity | `INVALID_ARGUMENT`, `AMBIGUOUS_VENUE` |
| 3 | Missing requirement, unsupported capability/option, or inconclusive bounded lookup | `MISSING_REQUIREMENT`, `UNSUPPORTED_CAPABILITY`, `UNSUPPORTED_OPTION`, `VENUE_LOOKUP_LIMITED` |
| 4 | Venue not found | `NOT_FOUND` |
| 5 | Provider, network, response-schema, disabled, block, or rate-limit failure | `PROVIDER_REQUEST_FAILED`, `PROVIDER_RESPONSE_INVALID`, `AVAILABILITY_DISABLED`, `AVAILABILITY_INCOMPLETE` |

For Resy, only HTTP 404 or an established `{venue:null}` detail response means `NOT_FOUND`. For Pocket Concierge, only a GraphQL `NOT_FOUND_ERROR` does. For TableCheck, only an empty shop detail page does. For Tabelog, only an HTTP 404 on the restaurant page does. JSON `null`, an empty body, non-JSON, and JSON parse failures are `PROVIDER_RESPONSE_INVALID`.

Error messages are fixed and safe: provider response bodies, request headers, and network error details are not copied into JSON output.

## Pocket Concierge

Pocket Concierge reads are anonymous and send no cookie or credential. How the catalogue answers is documented in [Pocket Concierge]({{ site.baseurl }}/providers/pocketconcierge/).

- `venues search` needs no `--query`; without one it returns an unfiltered page. `--area` and `--cuisine` take an id or an exact name, such as `--area 4` or `--area "Ginza/Shimbashi/Yurakucho"`. Give every filter as an id or every filter as a name; a mix is `INVALID_ARGUMENT`.
- Search data adds `page`, `totalCount`, `totalPages`, and `hasMore` to the fields above. One call returns one page of up to 50 venues; continue with `--page`. A page with more than 50 records is `PROVIDER_RESPONSE_INVALID` (exit 5); it is never truncated.
- `venues get` includes `courses`, each with `id`, `name`, `serviceType`, and per-guest `price`. `--id` takes a numeric venue id or a limited-scope hash. An unpublished venue has a `null` `url`; it can be watched only by numeric id, and availability reads do not check the published flag.
- Availability reads public sessions only, by numeric id or published restaurant URL. Secret seats need a signed-in session and are not included. Slots add `courseId`, and `cancellationFee` is always `null`.
- A session time must be a real calendar timestamp on the requested `--date`, written with its offset. A time that `Date` would normalize into that date, such as `2026-02-30T17:00:00+09:00`, is `PROVIDER_RESPONSE_INVALID` (exit 5), so no slot has a `date` and `epoch` that disagree. The offset hour is `00` to `23` and the offset minute `00` to `59`, as in ISO 8601. A fraction of a second is read by its first three digits, as `Date` reads it, so a fraction of any length stays inside its own second and day.
- A session sold without a course is a slot with `null` `course` and `courseId`. A course that is present but malformed makes the whole response `PROVIDER_RESPONSE_INVALID` (exit 5), even when that session is outside the `--party` or time-window filter. The id must be numeric, and every other present field is checked, used or not: a name or service type must be a string, and a price a finite number.
- A session without integer `minPartySize` and `maxPartySize`, without a known session type, or with a `seatingType` that is not a string, makes the whole response `PROVIDER_RESPONSE_INVALID` (exit 5), also when a filter would have left that session out.
- A venue or course field that is present with another type than the ones above makes the whole response `PROVIDER_RESPONSE_INVALID` (exit 5): an id, a name, an area, a prefecture, a town, a price range, and in the detail every text and map field. Such a field is never returned as `null` or `[object Object]`; a field that is absent stays `null`.
- Venue and course names come back in Japanese. Course ids differ per locale, and reads keep the locale the watcher uses, so a course id from `venues get` is one the watcher can show.

## TableCheck

TableCheck reads are anonymous: no cookie, account, or card. How the catalogue and the availability endpoints answer is documented in [TableCheck]({{ site.baseurl }}/providers/tablecheck/).

- `venues search` reads TableCheck's public catalogue. Without a filter it returns the first page of the whole catalogue. The filters are `--cuisine`, which repeats and takes a TableCheck cuisine key such as `sushi`, and `--lat`, `--lon` and `--radius` (metres), which must be given together. There is no area, name, budget, or page option. Cuisine keys cannot be listed, because TableCheck removed its cuisine endpoint: a key is sent as given, and an unknown key is not checked.
- One call returns one page of up to 100 venues. Search data adds `totalCount`, `hasMore` and `nextCursor` to the fields above, and its `limitations` are the same three on every page, an empty one included. A page with no cursor is the last one. A page longer than 100 venues is `PROVIDER_RESPONSE_INVALID` (exit 5); it is never truncated.
- `--cursor` takes the `nextCursor` of the previous page. The cursor is opaque and valid only for the filters of the search that returned it. The same filters in another order or spelling continue: a repeated cuisine key counts once, and a location is compared by its numbers. A cursor used with other filters, or one that is damaged, edited or not issued by the CLI, is `INVALID_ARGUMENT` (exit 2) before any request.
- A venue has `id`, `slug`, `name`, `names` by locale, `url`, `timezone`, `cuisines`, `tags`, `latitude`, `longitude`, `budget` with a dinner and lunch `min`, `average` and `max`, `bookingPageMode`, and in search the provider's `distance` from the search point. `url` is the page a guest reserves on: `/shops/<slug>/reserve` for a `v1` storefront and `/<slug>/reserve/landing` for a `v2` one. It is `null` for any other mode.
- Absence from search does not prove a venue does not exist. Search covers the public catalogue only, while `venues get` resolves any venue by `--slug` or by a shop URL the watcher accepts. A venue outside the catalogue is returned with `inCatalogue: false`.
- `venues get` adds `inCatalogue`, `country`, `address` and `altAddress`, `phone`, `websiteUrl`, `description`, `stations` with their `distance`, and `serviceCategories` with their `id` and `names`. `--id` is not a selector: the detail endpoint takes a slug only. The `id` in the output is the stable TableCheck id, which is what the v2 hub reads.
- `availability search` takes a slug or shop URL and the usual date, party, and clock options. It reads the legacy timetable first. When legacy booking is disabled, it reads the verified v2 hub instead, exactly as the watcher does.
- Availability data adds `source` and `coverage`. A timetable answer has `source: "timetable"` and `coverage: "full"`. A hub answer has `source: "hub"` and `coverage: "partial"`: the hub does not establish exhaustive coverage, so its slots are real but its silence is not. Slots carry `meal` on the timetable and `null` on the hub. The timetable does not name the venue's timezone, so its slots have `timezone: null`; their `time` is the provider's own local time.
- `course`, `price`, and `cancellationFee` are always `null`: neither availability read exposes a course or a price, and the v2 venue detail exposes no course list.
- `AVAILABILITY_DISABLED` (exit 5) means legacy booking is off and the venue is not on the v2 hub. `AVAILABILITY_INCOMPLETE` (exit 5) means a timetable that does not list the requested date, which a rolling window can hide, or a hub answer with no slot. Neither is reported as an empty day. A venue with `booking_page_mode: both` is `UNSUPPORTED_CAPABILITY` (exit 3).

## Tabelog

Tabelog reads are anonymous and send no cookie or credential. The operations CLI reads no saved session, never calls the Japanese vacancy path, and never writes a session. How the catalogue pages and the vacancy call answer is documented in [Tabelog]({{ site.baseurl }}/providers/tabelog/). Requests are spaced 1.5 seconds apart, as the watcher's are, and Tabelog throttles by IP, so repeated calls can be refused.

- `venues search` has two forms, told apart by `source`.
  - `--query TEXT` asks for Tabelog's keyword suggestions and answers `source: "suggest"`: `venues` is a short unpaginated list of the restaurants the keyword matched, each with `id`, `name`, `url`, `area`, `station` and `cuisines`; `areas` holds the stations and prefectures it matched, and `cuisines` the cuisine keys. `count` is the number of `venues` and `limit` is 20, the most each of `venues`, `areas` and `cuisines` holds. An answer with a longer list is `PROVIDER_RESPONSE_INVALID` (exit 5); it is never truncated. There is no cursor: a keyword that matches nothing returns empty lists, and a restaurant the keyword does not suggest may still exist.
  - `--area AREA` lists one area and answers `source: "listing"`. `AREA` is the `area` of a station in `areas`, such as `tokyo/A1301/A130101`; a prefecture row has a `null` `area`, because a prefecture-wide listing was not verified. `--cuisine KEY` (a `cuisine` from `cuisines`, such as `sushi`) or `--query TEXT` narrows the listing; the two cannot be given together. Without either, the listing is the area's, highest rated first.
- One listing call returns one page of up to 20 restaurants. Search data adds `totalCount`, `hasMore` and `nextCursor` to `venues`, `count` and `limitations`. A page longer than 20 restaurants is `PROVIDER_RESPONSE_INVALID` (exit 5); it is never truncated.
- `--cursor` takes the `nextCursor` of the previous page. The cursor is opaque and valid only for the area, cuisine and keyword of the search that returned it. A cursor used with other filters, one that is damaged, edited or not issued by the CLI, and one whose page link leaves its listing or changes its parameters, is `INVALID_ARGUMENT` (exit 2) before any request.
- A listing is read only when the page describes itself. Its result count must start where the requested page starts, at 20 results per page, and match the cards on it. A page with results left must link to the next page and to no other, so a page that repeats an earlier one or skips one is refused. A narrowed listing must still state its filter. A page that fails any of these, and a page with no cards at all, is `PROVIDER_RESPONSE_INVALID` (exit 5). Tabelog's zero-result page was not captured, so an empty listing is never reported.
- A listed restaurant has `id`, `name`, `url`, `area`, `timezone`, `station`, `distance` in metres from the station, `cuisines`, `rating`, `reviewCount`, `budget` with a JPY `dinner` and `lunch` range, `closed`, and `facilities`. A field the card does not carry is `null`. A price written in another form than `JPY <amount> - JPY <amount>` makes the page invalid.
- `venues get --url URL` takes a restaurant page URL in any locale Tabelog serves and reads the English page. It adds `latitude`, `longitude`, `address`, `transportation`, `businessHours` and `reservation`. `--id` is not a selector: a restaurant page is addressed by its URL, which carries its area. A 404 is `NOT_FOUND` (exit 4). A page whose canonical link or JSON-LD names another restaurant is `PROVIDER_RESPONSE_INVALID` (exit 5), and so is a challenge page.
- `availability search` takes a restaurant URL and the usual date, party and clock options. It reads both date lists, as the watcher does, and asks the English vacancy call for the date and party. A full answer has `coverage: "full"`. A partial one has `coverage: "partial"` and a `coverageDetail`, and its slots are real seats.
- A date outside the calendar, and a partial read that found no slot, are `AVAILABILITY_INCOMPLETE` (exit 5), not an empty day. A complete answer with no slot is `slots: []`.
- Slots carry `date`, `time`, `timezone`, `epoch` and the restaurant page `url`. `course`, `mode`, `price`, `cancellationFee` and `meal` are `null`: Tabelog's vacancy call names a time and a booking-form link only, and the link is not included.
