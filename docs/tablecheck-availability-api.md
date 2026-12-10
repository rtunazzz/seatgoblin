---
layout: default
title: "TableCheck availability API: the timetable endpoint"
description: "How the TableCheck availability timetable endpoint works: parameters, response shape, party-size requirement, rolling windows, request-only slots, and rate limits."
permalink: /tablecheck-availability-api/
---

# TableCheck availability API

A TableCheck booking page is a JavaScript app, but the timetable it renders comes from a plain JSON endpoint. That endpoint is public: no login, no API key, no OAuth. It is what SeatGoblin polls, and it is the only availability API most shops expose.

```
GET https://www.tablecheck.com/<locale>/shops/<shop>/available/timetable
    ?reservation[start_date]=YYYY-MM-DD
    &reservation[num_people_adult]=N
```

| Parameter | Meaning |
|---|---|
| `<locale>` | Two-letter storefront locale: `en`, `ja`, `ko`, `zh-cn`, … |
| `<shop>` | Shop slug from `tablecheck.com/<locale>/shops/<slug>/reserve` |
| `reservation[start_date]` | First date of the window, `YYYY-MM-DD` |
| `reservation[num_people_adult]` | Party size. **Required.** |

## The party-size trap

Drop `num_people_adult` and the endpoint does not fall back to a default. It answers:

```json
{ "status": "disabled" }
```

That same `disabled` status also means the shop has online booking off, or does not accept that party size. Do not read it as "no availability" — a real empty day looks different.

## Response shape

```json
{
  "data": {
    "slots": {
      "2026-12-08": {
        "1796695200": { "available": true, "seconds": 39600, "meal": "lunch" },
        "1796716800": { "available": false, "seconds": 61200, "meal": "dinner" }
      }
    }
  }
}
```

- The first key is the date.
- Each inner key is the slot's **Unix epoch seconds** in the shop's timezone.
- `seconds` is the slot time as seconds from midnight, in shop-local time — `39600` is 11:00.
- `meal` groups the slot by service (`lunch`, `dinner`, and shop-specific names).
- `available: true` is bookable. `false` is a filled slot.
- `rr_available` (when present) is request-only: it is not a bookable seat, and it is ignored.

## The window can move

The `start_date` you send is a starting point, not a guarantee. Some shops return a rolling seven-day window; others return the calendar week around the date. A shop that releases next month's seats can shift what comes back.

If you only request one date and trust that its key exists, a shifted window silently hides the slot you are watching. Request each target date separately, or verify the date key before reading it.

## Rate limits

The endpoint returns `429` with a `Retry-After` header when you push too hard. Honor it. SeatGoblin polls every 120 seconds by default, every 60 seconds around a release window, with jitter and exponential backoff; see [the watcher]({{ site.baseurl }}/) for the defaults.

## Minimal example

```bash
curl -s 'https://www.tablecheck.com/en/shops/your-shop-slug/available/timetable?reservation%5Bstart_date%5D=2026-12-08&reservation%5Bnum_people_adult%5D=2' \
  -H 'Accept: application/json' \
  -H 'X-Requested-With: XMLHttpRequest'
```

The browser sends `X-Requested-With` and a `Referer` to the reserve page; matching them keeps the request indistinguishable from the page's own fetch.

## Shops this does not cover

`available/timetable` is the common legacy storefront. SeatGoblin also supports shops positively identified as v2 through public metadata; that fallback's request and coverage rules are documented with the [TableCheck provider](../providers/tablecheck/). Other unexpected responses still fail clearly instead of guessing.

---

Want alerts instead of JSON? [SeatGoblin]({{ site.baseurl }}/) polls this endpoint and posts new slots to Discord.