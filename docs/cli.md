---
layout: default
title: "Machine-readable operations CLI"
description: "Versioned JSON provider capabilities, Resy and Pocket Concierge venue discovery, and read-only availability with stable errors and exit codes."
permalink: /cli/
---

# Operations CLI

`tools/ops.mjs` is a dependency-free, read-only interface for scripts and agents. It does not load a SeatGoblin config, write state, send notifications, create holds, or book reservations.

```sh
node tools/ops.mjs providers list
node tools/ops.mjs venues search --provider resy --query "demo"
node tools/ops.mjs venues get --provider resy --slug demo
node tools/ops.mjs venues get --url "https://resy.com/cities/new-york-ny/venues/demo"
node tools/ops.mjs availability search --provider resy --id 101 --date 2026-12-20 --party 2
node tools/ops.mjs availability search --url "https://resy.com/venues/demo" \
  --date 2026-12-20 --party 2 --after 17:00 --before 21:00
node tools/ops.mjs venues search --provider pocketconcierge \
  --area "Ginza/Shimbashi/Yurakucho" --area "Shibuya/Ebisu" --cuisine sushi --page 2
node tools/ops.mjs venues get --provider pocketconcierge --id 245375
node tools/ops.mjs availability search --url "https://www.pocket-concierge.jp/restaurants/245375" \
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
| `availability search` | one venue selector that provider's `venues get` accepts, `--date YYYY-MM-DD`, `--party N` | `--provider NAME`, `--after HH:MM`, `--before HH:MM` |

Search always requires an explicit provider. Get and availability can infer the provider from a recognized venue URL; an explicit provider that conflicts with the URL is invalid. TableCheck, Tabelog, and Hot Pepper have no operations yet and return `UNSUPPORTED_CAPABILITY` rather than pretending to return an empty result.

Options use `--name value` or `--name=value`. Unknown, duplicate, conflicting, and unsupported options are rejected before any provider request. An option that only some providers accept is `UNSUPPORTED_OPTION` for the others. `--area` and `--cuisine` are the only options that may repeat, for Pocket Concierge search; each value is one filter. Dates must be real calendar dates, party sizes are 1–20, and clocks use 24-hour `HH:MM`. `after` is inclusive and `before` is exclusive.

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

For Resy, only HTTP 404 or an established `{venue:null}` detail response means `NOT_FOUND`. For Pocket Concierge, only a GraphQL `NOT_FOUND_ERROR` does. JSON `null`, an empty body, non-JSON, and JSON parse failures are `PROVIDER_RESPONSE_INVALID`.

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
