---
layout: default
title: "Machine-readable operations CLI"
description: "Versioned JSON provider capabilities, Resy venue discovery, and read-only availability with stable errors and exit codes."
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
```

## Commands

| Command | Required options | Optional options |
|---|---|---|
| `providers list` | none | none |
| `venues search` | `--provider resy`, `--query TEXT` | none |
| `venues get` | exactly one of `--id ID`, `--slug SLUG`, `--url URL` | `--provider resy` |
| `availability search` | one venue selector, `--date YYYY-MM-DD`, `--party N` | `--provider resy`, `--after HH:MM`, `--before HH:MM` |

Search always requires an explicit provider. Get and availability can infer the provider from a recognized venue URL; an explicit provider that conflicts with the URL is invalid. Other SeatGoblin providers currently return `UNSUPPORTED_CAPABILITY` rather than pretending to return an empty result.

Options use `--name value` or `--name=value`. Unknown, duplicate, conflicting, and unsupported options are rejected before any provider request. Dates must be real calendar dates, party sizes are 1–20, and clocks use 24-hour `HH:MM`. `after` is inclusive and `before` is exclusive.

## JSON contract

Stdout contains exactly one compact JSON object followed by a newline, for both success and failure. Diagnostics, if any, go to stderr. The current contract version is `1`.

```json
{"version":1,"ok":true,"operation":"venues.get","data":{"provider":"resy","venue":{"id":"101","slug":"demo","name":"Demo","url":"https://resy.com/venues/demo","timezone":"America/New_York","city":null,"locality":"New York","region":"NY","country":"US","neighborhood":null,"cuisines":null,"priceRange":null}}}
```

A venue's unavailable fields are `null`; they are not guessed. Search data adds `venues`, `count`, `limit`, and `limitations`. Resy search is bounded to the existing endpoint's first 20 hits and has no cursor. Zero search hits are a successful empty collection.

Exact slug lookup still checks every returned hit for exact matches and duplicates. If the first page is full but contains no exact match, `venues get` returns `VENUE_LOOKUP_LIMITED` (exit 3), not `NOT_FOUND`: Resy rejects direct `/3/venue?slug=…` lookup, so absence from a truncated result cannot prove that a venue is missing. Every returned hit must carry a string slug: a page with a malformed hit is `PROVIDER_RESPONSE_INVALID` (exit 5), never `NOT_FOUND` or `VENUE_LOOKUP_LIMITED`, because that hit may be the venue being looked up. Numeric IDs use `/3/venue?id=…` directly.

Availability data contains `provider`, `date`, `party`, and `slots`. Each slot has only:

- `date`, `time`, `timezone`, and Unix `epoch` for the venue-local start time;
- `course`, `mode`, `price`, and `cancellationFee`, with unavailable values set to `null`;
- a canonical Resy `url`.

`price` is the deposit fee exposed by availability, not a guessed course total. Fees are scalar values or allowlisted `{amount,currency,display}` objects; all other nested fee fields are omitted. Configuration IDs/tokens, book tokens, authentication material, and raw provider responses are never included. A complete, enabled response with no matching slots succeeds with `slots: []`; malformed, incomplete, or disabled availability is an error.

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

Only HTTP 404 or an established `{venue:null}` detail response means `NOT_FOUND`. JSON `null`, an empty body, non-JSON, and JSON parse failures are `PROVIDER_RESPONSE_INVALID`.

Error messages are fixed and safe: provider response bodies, request headers, and network error details are not copied into JSON output.
